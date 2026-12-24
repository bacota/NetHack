// The records of games: the same rules for both stores.  And what only the
// table on DynamoDB can do: owners of games, and slots of containers.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { LostError } from '../shared/errors.mjs';
import { Registry } from '../shared/registry.mjs';
import { play } from '../shared/requests.mjs';
import { LocalStore } from '../server/store-local.mjs';
import { Slot } from '../server/slot.mjs';
import { isDynamoMissing, startDynamo } from './lib/aws.mjs';

const DAY_MS = 24 * 3600 * 1000;
const NOW = Date.now();

let dynamo;
let topDir;
let count = 0;
before(async () => {
    topDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nhregistry-'));
    dynamo = isDynamoMissing ? null : await startDynamo();
});
after(async () => {
    dynamo?.stop();
    await fs.rm(topDir, { recursive: true, force: true });
});

const newRegistry = async () => new Registry({ client: dynamo.client, table: await dynamo.createTable() });

// each kind, and how a test changes a record behind its back
const KINDS = [
    { kind: 'on this computer', skip: false, async open() {
        const gamesDir = path.join(topDir, `games${count++}`);
        await fs.mkdir(gamesDir);
        const registry = await LocalStore.open({ gamesDir, log() {} });
        return { registry, change: async (record) => registry.update(record) };
    } },
    { kind: 'on DynamoDB', skip: isDynamoMissing, async open() {
        const registry = await newRegistry();
        const owner = { id: 'c1', slot: 1 };
        await registry.takeSlot({ ...owner, leaseMs: 1e9 });
        return { registry, async change(record) {
            await registry.claim({ key: record.key, owner });
            await registry.update({ record, owner, hasOwner: false });
        } };
    } },
];

const answer = (promise) => promise.then(() => 'yes', (err) => `${err.status} ${err.message}`);
const HERO = { name: 'Bob', role: 'Wizard' };

for (const { kind, skip, open } of KINDS)
    describe(`records ${kind}`, { skip, concurrency: true }, () => {
        const ask = (registry, body, now = NOW) => answer(play({ body, registry, now }));
        const create = (game, more) => ({ action: 'create', game, players: 2, ...more });

        test('all answers', async () => {
            const { registry, change } = await open();
            const join = { action: 'join', game: 'friday' };
            const rejoin = { action: 'rejoin', game: 'FRIDAY', hero: 'bob' };
            assert.equal(await ask(registry, join), '404 There is no game called "friday".');
            assert.equal(await ask(registry, create('Friday')), 'yes');
            assert.equal(await ask(registry, create('friday')), '409 There is already a game called "Friday".');
            assert.equal(await ask(registry, join), 'yes');
            assert.equal(await ask(registry, rejoin), '404 That game has no hero called bob.');
            const record = await registry.find('friday');
            assert.deepEqual([record.name, record.places, record.settings],
                             ['Friday', [{ hero: null }, { hero: null }], { restart: 'majority', actionSeconds: 0 }]);
            record.places = [{ hero: HERO }, { hero: { ...HERO, name: 'Al' }, fate: 'died' }];
            await change(record);
            assert.equal(await ask(registry, join), '409 That game is full.');
            assert.equal(await ask(registry, rejoin), 'yes');
            assert.equal(await ask(registry, { ...rejoin, hero: 'AL' }), '409 Al is no longer in that game.');
            for (const state of ['running', 'saved']) {
                await change({ ...record, state });
                assert.match(await ask(registry, join), /^409 That game has started/);
                assert.equal(await ask(registry, rejoin), 'yes');
            }
            await change({ ...record, state: 'gathering', saved: { turn: 7, at: new Date(NOW).toISOString() } });
            assert.match(await ask(registry, join), /^409 That game has started/);
            await change({ ...record, state: 'ended' });
            assert.match(await ask(registry, join), /^404/);
            assert.match(await ask(registry, rejoin), /^404/);
            assert.equal(await ask(registry, create('friday')), 'yes', 'the name is free');
            assert.notEqual((await registry.find('friday')).id, record.id);
        });

        test('a name is free after a week, but never with a saved game', async () => {
            const { registry, change } = await open();
            await ask(registry, create('unused'));
            await ask(registry, create('saved'));
            await change({ ...await registry.find('saved'), state: 'saved',
                saved: { turn: 7, at: new Date(NOW).toISOString() } });
            for (const [days, unused] of [[6.9, /^409/], [7.1, /^yes/]]) {
                assert.match(await ask(registry, create('unused'), NOW + days * DAY_MS), unused);
                assert.match(await ask(registry, create('saved'), NOW + days * DAY_MS), /^409/);
            }
        });

        test('one of many gets the name', async () => {
            const { registry } = await open();
            for (const game of ['a', 'b', 'c']) {
                const answers = await Promise.all(Array.from({ length: 30 }, () => ask(registry, create(game))));
                assert.equal(answers.filter((a) => a === 'yes').length, 1);
            }
            const again = create('d', { requestId: 'r1' });
            assert.deepEqual([await ask(registry, again), await ask(registry, again)], ['yes', 'yes']);
        });
    });

