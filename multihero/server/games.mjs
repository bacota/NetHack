// The games that this server has in memory: those that run, and those whose
// players are here.  The others are only records in the store, and are
// opened when somebody comes.

import path from 'node:path';
import { LostError, PlayerError, refuse } from '../shared/errors.mjs';
import { Game } from './game.mjs';

export class Games {
    #gamesDir;
    #server;                    // see startServer() in host.mjs
    #byKey = new Map();         // key -> entry { game, visitors, promise }
    #entries = new Set();       // also games that have ended, while someone reads how
    #leaving = new Map();       // key -> promise: written for the last time
    #onChange;

    constructor({ gamesDir, server, onChange = () => {} }) {
        this.#gamesDir = gamesDir;
        this.#server = server;
        this.#onChange = onChange;
    }

    get hasActive() { return [...this.#entries].some(({ game }) => !game || game.isActive); }

    isInUse(key) { return this.#byKey.has(key) || this.#leaving.has(key); }

    // the game with an id, if it is open
    byId(id) {
        return [...this.#entries].find(({ game }) => game?.id === id)?.game;
    }

    // Calls visit(game) with the game of that name.  The game stays here
    // until then, and longer if visit() has brought a player.
    async visit({ name, key, visit }) {
        let entry = this.#byKey.get(key);
        if (!entry) {
            if (this.#server.maxGames && this.#entries.size >= this.#server.maxGames)
                refuse('The server is full. Try again later.', { status: 503 });
            // two players who come at the same moment get the same game
            entry = { game: null, visitors: 0 };
            entry.promise = this.#open({ name, key }).then((game) => { entry.game = game; });
            this.#byKey.set(key, entry);
            this.#entries.add(entry);
        }
        entry.visitors++;
        try {
            await entry.promise;
            return await visit(entry.game);
        } finally {
            entry.visitors--;
            this.#check(entry);
        }
    }

    async #open({ name, key }) {
        await this.#leaving.get(key);
        const { store, buildsDir } = this.#server;
        const record = await store.claim(key).catch((err) => {
            if (!(err instanceof LostError))
                throw err;
            throw new PlayerError(`The game "${name}" is on another server.`,
                                  { status: 409, canRetry: true });
        });
        if (!record || record.state === 'ended')
            throw new PlayerError(`There is no game called "${name}".`, { status: 404 });
        const dir = path.join(this.#gamesDir, record.id);
        if (record.saved)
            await store.fetchBuild({ id: record.engine, buildsDir });
        return Game.open({ dir, server: this.#server, record });
    }

    // something has happened to a game that may have been the last
    changed(game) {
        for (const entry of this.#entries)
            if (entry.game === game)
                this.#check(entry);
    }

    #check(entry) {
        const { game } = entry;
        const forget = () => {
            for (const [key, other] of this.#byKey)
                if (other === entry)
                    this.#byKey.delete(key);
        };
        if (!game) {                    // it couldn't be opened
            if (!entry.visitors) {
                forget();
                this.#entries.delete(entry);
            }
        } else {
            if (game.state === 'ended')
                forget();               // the name is free
            if (game.isFree && !entry.visitors && this.#entries.delete(entry)) {
                forget();
                this.#leave(game);
            }
        }
        this.#onChange();
    }

    #leave(game) {
        const { store, log } = this.#server;
        const { key } = game;
        const left = Promise.resolve(this.#leaving.get(key))
            .then(() => game.stored())
            .then(() => store.release(game.record))
            .catch((err) => log(`game ${game.id}: ${err.stack}`))
            .finally(() => {
                if (this.#leaving.get(key) === left)
                    this.#leaving.delete(key);
            });
        this.#leaving.set(key, left);
    }

    // Games that an earlier run of the server has left running: their engines
    // have noticed that, and have saved them.
    async recover() {
        await Promise.all((await this.#server.store.unfinished()).map(({ name, key }) =>
            this.visit({ name, key, visit() {} }).catch((err) => {
                this.#server.log(`game "${name}" can't be opened: ${err.stack}`);
            })));
        await Promise.all(this.#leaving.values());
    }

    abandon() {
        for (const { game } of this.#entries)
            game?.abandon();
    }

    // saves all games
    async close() {
        await Promise.all([...this.#entries].map(async (entry) => {
            await entry.promise.catch(() => {});
            await entry.game?.close();
            this.#check(entry);
        }));
        await Promise.all(this.#leaving.values());
    }
}
