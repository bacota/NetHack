// Keeps the games on this computer only: the record of each game
// (shared/requests.mjs) is the file game.json in the game's own directory,
// beside the saved game, which needs nothing more.  store-aws.mjs has the
// same functions; only one server may use a directory at a time.

import fs from 'node:fs/promises';
import path from 'node:path';
import { isNameFree } from '../shared/requests.mjs';

export const RECORD_FILE = 'game.json';

export async function writeRecord({ dir, record }) {
    const file = path.join(dir, RECORD_FILE);
    await fs.writeFile(`${file}.new`, `${JSON.stringify(record, null, 1)}\n`);
    await fs.rename(`${file}.new`, file);
}

export const readRecord = async (dir) =>
    JSON.parse(await fs.readFile(path.join(dir, RECORD_FILE), 'utf8'));

// the directories of games in gamesDir
export const gameIds = async (gamesDir) =>
    (await fs.readdir(gamesDir)).filter((name) => !name.startsWith('.'));

export class LocalStore {
    #gamesDir;
    #records = new Map();   // by key; the latest of those with the same name
    #canAllBeRead = true;

    static async open({ gamesDir, log }) {
        const store = new LocalStore();
        store.#gamesDir = gamesDir;
        const found = [];
        await Promise.all((await gameIds(gamesDir)).map(async (id) => {
            try {
                const record = await readRecord(path.join(gamesDir, id));
                if (!record.key)
                    throw new Error('it is from before games had names');
                found.push(record);
            } catch (err) {
                log(`game ${id} can't be read: ${err.message}`);
                store.#canAllBeRead = false;
            }
        }));
        const rank = (record) => `${record.state === 'ended' ? 0 : 1} ${record.created}`;
        found.sort((a, b) => (rank(a) < rank(b) ? -1 : 1));
        for (const record of found)
            store.#records.set(record.key, record);
        return store;
    }

    // --- for requests from the landing page

    async find(key) {
        return this.#records.get(key) ?? null;
    }

    // false if there is a game with that name after all
    async create({ record, now }) {
        const old = this.#records.get(record.key);
        if (!isNameFree({ record: old, now }))
            return false;
        this.#records.set(record.key, record);
        if (old && old.state !== 'ended')
            await this.#remove(old);
        await fs.mkdir(this.#dir(record), { recursive: true });
        await writeRecord({ dir: this.#dir(record), record });
        return true;
    }

    // --- for the server that runs the game

    // the record, to be changed only by update() from now on, or null if
    // another server has the game
    async claim(key) {
        return this.#records.get(key) ?? null;
    }

    async update(record) {
        if (this.#records.get(record.key)?.id === record.id)
            this.#records.set(record.key, record);
        await writeRecord({ dir: this.#dir(record), record });
    }

    // the engine has just written a saved game
    noteSave() {}

    async release() {}

    // the server of an earlier run has left these running
    async unfinished() {
        return [...this.#records.values()].filter(({ state }) => state === 'running');
    }

    // --- engine builds: they are all here

    async fetchBuild() {}
    async keepBuild() {}

    // ids of those that saved games need, or null if that isn't known
    neededBuilds() {
        return this.#canAllBeRead
            ? [...this.#records.values()].filter(({ state, saved }) => saved && state !== 'ended')
                .map(({ engine }) => engine) : null;
    }

    // games that nobody has wanted to play for a week, and that never started
    async cleanUp({ now = Date.now(), isInUse }) {
        for (const [key, record] of this.#records)
            if (record.state !== 'ended' && !isInUse(key) && isNameFree({ record, now })) {
                this.#records.delete(key);
                await this.#remove(record);
            }
    }

    #dir(record) {
        return path.join(this.#gamesDir, record.id);
    }

    async #remove(record) {
        await fs.rm(this.#dir(record), { recursive: true, force: true });
    }
}