describe('owners', { skip: isDynamoMissing, concurrency: true }, () => {
    const [one, two, other] = [{ id: 'one', slot: 1 }, { id: 'two', slot: 1 }, { id: 'three', slot: 2 }];
    const LEASE = { leaseMs: 60_000, now: NOW };
    const make = async () => {
        const registry = await newRegistry();
        await play({ body: { action: 'create', game: 'g', players: 1 }, registry, now: NOW });
        return registry;
    };
    const claim = (registry, owner, now = NOW) => registry.claim({ key: 'g', owner, now });

    test('only a container with a slot can have a game', async () => {
        const registry = await make();
        await assert.rejects(claim(registry, one), LostError);
        await registry.takeSlot({ ...one, ...LEASE });
        assert.equal(await registry.claim({ key: 'nothing', owner: one }), null);
        assert.equal((await claim(registry, one)).owner, undefined);
        assert.equal((await claim(registry, one)).owner.id, 'one', 'again, after the program has died');
        await assert.rejects(claim(registry, one, NOW + 61_000), LostError, 'its lease has run out');
    });

    test('a game passes to the next container in the slot, and the old one can\'t write', async () => {
        const registry = await make();
        await registry.takeSlot({ ...one, ...LEASE });
        const record = await claim(registry, one);
        await registry.update({ record: { ...record, turn: 1 }, owner: one });
        assert.equal(await registry.takeSlot({ ...two, ...LEASE }), false);
        const later = NOW + 61_000;
        assert.equal(await registry.takeSlot({ ...two, ...LEASE, now: later }), true);
        assert.equal((await claim(registry, two, later)).turn, 1);
        await assert.rejects(registry.update({ record: { ...record, turn: 2 }, owner: one }), LostError);
        await assert.rejects(registry.update({ record, owner: one, hasOwner: false }), LostError);
        assert.equal(await registry.renewSlot({ ...one, ...LEASE }), false);
        assert.equal((await registry.find('g')).turn, 1);
        // nor a game that now has the name of the old one
        await registry.update({ record: { ...record, state: 'ended' }, owner: two });
        await play({ body: { action: 'create', game: 'g', players: 1 }, registry, now: NOW });
        await assert.rejects(registry.update({ record, owner: two }), LostError);
    });

    test('a container in another slot must wait for the lease', async () => {
        const registry = await make();
        await registry.takeSlot({ ...one, ...LEASE });
        await registry.takeSlot({ ...other, ...LEASE, leaseMs: 1e9 });
        await claim(registry, one);
        await assert.rejects(claim(registry, other), LostError);
        assert.equal((await claim(registry, other, NOW + 61_000)).owner.id, 'one');
    });

    test('two containers that want the same game, a hundred times', async () => {
        const registry = await newRegistry();
        await registry.takeSlot({ ...one, ...LEASE });
        await registry.takeSlot({ ...other, ...LEASE });
        await Promise.all(Array.from({ length: 100 }, async (_, i) => {
            const key = `game${i}`;
            await play({ body: { action: 'create', game: key, players: 1 }, registry, now: NOW });
            const results = await Promise.all([one, other].map((owner) =>
                registry.claim({ key, owner, now: NOW }).then(() => 1, (err) => {
                    // both may fail if they are exactly at the same time;
                    // then the players just try again
                    if (!(err instanceof LostError))
                        throw err;
                    return 0;
                })));
            assert.ok(results[0] + results[1] <= 1, key);
            const { owner } = await registry.find(key);
            assert.equal(results[0] + results[1], owner ? 1 : 0);
        }));
    });

    test('ended games are deleted later, and only those', async () => {
        const registry = await make();
        await registry.takeSlot({ ...one, ...LEASE });
        const record = await claim(registry, one);
        await registry.update({ record: { ...record, state: 'saved' }, owner: one });
        assert.equal((await registry.find('g')).expiresAt, undefined);
        await registry.update({ record: { ...record, state: 'ended' }, owner: one, now: NOW });
        assert.equal((await registry.find('g')).expiresAt, Math.ceil(NOW / 1000) + 30 * 86400);
    });
});

