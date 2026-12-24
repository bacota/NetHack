// One game: its directory, its places and who plays them, and the engine
// while it runs.  What depends on the kind of client is in clients/.
//
// A game is in one of these states:
//   gathering  players choose their heroes, or come back to a saved game
//   running    the engine runs
//   saved      it has saved the game, and nobody is here
//   ended
//
// The engine writes the saved game now and then, not only when it stops, so
// after a crash the game goes on from the last one.  It can't save before the
// first turn, or in the tutorial; a game that is stopped then goes back to
// gathering, and starts again with the same heroes.
//
// What is known about the game is in its record (shared/requests.mjs), which
// a store keeps (store-local.mjs or store-aws.mjs).

import fs from 'node:fs/promises';
import path from 'node:path';
import { LostError, refuse } from '../shared/errors.mjs';
import { isSameHero, isValidHeroName } from '../shared/names.mjs';
import { checkJoin, checkRejoin, WEEK_MS } from '../shared/requests.mjs';
import * as terminal from './clients/terminal.mjs';
import { Engine, optionLines } from './engine.mjs';
import { IdleTimer } from './idle.mjs';
import { checkChoice, completeChoice } from './roles.mjs';

const CLIENT_KINDS = new Map([[terminal.kind, terminal]]);
const SHARED_FILES = ['nethack', 'nhdat', 'symbols', 'license'];
const OWN_FILES = ['perm', 'record', 'logfile', 'xlogfile', 'livelog', 'paniclog'];
const SCREEN = { rows: 24, cols: 80 };
const MAX_OPTIONS_TEXT = 4000;
const MAX_OPTION = 200;
const MAX_CHAT = 500;
const SAVE_FILE = path.join('save', 'game');

// how many players must be there to go on with a saved game; those who are
// there must all agree
const IS_ENOUGH = {
    everyone: () => false,
    majority: ({ present, living }) => present > living / 2,
    anyone: () => true,
};

