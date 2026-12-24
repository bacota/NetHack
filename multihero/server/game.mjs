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

import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as terminal from './clients/terminal.mjs';
import { Engine, optionLines } from './engine.mjs';
import { newPlayer } from './identity.mjs';
import { checkChoice, completeChoice, isValidName } from './roles.mjs';

const CLIENT_KINDS = new Map([[terminal.kind, terminal]]);
const SHARED_FILES = ['nethack', 'nhdat', 'symbols', 'license'];
const OWN_FILES = ['perm', 'record', 'logfile', 'xlogfile', 'livelog', 'paniclog'];
const SCREEN = { rows: 24, cols: 80 };
const MAX_OPTIONS_TEXT = 4000;
const MAX_OPTION = 200;
const MAX_CHAT = 500;
const WEEK_MS = 7 * 24 * 3600 * 1000;
const SAVE_FILE = path.join('save', 'game');

// how many players must be there to go on with a saved game; those who are
// there must all agree
const RESTART_RULES = {
    everyone: () => false,
    majority: ({ present, living }) => present > living / 2,
    anyone: () => true,
};
const MAX_SECONDS = 24 * 3600;
const DEFAULT_SETTINGS = { restart: 'majority', actionSeconds: 0 };

// an error whose text the player may see
export class PlayerError extends Error {}

