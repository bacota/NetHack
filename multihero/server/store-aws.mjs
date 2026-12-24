// Keeps the games on AWS: their records in DynamoDB (shared/registry.mjs),
// saved games and engine builds in S3.  Same functions as store-local.mjs.
//
// The directory of a game is only a copy.  It is made when the game is
// opened, and removed when it is given up.  In between it also has the
// record (game.json), as the local store writes it: if the server program
// dies, and not the whole container, it goes on from there.
//
// S3:
//   NAME/ID/TURN-RANDOM    a saved game.  NAME is the game's, in lower case,
//                          for people who look for it; ID tells it from
//                          earlier games with that name.  It is uploaded
//                          under a new name, and then the record is made to
//                          point to it.  A server that has lost the game
//                          can't do that, and nobody will read what it has
//                          uploaded.
//   .engines/BUILD/FILE    no game's name has a dot

import { randomBytes } from 'node:crypto';
import { linkSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
    DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand,
} from '@aws-sdk/client-s3';
import { LostError } from '../shared/errors.mjs';
import { buildId, FILES } from './builds.mjs';
import { gameIds, readRecord, writeRecord } from './store-local.mjs';

const SAVE_FILE = path.join('save', 'game');
const MAX_PAUSE_MS = 30_000;
const LAST_FILE = 'complete';   // the last one of a build

const engineObject = ({ id, name }) => `.engines/${id}/${name}`;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const exists = (file) => fs.stat(file).then(() => true, () => false);

export class AwsStore {
    #registry;
    #s3;
    #bucket;
    #gamesDir;
    #owner;
    #log;
    #onLost;
    #onTrouble;
    #troubleMs;
    #firstPauseMs;
    #games = new Map();     // id -> what is known about an open game

    // owner: { id, slot }.  onLost(id): another server has the game now.
    // onTrouble(id, isTrouble): a game couldn't be uploaded for troubleMs, or
    // can again.
    constructor({
        registry, s3, bucket, gamesDir, owner, log, onLost = () => {}, onTrouble = () => {},
        troubleMs = 5 * 60_000, firstPauseMs = 1000,
    }) {
        this.#registry = registry;
        this.#s3 = s3;
        this.#bucket = bucket;
        this.#gamesDir = gamesDir;
        this.#owner = owner;
        this.#log = log;
        this.#onLost = onLost;
        this.#onTrouble = onTrouble;
        this.#troubleMs = troubleMs;
        this.#firstPauseMs = firstPauseMs;
    }

    // --- records

    find(key) {
        return this.#registry.find(key);
    }

    // Throws a LostError if another server has the game.
    async claim(key) {
        const remote = await this.#registry.claim({ key, owner: this.#owner });
        if (!remote)
            return null;
        const { owner: before, ...record } = remote;
        const dir = this.#dir(record.id);
        const game = {
            record, uploaded: record.saved, next: null, uploads: null, count: 0,
            writing: Promise.resolve(), isGivenUp: false, isLost: false,
        };
        const journal = await readRecord(dir).catch(() => null);
        if (journal && before?.id === this.#owner.id) {
            // this server had the game when it died
            game.record = journal;
            this.#games.set(record.id, game);
            if (journal.saved && journal.saved.at !== record.saved?.at)
                this.noteSave({ record: journal, file: path.join(dir, SAVE_FILE) });
            return journal;
        }
        await fs.rm(dir, { recursive: true, force: true });
        if (record.saved)
            await this.#download({ record, dir });
        this.#games.set(record.id, game);
        return record;
    }

