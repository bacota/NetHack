// One game: its directory, its places and who plays them, and the engine
// while it runs.  What depends on the kind of client is in clients/.
//
// A game is in one of these states:
//   gathering  players choose their heroes
//   running    the engine runs
//   saved      it has saved the game; it starts again when a player comes
//   ended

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
    #isStopRequested = false;
    #isClosing = false;
    #graceTimers = [];  // for each place whose player has gone

    constructor({ dir, server, meta }) {
        this.#dir = dir;
        this.#server = server;
        this.#meta = meta;
        this.#connections = meta.places.map(() => null);
    }

    // returns the game and the tokens of its places
    static async create({ gamesDir, server, places, isDebug = false }) {
        const id = randomBytes(8).toString('hex');
        const dir = path.join(gamesDir, id);
        await fs.mkdir(path.join(dir, 'save'), { recursive: true });
        for (const name of SHARED_FILES)
            await fs.symlink(path.resolve(server.engineDir, name), path.join(dir, name));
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
                places: players.map(({ playerId }) => ({ playerId, hero: null })),
            },
        });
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
            meta.state = await game.#hasSave() ? 'saved' : 'ended';
            await game.#store();
        }
        return game;
    }

    get id() { return this.#meta.id; }
    get state() { return this.#meta.state; }
    get playerIds() { return this.#meta.places.map((place) => place.playerId); }

    // -1 after the place has been dropped
    placeOf(playerId) { return this.playerIds.indexOf(playerId); }

    async #store() {
        const file = path.join(this.#dir, 'game.json');
        await fs.writeFile(`${file}.new`, `${JSON.stringify(this.#meta, null, 1)}\n`);
        await fs.rename(`${file}.new`, file);
    }

    async #hasSave() {
        return (await fs.readdir(path.join(this.#dir, 'save'))).length > 0;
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
        }));
        this.#broadcast({ type: 'lobby', state: this.state, places });
    }

    // --- connections: { send(message), sendBinary(data), close(reason) }

    async connect({ place, kind, connection }) {
        if (!CLIENT_KINDS.has(kind))
            refuse('This server has no games for that kind of client.');
        this.#connections[place]?.close('replaced');
        this.#connections[place] = connection;
        clearTimeout(this.#graceTimers[place]);
        this.#engine?.setAutomatic(place, false);
        connection.send({
            type: 'hello', game: this.id, place, protocol: 1, state: this.state,
            rules: this.#server.rules,
        });
        this.#sendLobby();
        if (this.state === 'running') {
            this.#showScreen(place);
            this.#sendTurn(connection);
        } else if (this.state === 'saved') {
            await this.#start();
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
        this.#sendLobby();
        if (this.state === 'running' && !this.#meta.places[place].fate)
            this.#graceTimers[place] = setTimeout(() => this.#playWithout(place),
                                                  this.#server.graceMs);
    }

    // a player hasn't come back
    #playWithout(place) {
        // with several heroes the game can't be saved yet (stage 8 of the
        // plan); when all are automatic, the engine waits
        if (this.#connections.length === 1)
            this.#requestStop();
        else
            this.#engine?.setAutomatic(place, true);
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
        if (this.#meta.places.every((p) => p.hero) && this.#connections.every((c) => c))
            await this.#start();
    }

    #checkGathering() {
        if (this.state !== 'gathering' || this.#starting)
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
        const away = places.find(({ hero }, i) => hero && !this.#connections[i]);
        if (away)
            refuse(`The player of ${away.hero.name} isn't connected.`);
        this.#connections.forEach((connection, i) => {
            if (!places[i].hero)
                connection?.close('started without you');
        });
        this.#connections = this.#connections.filter((_, i) => places[i].hero);
        this.#meta.places = places.filter(({ hero }) => hero);
        // the numbers of the places have changed
        this.#connections.forEach((connection, i) => connection.send({ type: 'place', place: i }));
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

    async #startEngine() {
        const { places } = this.#meta;
        if (this.state === 'gathering')
            for (const place of places)
                Object.assign(place.hero, completeChoice(this.#server.rules, place.hero));
        this.#isStopRequested = false;
        this.#turnOf = null;
        // clients that stay from an earlier run get an empty screen first
        this.#screens.forEach((screen) => screen.close());
        this.#screens = places.map((_, i) => new terminal.Screen({
            ...SCREEN, toEngine: (data) => this.#engine?.input(i, data),
        }));
        const engine = await Engine.start({
            dir: this.#dir,
            heroes: places.map(({ hero }) => ({ ...hero, ...SCREEN })),
            isDebug: this.#meta.isDebug,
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
        places.forEach((_, i) => this.#showScreen(i));
        if (this.#isClosing)
            this.#requestStop();
    }

    #control(message) {
        if (message.type === 'waiting') {
            if (this.#turnOf !== message.hero) {
                this.#turnOf = message.hero;
                for (const connection of this.#connections)
                    if (connection)
                        this.#sendTurn(connection);
            }
            this.#screens[message.hero].waiting(message);
        } else if (message.type === 'left') {
            this.#meta.places[message.hero].fate = message.how;
            clearTimeout(this.#graceTimers[message.hero]);
            this.#store().then(() => this.#sendFate(message.hero))
                .catch((err) => this.#server.log(`game ${this.id}: ${err.stack}`));
        } else if (message.type === 'error') {
            this.#server.log(`game ${this.id}: ${message.text}`);
        }
    }

    #requestStop() {
        this.#isStopRequested = true;
        this.#engine?.save();
    }

    async #exited({ code, signal, log }) {
        this.#engine = null;
        this.#turnOf = null;
        const isSaved = await this.#hasSave();
        const isCrash = code !== 0;
        if (isCrash)
            this.#server.log(`game ${this.id}: the engine ended with ${signal ?? code}\n${log}`);
        this.#meta.state = isSaved ? 'saved' : 'ended';
        delete this.#meta.pid;
        await this.#store();
        const isWanted = this.#isStopRequested && !this.#isClosing
            && this.#connections.some((c) => c);
        if (isSaved && isWanted) {
            // someone came back while it was saving because nobody was there
            await this.#start();
            return;
        }
        this.#sendLobby();
        const state = isCrash && !isSaved ? 'crashed' : this.state;
        await Promise.all(this.#connections.map(async (connection, place) => {
            if (this.#meta.places[place].fate)
                return;         // they know already
            // the last hero has a log too
            const log = state === 'ended'
                ? await fs.readFile(path.join(this.#dir, `hero${place}.txt`), 'utf8').catch(() => '')
                : '';
            connection?.send({ type: 'ended', state, log });
        }));
    }

    // the server stops
    async close() {
        this.#isClosing = true;
        this.#graceTimers.forEach(clearTimeout);
        await this.#starting;
        const engine = this.#engine;
        if (engine) {
            this.#requestStop();
            await engine.exited;
            // #exited() writes the state
            while (this.state === 'running')
                await new Promise((resolve) => setTimeout(resolve, 10));
        }
        for (const connection of this.#connections)
            connection?.close('server stopped');
        this.#screens.forEach((screen) => screen.close());
        this.#screens = [];
    }
}