const refuse = (text) => { throw new PlayerError(text); };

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
    #server;            // { rules, engineDir, engineEnv, graceMs, log }
    #meta;
    #connections;       // for each place, or null
    #screens = [];      // for each place, while running
    #engine = null;
    #turnOf = null;     // the place the engine waits for
    #starting = null;   // promise
    #stopReason = null; // 'nobody', 'agreed' or 'server', once it is to stop
    #isClosing = false;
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
    }

    // returns the game and the tokens of its places
    static async create({ gamesDir, server, places, settings = {}, isDebug = false }) {
        const { restart, actionSeconds } = { ...DEFAULT_SETTINGS, ...settings };
        if (!Object.hasOwn(RESTART_RULES, restart))
            refuse('There is no such rule for going on with a saved game.');
        if (!Number.isInteger(actionSeconds) || actionSeconds < 0 || actionSeconds > MAX_SECONDS
            || (actionSeconds > 0 && actionSeconds < server.minActionSeconds))
            refuse(`The time for an action is 0, for no limit, or ${server.minActionSeconds} to ${MAX_SECONDS} seconds.`);
        const id = randomBytes(8).toString('hex');
        const dir = path.join(gamesDir, id);
        await fs.mkdir(path.join(dir, 'save'), { recursive: true });
        for (const name of OWN_FILES)
            await fs.writeFile(path.join(dir, name), '');
        await writeSysconf({
            from: path.join(server.engineDir, 'sysconf'), to: path.join(dir, 'sysconf'), isDebug,
        });
        const players = Array.from({ length: places }, newPlayer);
        const game = new Game({
            dir,
            server,
            meta: {
                id, isDebug, state: 'gathering', created: new Date().toISOString(),
                seen: new Date().toISOString(), engine: server.engineId,
                settings: { restart, actionSeconds }, saved: null,
                places: players.map(({ playerId }) => ({ playerId, hero: null })),
            },
        });
        await game.#useEngine();
        await game.#store();
        return { game, tokens: players.map(({ token }) => token) };
    }

    // a game from an earlier run of the server
    static async load({ dir, server }) {
        const meta = JSON.parse(await fs.readFile(path.join(dir, 'game.json'), 'utf8'));
        const game = new Game({ dir, server, meta });
        if (meta.state === 'running') {
            // the server stopped without stopping the engine, which notices
            // that and saves the game
            for (let i = 0; i < 100 && meta.pid && await isRunning(meta.pid); i++)
                await new Promise((resolve) => setTimeout(resolve, 100));
            const file = await game.#saveFile();
            if (file && file.mtimeMs > Date.parse(meta.saved?.at ?? 0))
                game.#noteSave(meta.saved?.turn ?? null);
            else if (file)
                game.#forgetSinceSave();    // the engine was killed too
            meta.state = file ? 'saved' : game.#isUnbegun ? 'gathering' : 'ended';
            await game.#store();
        } else if (meta.state === 'gathering' && meta.saved) {
            meta.state = 'saved';
        }
        return game;
    }

    // nothing has been saved yet, and nobody has died or left
    get #isUnbegun() {
        return !this.#meta.saved && this.#meta.places.every(({ fate }) => !fate);
    }

    get id() { return this.#meta.id; }
    get state() { return this.#meta.state; }
    // the build it needs, if any
    get engineId() {
        return this.state === 'ended' || !this.#meta.saved ? null : this.#meta.engine;
    }

    // nobody has wanted to play it for a week, and it never started
    get isAbandoned() {
        return this.state === 'gathering' && !this.#meta.saved
            && this.#connections.every((c) => !c)
            && Date.now() - Date.parse(this.#meta.seen) > WEEK_MS;
    }

    async remove() {
        this.#meta.state = 'ended';
        await fs.rm(this.#dir, { recursive: true });
    }

    get playerIds() { return this.#meta.places.map((place) => place.playerId); }

    // -1 after the place has been dropped
    placeOf(playerId) { return this.playerIds.indexOf(playerId); }

    // one after the other, because they use the same file
    #store() {
        const file = path.join(this.#dir, 'game.json');
        this.#storing = this.#storing.catch(() => {}).then(async () => {
            await fs.writeFile(`${file}.new`, `${JSON.stringify(this.#meta, null, 1)}\n`);
            await fs.rename(`${file}.new`, file);
        });
        return this.#storing;
    }

    #storeLater() {
        this.#store().catch((err) => this.#server.log(`game ${this.id}: ${err.stack}`));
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

    // --- connections: { send(message), sendBinary(data), close(reason) }

    async connect({ place, kind, connection }) {
        if (!CLIENT_KINDS.has(kind))
            refuse('This server has no games for that kind of client.');
        this.#connections[place]?.close('replaced');
        this.#connections[place] = connection;
        clearTimeout(this.#graceTimers[place]);
        this.#isSlow[place] = false;
        this.#engine?.setAutomatic(place, false);
        if (this.state === 'saved')
            this.#meta.state = 'gathering';
        this.#meta.places[place].kind = kind;
        this.#meta.seen = new Date().toISOString();
        connection.send({
            type: 'hello', game: this.id, place, protocol: 1, state: this.state,
            rules: this.#server.rules,
        });
        await this.#store();
        this.#sendLobby();
        if (this.state === 'running') {
            this.#showScreen(place);
            this.#sendTurn(connection);
        } else {
            await this.#startIfReady();
        }
        if (this.#meta.places[place].fate)
            await this.#sendFate(place);
        else if (this.state === 'ended')
            connection.send({ type: 'ended', state: 'ended' });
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
        if (this.state === 'running' && !this.#meta.places[place].fate)
            this.#graceTimers[place] = setTimeout(() => this.#playWithout(place),
                                                  this.#server.graceMs);
        // those who are left may have agreed already
        this.#stopIfAgreed();
        this.#startIfReady()
            .catch((err) => this.#server.log(`game ${this.id}: ${err.stack}`));
    }

    // a player hasn't come back
    #playWithout(place) {
        if (this.#present().length)
            this.#engine?.setAway(place);
        else
            this.#requestStop('nobody');
    }

    // --- going on with a saved game, and stopping

    #canStartWithout() {
        const present = this.#present().length;
        const { saved, settings } = this.#meta;
        return present > 0
            && (RESTART_RULES[settings.restart]({ present, living: this.#living().length })
                // a friend who has vanished doesn't end the game for good
                || Date.now() - Date.parse(saved.at) > WEEK_MS);
    }

    async #startIfReady() {
        if (this.state !== 'gathering' || this.#starting || this.#isClosing)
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
        connection.detach = this.#screens[place].attach((data) => connection.sendBinary(data));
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
        if (!isValidName(name))
            refuse('A name has 1 to 31 letters and digits.');
        if (this.#meta.places.some(({ hero }, i) =>
            i !== place && hero?.name.toLowerCase() === name.toLowerCase()))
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
        this.#starting ??= this.#startEngine().finally(() => { this.#starting = null; });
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
            await this.#useEngine();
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
            handlers: {
                output: (i, data) => this.#screens[i].output(data),
                control: (message) => this.#control(message),
            },
        });
        this.#engine = engine;
        engine.exited.then((result) => this.#exited(result))
            .catch((err) => this.#server.log(`game ${this.id}: ${err.stack}`));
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

    async #useEngine() {
        for (const name of SHARED_FILES) {
            const link = path.join(this.#dir, name);
            await fs.rm(link, { force: true });
            await fs.symlink(path.relative(this.#dir, path.join(this.#server.engineDir, name)), link);
        }
        this.#meta.engine = this.#server.engineId;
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
        const isSaved = await this.#saveFile() !== null;
        const isCrash = code !== 0;
        if (isCrash) {
            this.#server.log(`game ${this.id}: the engine ended with ${signal ?? code}\n${log}`);
            this.#forgetSinceSave();
        } else if (isSaved) {
            this.#noteSave(this.#meta.saved?.turn ?? null);
        }
        const startsAgain = !isSaved && !isCrash && this.#isUnbegun
            && (this.#stopReason === 'nobody' || this.#stopReason === 'server');
        this.#meta.state = isSaved ? 'saved' : startsAgain ? 'gathering' : 'ended';
        delete this.#meta.pid;
        await this.#store();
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

    // the server stops
    async close() {
        this.#isClosing = true;
        this.#graceTimers.forEach(clearTimeout);
        clearTimeout(this.#actionTimer);
        await this.#starting;
        const engine = this.#engine;
        if (engine) {
            this.#requestStop('server');
            await engine.exited;
            // #exited() writes the state
            while (this.state === 'running')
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
        await this.#storing;
    }
}