describe('slots', { skip: isDynamoMissing, concurrency: true }, () => {
    test('what the Lambda sees while a container comes and goes', async () => {
        const registry = await newRegistry();
        const me = { slot: 1, id: 'one' };
        let starts = 0;
        const find = (now) => registry.findServer({ slot: 1, start: async () => { starts++; }, now });
        const state = (from, to) => registry.setSlotState({ ...me, from, to });
        assert.deepEqual(await Promise.all(Array.from({ length: 20 }, () => find(NOW))),
                         Array(20).fill('starting'));
        assert.equal(starts, 1);
        assert.equal(await find(NOW + 60_000), 'starting');
        assert.equal(starts, 1);
        await find(NOW + 121_000);
        assert.equal(starts, 2, 'the first one never came');

        assert.equal(await registry.takeSlot({ ...me, leaseMs: 60_000, now: NOW + 130_000 }), true);
        assert.equal(await find(NOW + 131_000), 'starting');
        assert.equal(await state('ready', 'stopping'), false);
        assert.equal(await state('starting', 'ready'), true);
        assert.equal(await find(NOW + 180_000), 'ready');
        assert.equal(await registry.renewSlot({ ...me, leaseMs: 60_000, now: NOW + 185_000 }), true);
        assert.equal(await find(NOW + 240_000), 'ready');
        assert.equal(await state('ready', 'stopping'), true);
        assert.equal(await find(NOW + 241_000), 'starting');
        assert.equal(starts, 2);
        await registry.leaveSlot(me);
        assert.equal(await registry.renewSlot({ ...me, leaseMs: 60_000 }), false);
        assert.deepEqual(await Promise.all([find(NOW + 242_000), find(NOW + 242_000)]), ['starting', 'starting']);
        assert.equal(starts, 3, 'at once after it has stopped');

        // one that dies without a word
        await registry.takeSlot({ ...me, id: 'two', leaseMs: 60_000, now: NOW + 250_000 });
        await registry.setSlotState({ slot: 1, id: 'two', from: 'starting', to: 'ready' });
        assert.equal(await find(NOW + 309_000), 'ready');
        assert.equal(await find(NOW + 311_000), 'starting');
        assert.equal(starts, 4);
    });

    test('a start that fails is tried again by the next request', async () => {
        const registry = await newRegistry();
        const find = (now, start) => registry.findServer({ slot: 1, start, now });
        await assert.rejects(find(NOW, async () => { throw new Error('ECS says no'); }), /ECS says no/);
        let hasStarted = false;
        await find(NOW + 2000, async () => { hasStarted = true; });
        assert.equal(hasStarted, true);
    });

    const TIMES = { leaseMs: 600, renewMs: 150, giveUpMs: 400, pollMs: 20 };
    const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

    test('a container keeps its slot, and the next one waits for it', async () => {
        const registry = await newRegistry();
        const log = [];
        const events = [];
        const make = (id) => new Slot({
            registry, owner: { id, slot: 1 }, log: (line) => log.push(line),
            onLost: () => events.push(`${id} lost`), ...TIMES,
        });
        const [first, second] = [make('one'), make('two')];
        await first.take();
        await first.ready();
        const taken = second.take().then(() => events.push('two has it'));
        await sleep(1500);
        assert.deepEqual(events, []);
        assert.equal(await first.stopping(), true);
        await first.leave();
        await taken;
        assert.deepEqual([events, log], [['two has it'], []]);
        await second.leave();
    });

    for (const [how, renewSlot, logged] of [
        ['can\'t be reached', () => Promise.reject(new Error('no network')), /no network/],
        ['doesn\'t answer', () => new Promise(() => {}), null],
    ])
        test(`a container stops before its lease runs out if the table ${how}`, async () => {
            const registry = await newRegistry();
            const log = [];
            let lostAt = null;
            const slot = new Slot({
                registry: { takeSlot: (...args) => registry.takeSlot(...args), renewSlot },
                owner: { id: 'one', slot: 1 }, log: (line) => log.push(line),
                onLost: () => { lostAt = Date.now(); }, ...TIMES,
            });
            const from = Date.now();
            await slot.take();
            await sleep(700);
            assert.ok(lostAt - from >= 390 && lostAt - from < 600, `after ${lostAt - from} ms`);
            assert.ok(logged ? log.every((line) => logged.test(line)) && log.length : !log.length);
        });
});