    async #download({ record, dir }) {
        const { object, at } = record.saved;
        const file = path.join(dir, SAVE_FILE);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, await this.#read(object));
        // it isn't newer than the record
        await fs.utimes(file, new Date(at), new Date(at));
    }

    async update(record) {
        const game = this.#games.get(record.id);
        game.record = record;
        await writeRecord({ dir: this.#dir(record.id), record });
        await this.#write(game);
    }

    // One after the other, each with what is known by then.  A game that has
    // ended is given up at once: its name may be used again.
    #write(game, { hasOwner = true } = {}) {
        game.writing = game.writing.catch(() => {}).then(async () => {
            if (game.isGivenUp)
                return;
            const isLast = !hasOwner || game.record.state === 'ended';
            await this.#registry.update({
                record: this.#remoteRecord(game), owner: this.#owner, hasOwner: !isLast,
            });
            game.isGivenUp = isLast;
        }).catch((err) => {
            if (err instanceof LostError && !game.isLost) {
                game.isLost = true;
                this.#onLost(game.record.id);
            }
            throw err;
        });
        return game.writing;
    }

    // what another server may believe: only what has been uploaded
    #remoteRecord({ record, uploaded }) {
        const { pid, ...rest } = record;
        if (record.state === 'ended')
            return { ...rest, saved: null };
        const isUploaded = (record.saved?.at ?? null) === (uploaded?.at ?? null);
        // "running" says that more has happened since
        return { ...rest, saved: uploaded, state: isUploaded ? rest.state : 'running' };
    }

    // The game won't be used here any more.
    async release(record) {
        const game = this.#games.get(record.id);
        try {
            await game.uploads;
            if (!game.isLost)
                await this.#write(game, { hasOwner: false });
            if (record.state === 'ended' && game.uploaded)
                this.#remove(game.uploaded.object);
        } catch (err) {
            if (!(err instanceof LostError))
                throw err;
        }
        this.#games.delete(record.id);
        await fs.rm(this.#dir(record.id), { recursive: true, force: true });
    }

    // games of which this server had the directories when it died
    async unfinished() {
        const records = [];
        for (const id of await gameIds(this.#gamesDir)) {
            const record = await readRecord(this.#dir(id)).catch(() => null);
            if (record && (await this.#registry.find(record.key))?.id === id)
                records.push(record);
            else
                await fs.rm(this.#dir(id), { recursive: true, force: true });
        }
        return records;
    }

    neededBuilds() { return null; }

    async cleanUp() {}

    // --- saved games

    // The engine has just written a saved game.  It replaces the file by
    // renaming, so a link keeps this one until it is uploaded.
    noteSave({ record, file }) {
        const game = this.#games.get(record.id);
        const link = path.join(this.#dir(record.id), `upload.${process.pid}.${++game.count}`);
        try {
            linkSync(file, link);
        } catch (err) {
            this.#log(`game ${record.id}: ${err.message}`);
            return;
        }
        // only the last one of those that wait is of any use
        if (game.next)
            fs.rm(game.next.link, { force: true }).catch(() => {});
        game.next = { link, saved: record.saved };
        game.uploads ??= this.#upload(game).finally(() => { game.uploads = null; });
        game.uploads.catch(() => {});       // release() wants to know
    }

    async #upload(game) {
        let failingSince = null;
        let pause = this.#firstPauseMs;
        let isTrouble = false;
        const { id, key } = game.record;
        while (game.next && !game.isLost) {
            const { next } = game;
            game.next = null;
            const object = `${key}/${id}/${next.saved.turn ?? 0}-${randomBytes(4).toString('hex')}`;
            try {
                await this.#s3.send(new PutObjectCommand({
                    Bucket: this.#bucket, Key: object, Body: await fs.readFile(next.link),
                }));
            } catch (err) {
                this.#log(`game ${id} can't be uploaded: ${err.message}`);
                failingSince ??= Date.now();
                if (!isTrouble && Date.now() - failingSince >= this.#troubleMs) {
                    isTrouble = true;
                    this.#onTrouble(id, true);
                }
                await sleep(pause);
                pause = Math.min(2 * pause, MAX_PAUSE_MS);
                game.next ??= next;         // unless there is a newer one now
                if (game.next !== next)
                    await fs.rm(next.link, { force: true });
                continue;
            }
            await fs.rm(next.link, { force: true });
            failingSince = null;
            pause = this.#firstPauseMs;
            if (isTrouble) {
                isTrouble = false;
                this.#onTrouble(id, false);
            }
            await this.#pointTo({ game, saved: { ...next.saved, object } });
        }
    }

    async #pointTo({ game, saved }) {
        const old = game.uploaded;
        game.uploaded = saved;
        for (let pause = this.#firstPauseMs; ; pause = Math.min(2 * pause, MAX_PAUSE_MS)) {
            try {
                await this.#write(game);
                break;
            } catch (err) {
                if (err instanceof LostError)
                    throw err;
                this.#log(`game ${game.record.id}: ${err.message}`);
                await sleep(pause);
            }
        }
        if (old)
            this.#remove(old.object);
    }

    // The bucket keeps old versions for a while.  If this fails, an object
    // stays that nobody needs.
    #remove(object) {
        this.#s3.send(new DeleteObjectCommand({ Bucket: this.#bucket, Key: object }))
            .catch((err) => this.#log(`${object} can't be deleted: ${err.message}`));
    }

    // --- engine builds

    // a build that was made elsewhere
    async fetchBuild({ id, buildsDir }) {
        const dir = path.join(buildsDir, id);
        if (await exists(dir))
            return;
        const unfinished = await fs.mkdtemp(`${dir}.`);
        await Promise.all(FILES.map(async (name) =>
            fs.writeFile(path.join(unfinished, name), await this.#read(engineObject({ id, name })))));
        await fs.chmod(path.join(unfinished, 'nethack'), 0o755);
        if (await buildId(unfinished) !== id)
            throw new Error(`the engine build ${id} is damaged`);
        await fs.rename(unfinished, dir).catch(async (err) => {
            if (!await exists(dir))         // else another game wanted it too
                throw err;
            await fs.rm(unfinished, { recursive: true });
        });
    }

    async keepBuild({ id, dir }) {
        const key = (name) => engineObject({ id, name });
        try {
            await this.#s3.send(new HeadObjectCommand({ Bucket: this.#bucket, Key: key(LAST_FILE) }));
            return;
        } catch (err) {
            if (err.$metadata?.httpStatusCode !== 404)
                throw err;
        }
        const put = (name, body) => this.#s3.send(new PutObjectCommand({
            Bucket: this.#bucket, Key: key(name), Body: body,
        }));
        await Promise.all(FILES.map(async (name) => put(name, await fs.readFile(path.join(dir, name)))));
        await put(LAST_FILE, `${id}\n`);
    }

    // ---

    async #read(key) {
        const { Body } = await this.#s3.send(new GetObjectCommand({ Bucket: this.#bucket, Key: key }));
        return Body.transformToByteArray();
    }

    #dir(id) {
        return path.join(this.#gamesDir, id);
    }
}