async function isRunning(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

// the settings for a game's sysconf, instead of those of the engine's
async function writeSysconf({ from, to, isDebug }) {
    const own = {
        WIZARDS: isDebug ? '*' : '', EXPLORERS: '', SHELLERS: '', PERS_IS_UID: '0',
        MAXPLAYERS: '1',
    };
    const lines = (await fs.readFile(from, 'utf8')).split('\n')
        .filter((line) => !Object.keys(own).some((key) => line.startsWith(`${key}=`)));
    // an empty value isn't accepted; without the line nobody is allowed
    for (const [key, value] of Object.entries(own))
        if (value)
            lines.push(`${key}=${value}`);
    await fs.writeFile(to, `${lines.join('\n')}\n`);
}

export class Game {
    #dir;
    #server;            // see startServer() in host.mjs
    #meta;
    #connections;       // for each place, or null
    #screens = [];      // for each place, while running
    #engine = null;
    #turnOf = null;     // the place the engine waits for
    #starting = null;   // promise
    #stopReason = null; // 'nobody', 'agreed', 'idle' or 'server', once it is to stop
    #isExiting = false; // the engine has ended, and the players aren't told yet
    #isClosing = false;
    #isDismissing = false;
    #isLost = false;    // another server has the game
    #idle;              // no moves for a while
    #graceTimers = [];  // for each place whose player has gone
    #isAside = [];      // for each place: the hero is off the map
    #isSlow = [];       // for each place: played automatically until they type
    #actionTimer = null;
    #actionOf = '';     // whose action, and in which turn, the timer is for
    #startVotes = new Set();    // places
    #proposal = null;   // { by, yes }: to save and stop
    #hasSavedInRun = false;
    #storing = Promise.resolve();

    constructor({ dir, server, meta }) {
        this.#dir = dir;
        this.#server = server;
        this.#meta = meta;
        this.#connections = meta.places.map(() => null);
        this.#idle = new IdleTimer({
            idleMs: server.idleMs, warningMs: server.idleWarningMs, handlers: {
                warn: () => this.#broadcastIdle(),
                calm: () => this.#broadcastIdle(),
                end: () => this.#stopIdle(),
            },
        });
    }

    // a game whose record says that it hasn't started, or that an earlier
    // server ran it
    static async open({ dir, server, record }) {
        const game = new Game({ dir, server, meta: record });
        await game.#prepareDir();
        if (record.state === 'running') {
            // the server stopped without stopping the engine, which notices
            // that and saves the game
            for (let i = 0; i < 100 && record.pid && await isRunning(record.pid); i++)
                await new Promise((resolve) => setTimeout(resolve, 100));
            delete record.pid;
            const file = await game.#saveFile();
            // the time in the record has no fractions of milliseconds
            if (file && Math.floor(file.mtimeMs) > Date.parse(record.saved?.at ?? 0))
                game.#noteSave(record.saved?.turn ?? null);
            else if (file)
                game.#forgetSinceSave();    // the engine was killed too
            record.state = file ? 'saved' : game.#isUnbegun ? 'gathering' : 'ended';
            await game.#store();
        } else if (record.state === 'gathering' && record.saved) {
            record.state = 'saved';
        }
        return game;
    }

    // what the engine needs, except its program and data files if the game
    // hasn't been saved: then it gets the newest when it starts
    async #prepareDir() {
        const { isDebug, saved, engine } = this.#meta;
        await fs.mkdir(path.join(this.#dir, 'save'), { recursive: true });
        for (const name of OWN_FILES)
            await fs.writeFile(path.join(this.#dir, name), '', { flag: 'a' });
        const sysconf = path.join(this.#dir, 'sysconf');
        if (!await fs.stat(sysconf).catch(() => null))
            await writeSysconf({
                from: path.join(this.#server.engineDir, 'sysconf'), to: sysconf, isDebug,
            });
        if (saved)
            await this.#useEngine(engine);
    }

    // nothing has been saved yet, and nobody has died or left
    get #isUnbegun() {
        return !this.#meta.saved && this.#meta.places.every(({ fate }) => !fate);
    }

    get id() { return this.#meta.id; }
    get key() { return this.#meta.key; }
    get record() { return this.#meta; }
    get state() { return this.#meta.state; }
    get #hasConnections() { return this.#connections.some((c) => c); }

    // it runs, or players wait for others
    get isActive() {
        return this.#isBusy || (this.state === 'gathering' && this.#hasConnections);
    }

    // nobody is here and nothing happens: the server needn't keep it
    get isFree() { return !this.#isBusy && !this.#hasConnections; }

    get #isBusy() {
        return this.#engine !== null || this.#starting !== null || this.#isExiting;
    }

    // the game has started, stopped, or lost or got a player
    #changed() {
        if (this.isActive && !this.#isClosing)
            this.#idle.start();
        else
            this.#idle.stop();
        this.#server.changed(this);
    }

    // -1 if it has none any more
    placeOf(connection) { return this.#connections.indexOf(connection); }

    // one after the other, so that the last one stays
    #store() {
        if (this.#isLost)
            return Promise.resolve();
        this.#storing = this.#storing.catch(() => {})
            .then(() => this.#server.store.update(this.#meta));
        return this.#storing;
    }

    #storeLater() {
        this.#store().catch((err) => {
            if (!(err instanceof LostError))    // else abandon() follows
                this.#server.log(`game ${this.id}: ${err.stack}`);
        });
    }

    // null if there is none
    #saveFile() {
        return fs.stat(path.join(this.#dir, SAVE_FILE)).catch(() => null);
    }

    // there is a new saved game, with what has happened until now
    #noteSave(turn) {
        this.#meta.saved = {
            turn, at: new Date().toISOString(),
            fates: this.#meta.places.map(({ fate }) => fate ?? null),
        };
        this.#server.store.noteSave({ record: this.#meta, file: path.join(this.#dir, SAVE_FILE) });
    }

    // the game goes back to the last saved one, where heroes may be alive who
    // have died since
    #forgetSinceSave() {
        this.#meta.places.forEach((place, i) => {
            place.fate = this.#meta.saved?.fates[i] ?? null;
        });
    }

    // places whose heroes aren't dead or gone, and those of their players who
    // are here
    #living() {
        return this.#meta.places.flatMap(({ fate }, i) => (fate ? [] : [i]));
    }

    #present() {
        return this.#living().filter((i) => this.#connections[i]);
    }

    #broadcast(message) {
        for (const connection of this.#connections)
            connection?.send(message);
    }

    #sendLobby() {
        const places = this.#meta.places.map(({ hero }, i) => ({
            hero: hero && {
                name: hero.name, role: hero.role, race: hero.race, gender: hero.gender,
                align: hero.align,
            },
            isConnected: this.#connections[i] !== null,
            isAside: Boolean(this.#isAside[i]),
            fate: this.#meta.places[i].fate ?? null,
        }));
        const { saved, settings } = this.#meta;
        this.#broadcast({
            type: 'lobby', state: this.state, places,
            saved: saved && { turn: saved.turn, at: saved.at },
            // to go on without those who are missing
            start: saved && this.state === 'gathering'
                ? { isAllowed: this.#canStartWithout(), yes: [...this.#startVotes] } : null,
            proposal: this.#proposal && { by: this.#proposal.by, yes: [...this.#proposal.yes] },
            settings,
        });
    }

    // --- connections: { send(message), sendBinary(data, onSent), close(reason) }

    // a player comes: with the name of their hero, or to choose one
    async join({ hero, kind, connection }) {
        if (!CLIENT_KINDS.has(kind))
            refuse('This server has no games for that kind of client.');
        if (this.#isLost)
            refuse('That game is on another server.', { status: 409, canRetry: true });
        const place = this.#findPlace(hero);
        this.#connections[place]?.close('replaced');
        this.#connections[place] = connection;
        clearTimeout(this.#graceTimers[place]);
        this.#isSlow[place] = false;
        this.#engine?.setAutomatic(place, false);
        if (this.state === 'saved')
            this.#meta.state = 'gathering';
        this.#meta.places[place].kind = kind;
        this.#meta.usedAt = new Date().toISOString();
        connection.send({
            type: 'hello', game: this.#meta.name, place, protocol: 2, state: this.state,
            rules: this.#server.rules,
        });
        await this.#store();
        this.#sendLobby();
        if (this.state === 'running') {
            this.#showScreen(place);
            this.#sendTurn(connection);
        } else {
            this.#idle.move();
            await this.#startIfReady();
        }
        this.#changed();
        if (this.#idle.endsInMs !== null)
            connection.send(this.#idleMessage());
    }

    #findPlace(hero) {
        const { name } = this.#meta;
        if (hero !== undefined)
            return checkRejoin({ name, hero, record: this.#meta });
        checkJoin({ name, record: this.#meta });
        if (this.#starting)
            refuse('That game is just starting.', { status: 409 });
        // a player without a hero has a place only while connected
        const place = this.#meta.places.findIndex((p, i) => !p.hero && !this.#connections[i]);
        if (place < 0)
            refuse('That game is full.', { status: 409 });
        return place;
    }

    // a hero has left the game, or it is over: tell their player how it went
    async #sendFate(place) {
        const { fate } = this.#meta.places[place];
        const log = await fs.readFile(path.join(this.#dir, `hero${place}.txt`), 'utf8')
            .catch(() => '');
        this.#connections[place]?.send({ type: 'ended', state: 'left', how: fate, log });
    }

    disconnect({ connection }) {
        connection.detach?.();
        const place = this.#connections.indexOf(connection);
        if (place < 0)
            return;             // another one has replaced it
        this.#connections[place] = null;
        this.#startVotes.delete(place);
        if (this.state === 'gathering' && this.#meta.saved && !this.#present().length)
            this.#meta.state = 'saved';
        this.#storeLater();
        this.#sendLobby();
        if (this.state === 'running' && !this.#meta.places[place].fate && !this.#isLost)
            this.#graceTimers[place] = setTimeout(() => this.#playWithout(place),
                                                  this.#server.graceMs);
        // those who are left may have agreed already
        this.#stopIfAgreed();
        this.#startIfReady()
            .catch((err) => this.#server.log(`game ${this.id}: ${err.stack}`))
            .finally(() => this.#changed());
    }

    // a player hasn't come back
    #playWithout(place) {
        if (this.#present().length)
            this.#engine?.setAway(place);
        else
            this.#requestStop('nobody');
    }

    // --- no moves

    // from a client: a key, a choice, a vote, a chat message, or that they
    // are still there
    move() {
        this.#idle.move();
    }

    #idleMessage() {
        const { idleMs, idleWarningMs } = this.#server;
        return { type: 'idle', endsInMs: this.#idle.endsInMs, quietMs: idleMs - idleWarningMs };
    }

    #broadcastIdle() {
        this.#broadcast(this.#idleMessage());
    }

    #stopIdle() {
        if (this.#engine)
            this.#requestStop('idle');
        else if (this.#starting)
            this.#idle.start();
        else if (this.state === 'gathering')
            this.#dismiss();
    }

    // Send everybody away.  They can come back, but their pages don't by
    // themselves, or a forgotten one would keep the server running for ever.
    #dismiss() {
        const { state } = this;
        this.#isDismissing = true;      // nobody votes any more
        for (const connection of [...this.#connections])
            if (connection) {
                connection.send({
                    type: 'ended', state, reason: 'idle', idleMs: this.#server.idleMs,
                });
                connection.close('idle');
                this.disconnect({ connection });
            }
        this.#isDismissing = false;
    }

    // --- going on with a saved game, and stopping

    #canStartWithout() {
        const present = this.#present().length;
        const { saved, settings } = this.#meta;
        return present > 0
            && (IS_ENOUGH[settings.restart]({ present, living: this.#living().length })
                // a friend who has vanished doesn't end the game for good
                || Date.now() - Date.parse(saved.at) > WEEK_MS);
    }

    async #startIfReady() {
        if (this.state !== 'gathering' || this.#starting || this.#isClosing || this.#isDismissing
            || this.#isLost)
            return;
        if (!this.#meta.saved) {
            if (this.#meta.places.every(({ hero }) => hero) && this.#connections.every((c) => c))
                await this.#start();
            return;
        }
        const present = this.#present();
        if (!present.length)
            return;
        if (present.length === this.#living().length
            || (this.#canStartWithout() && present.every((i) => this.#startVotes.has(i))))
            await this.#start();
    }

    #stopIfAgreed() {
        if (this.#proposal && this.#present().every((i) => this.#proposal.yes.has(i)))
            this.#requestStop('agreed');
    }

    async vote({ place, on, yes }) {
        if (typeof yes !== 'boolean' || this.#meta.places[place].fate)
            refuse('You can\'t vote.');
        if (on === 'start' && this.state === 'gathering' && this.#meta.saved) {
            if (yes)
                this.#startVotes.add(place);
            else
                this.#startVotes.delete(place);
        } else if (on === 'save' && this.#proposal) {
            if (yes)
                this.#proposal.yes.add(place);
            else
                this.#proposal = null;
        } else {
            refuse('There is nothing to vote on now.');
        }
        this.#sendLobby();
        this.#stopIfAgreed();
        await this.#startIfReady();
    }

    // --- the time for an action

    #limitAction({ hero, turn }) {
        const { actionSeconds } = this.#meta.settings;
        const action = `${hero} ${turn}`;
        if (!actionSeconds || action === this.#actionOf)
            return;             // the same one still
        clearTimeout(this.#actionTimer);
        this.#actionOf = action;
        if (!this.#isSlow[hero])
            this.#actionTimer = setTimeout(() => {
                this.#isSlow[hero] = true;
                this.#engine?.setAutomatic(hero, true);
            }, actionSeconds * 1000);
    }

    #showScreen(place) {
        const connection = this.#connections[place];
        if (!connection || !this.#screens[place])
            return;
        connection.detach?.();
        connection.detach = this.#screens[place].attach(connection.sendBinary);
    }

    #sendTurn(connection) {
        if (this.#turnOf !== null)
            connection.send({ type: 'waiting', place: this.#turnOf });
    }

    // --- messages from clients

    binary({ place, data }) {
        if (this.#isSlow[place]) {
            this.#isSlow[place] = false;
            this.#engine?.setAutomatic(place, false);
        }
        this.#screens[place]?.message(data);
    }

    async chooseHero({ place, choice }) {
        this.#checkGathering();
        const { name, options = '' } = choice;
        if (!isValidHeroName(name))
            refuse('A name has 1 to 31 letters and digits.');
        if (this.#meta.places.some(({ hero }, i) => i !== place && hero && isSameHero(hero.name, name)))
            refuse('Another hero has that name already.');
        if (typeof options !== 'string' || options.length > MAX_OPTIONS_TEXT
            || optionLines(options).some((o) => o.length > MAX_OPTION || /[^\x20-\x7e]/.test(o)))
            refuse('The options are too long, or have characters that NetHack can\'t read.');
        const hero = { name, options };
        for (const key of ['role', 'race', 'gender', 'align'])
            hero[key] = typeof choice[key] === 'string' ? choice[key] : '';
        try {
            checkChoice(this.#server.rules, hero);
        } catch (err) {
            refuse(err.message);
        }
        this.#meta.places[place].hero = hero;
        await this.#store();
        this.#sendLobby();
        await this.#startIfReady();
    }

    #checkGathering() {
        if (this.state !== 'gathering' || this.#meta.saved || this.#starting)
            refuse('The game has already started.');
    }

    // whoever created the game doesn't want to wait for more players
    async startEarly({ place }) {
        const { places } = this.#meta;
        this.#checkGathering();
        if (place !== 0)
            refuse('Only the player who created the game can start it.');
        if (!places[0].hero)
            refuse('Choose your own hero first.');
        this.#connections.forEach((connection, i) => {
            if (!places[i].hero)
                connection?.close('started without you');
        });
        this.#connections = this.#connections.filter((_, i) => places[i].hero);
        this.#meta.places = places.filter(({ hero }) => hero);
        // the numbers of the places have changed
        this.#connections.forEach((connection, i) => connection?.send({ type: 'place', place: i }));
        await this.#start();
    }

    chat({ place, text }) {
        if (typeof text !== 'string' || !text.trim() || text.length > MAX_CHAT)
            refuse('That message is empty or too long.');
        this.#broadcast({ type: 'chat', place, text });
    }

    // --- the engine

    #start() {
        this.#starting ??= this.#startEngine().finally(() => {
            this.#starting = null;
            this.#changed();
        });
        return this.#starting;
    }

    // what a crashed engine leaves behind
    async #removeLeftovers() {
        for (const name of await fs.readdir(this.#dir))
            if (/^\d+[A-Za-z0-9]+\.\d+$/.test(name) || name.endsWith('_lock'))
                await fs.rm(path.join(this.#dir, name));
    }

    async #startEngine() {
        const { places, saved } = this.#meta;
        if (!saved) {
            for (const place of places)
                Object.assign(place.hero, completeChoice(this.#server.rules, place.hero));
            // the server may have a newer engine than when the game was made
            await this.#useEngine(this.#server.engineId);
        }
        await this.#removeLeftovers();
        this.#stopReason = null;
        this.#turnOf = null;
        this.#actionOf = '';
        this.#isAside = [];
        this.#isSlow = [];
        this.#startVotes.clear();
        this.#proposal = null;
        this.#hasSavedInRun = false;
        // clients that stay from an earlier run get an empty screen first
        this.#screens.forEach((screen) => screen.close());
        this.#screens = places.map((_, i) => new terminal.Screen({
            ...SCREEN, toEngine: (data) => this.#engine?.input(i, data),
        }));
        const isAway = places.map(({ fate }, i) => !fate && !this.#connections[i]);
        const engine = await Engine.start({
            dir: this.#dir,
            heroes: places.map(({ hero }, i) => ({ ...hero, ...SCREEN, isAway: isAway[i] })),
            isDebug: this.#meta.isDebug,
            isRestored: Boolean(saved),
            env: this.#server.engineEnv,
            maxMemoryMb: this.#server.maxMemoryMb,
            handlers: {
                output: (i, data) => this.#screens[i].output(data),
                control: (message) => this.#control(message),
            },
        });
        this.#engine = engine;
        if (this.#isLost)
            engine.kill();
        engine.exited.then((result) => {
            this.#isExiting = true;
            return this.#exited(result);
        }).catch((err) => this.#server.log(`game ${this.id}: ${err.stack}`))
            .finally(() => {
                this.#isExiting = false;
                this.#changed();
            });
        this.#meta.state = 'running';
        this.#meta.pid = engine.pid;
        await this.#store();
        this.#sendLobby();
        places.forEach(({ fate }, i) => {
            this.#showScreen(i);
            // they may have come or gone since the engine was told
            const isAwayNow = !fate && !this.#connections[i];
            if (isAway[i] && !isAwayNow)
                this.#engine?.setAutomatic(i, false);
            else if (!isAway[i] && isAwayNow)
                this.#engine?.setAway(i);
        });
        if (this.#isClosing)
            this.#requestStop('server');
        else if (!this.#present().length)
            this.#requestStop('nobody');
    }

    async #useEngine(id) {
        for (const name of SHARED_FILES) {
            const link = path.join(this.#dir, name);
            await fs.rm(link, { force: true });
            await fs.symlink(path.relative(this.#dir, path.join(this.#server.buildsDir, id, name)), link);
        }
        this.#meta.engine = id;
    }

    #control(message) {
        if (message.type === 'waiting') {
            if (this.#turnOf !== message.hero) {
                this.#turnOf = message.hero;
                for (const connection of this.#connections)
                    if (connection)
                        this.#sendTurn(connection);
            }
            this.#limitAction(message);
            this.#screens[message.hero].waiting(message);
        } else if (message.type === 'left') {
            this.#meta.places[message.hero].fate = message.how;
            clearTimeout(this.#graceTimers[message.hero]);
            this.#store().then(() => this.#sendFate(message.hero))
                .catch((err) => this.#server.log(`game ${this.id}: ${err.stack}`));
            this.#sendLobby();
            this.#stopIfAgreed();
        } else if (message.type === 'aside') {
            this.#isAside[message.hero] = message.on;
            this.#sendLobby();
        } else if (message.type === 'save') {
            this.#proposal ??= { by: message.hero, yes: new Set() };
            this.#proposal.yes.add(message.hero);
            this.#sendLobby();
            this.#stopIfAgreed();
        } else if (message.type === 'saved') {
            this.#hasSavedInRun = true;
            this.#noteSave(message.turn);
            this.#storeLater();
        } else if (message.type === 'error') {
            this.#server.log(`game ${this.id}: ${message.text}`);
        }
    }

    #requestStop(reason) {
        this.#stopReason = reason;
        this.#engine?.save();
    }

    async #exited({ code, signal, log }) {
        this.#engine = null;
        this.#turnOf = null;
        clearTimeout(this.#actionTimer);
        this.#graceTimers.forEach(clearTimeout);
        this.#isAside = [];
        this.#proposal = null;
        if (this.#isLost)
            return;
        const isSaved = await this.#saveFile() !== null;
        const isCrash = code !== 0;
        if (isCrash) {
            this.#server.log(`game ${this.id}: the engine ended with ${signal ?? code}\n${log}`);
            this.#forgetSinceSave();
        } else if (isSaved) {
            this.#noteSave(this.#meta.saved?.turn ?? null);
        }
        const startsAgain = !isSaved && !isCrash && this.#isUnbegun
            && ['nobody', 'idle', 'server'].includes(this.#stopReason);
        this.#meta.state = isSaved ? 'saved' : startsAgain ? 'gathering' : 'ended';
        delete this.#meta.pid;
        await this.#store();
        if (this.#stopReason === 'idle' && !isCrash && this.state !== 'ended') {
            this.#dismiss();
            return;
        }
        if (startsAgain) {
            this.#sendLobby();
            await this.#startIfReady();     // someone may have come back
            return;
        }
        if (isSaved && !this.#isClosing && this.#present().length) {
            if (isCrash && this.#hasSavedInRun) {
                // without a new saved game it could crash forever
                this.#meta.state = 'gathering';
                await this.#start();
                this.#broadcast({ type: 'restarted', turn: this.#meta.saved.turn });
                return;
            }
            if (this.#stopReason === 'nobody') {
                // someone came back while it was saving because nobody was
                // there
                this.#meta.state = 'gathering';
                await this.#store();
                this.#sendLobby();
                await this.#startIfReady();
                return;
            }
        }
        this.#sendLobby();
        // then close() ends the connections, and the pages try again
        if (this.#isClosing && isSaved)
            return;
        const state = isCrash ? 'crashed' : this.state;
        await Promise.all(this.#connections.map(async (connection, place) => {
            if (!this.#meta.places[place].fate) { // others know already
                // the last hero has a log too
                const log = state === 'ended'
                    ? await fs.readFile(path.join(this.#dir, `hero${place}.txt`), 'utf8').catch(() => '')
                    : '';
                connection?.send({ type: 'ended', state, isSaved, log });
            }
            // whoever wants to go on joins again
            if (isSaved)
                connection?.close('saved');
        }));
    }

    // Another server has the game now: stop at once, and save nothing.  The
    // pages ask again where to go.
    abandon() {
        this.#isLost = true;
        this.#idle.stop();
        this.#graceTimers.forEach(clearTimeout);
        clearTimeout(this.#actionTimer);
        this.#engine?.kill();
        for (const connection of [...this.#connections])
            if (connection) {
                connection.close('server stopped');
                this.disconnect({ connection });
            }
    }

    // tell the players whether the game can't be kept at the moment
    setTrouble(isTrouble) {
        this.#broadcast({ type: 'trouble', isTrouble });
    }

    // when nothing is left to be written
    async stored() {
        await this.#storing.catch(() => {});    // that has been reported
    }

    // the server stops
    async close() {
        this.#isClosing = true;
        this.#idle.stop();
        this.#graceTimers.forEach(clearTimeout);
        clearTimeout(this.#actionTimer);
        await this.#starting;
        const engine = this.#engine;
        if (engine) {
            this.#requestStop('server');
            await engine.exited;
            // #exited() writes the state
            while (this.state === 'running' && !this.#isLost)
                await new Promise((resolve) => setTimeout(resolve, 10));
        }
        for (const connection of [...this.#connections])
            if (connection) {
                connection.close('server stopped');
                // now, and not when it has closed: this may change the state,
                // which is written for the last time below
                this.disconnect({ connection });
            }
        this.#screens.forEach((screen) => screen.close());
        this.#screens = [];
        await this.stored();
    }
}
