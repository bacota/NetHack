// The server as it runs on AWS, with real engines, DynamoDB Local, and a
// stand-in for S3: games that move from one container to the next, and
// everything that may go wrong on the way.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startContainer } from '../server/container.mjs';
import { Registry } from '../shared/registry.mjs';
import { play } from '../shared/requests.mjs';
import { buildEngine } from './lib/build.mjs';
import { isDynamoMissing, startDynamo, startS3 } from './lib/aws.mjs';
import { Client } from './lib/client.mjs';

const OPTIONS = '!legacy,!tutorial,!tips,!autopickup,pettype:none,time,!safe_wait';
const HEROES = [{ name: 'Alice', role: 'Valkyrie' }, { name: 'Bob', role: 'Archeologist' }];
// a test that waits for something forever says so
const LIMITS = { skip: isDynamoMissing, concurrency: true, timeout: 40_000 };
const TIMES = {
    slotTimes: { leaseMs: 3000, renewMs: 500, giveUpMs: 2000, pollMs: 50 },
    storeTimes: { firstPauseMs: 50 },
};

let dynamo;
let engineDir;
let topDir;
let count = 0;
const running = new Set();
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

before(async () => {
    engineDir = path.join(await buildEngine({ name: 'current' }), 'playground');
    topDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nhaws-'));
    dynamo = isDynamoMissing ? null : await startDynamo();
});
after(async () => {
    await Client.closeAll();
    await Promise.all([...running].map((c) => c.stop()));
    dynamo?.stop();
    await fs.rm(topDir, { recursive: true, force: true });
});

async function eventually(probe, what) {
    for (let i = 0; i < 400; i++) {
        const result = await probe();
        if (result)
            return result;
        await sleep(25);
    }
    return assert.fail(`timeout: ${what}`);
}

// Puts a wire between a container and AWS that can be cut.
function newWire() {
    const wire = {
        isCut: false,
        reach: (service) => new Proxy(service, {
            get(target, name) {
                const value = target[name];
                return typeof value !== 'function' ? value : (...args) => (wire.isCut
                    ? Promise.reject(new Error('cut off')) : value.apply(target, args));
            },
        }),
    };
    return wire;
}

// an environment: a table and a bucket
async function newWorld(t) {
    const s3 = await startS3();
    const table = await dynamo.createTable();
    const registry = new Registry({ client: dynamo.client, table });
    const mine = new Set();
    t.after(async () => {
        await Promise.all([...mine].filter((c) => running.has(c)).map((c) => c.stop()));
        s3.stop();
    });
    const world = {
        s3, registry, events: [],
        // a container with an empty disk, unless it is given one
        async start({
            id = `c${++count}`, gamesDir = path.join(topDir, id), reach = (service) => service, ...more
        } = {}) {
            await fs.mkdir(gamesDir, { recursive: true });
            const log = [];
            const event = (text) => world.events.push(`${id} ${text}`);
            const container = await startContainer({
                registry: reach(registry), s3: reach(s3.client), bucket: 'saves', owner: { id, slot: 1 }, gamesDir, engineDir,
                port: 0, engineEnv: { NH_TESTSEED: '3' }, graceMs: 200, log: (line) => log.push(line),
                cloud: {
                    publish: async () => event('published'),
                    setDesiredCount: async (n) => event(`desired ${n}`),
                },
                onLost: () => event('lost'), onIdle: () => event('idle'), retryMs: 10, ...TIMES, ...more,
            });
            running.add(container);
            mine.add(container);
            const { stop } = container;
            return Object.assign(container, { id, gamesDir, log, stop(options) {
                running.delete(container);
                return stop(options);
            } });
        },
        // as the Lambda does it
        create: (game, players = 1) => play({ registry, body: { action: 'create', game, players } }),
        record: (key) => registry.find(key),
        saves: () => [...s3.objects.keys()].filter((key) => key.startsWith('games/')),
    };
    return world;
}

async function join(container, names) {
    const client = await Client.open(container.url);
    client.send({ type: 'join', ...names, client: 'terminal' });
    await client.message('hello');
    return client;
}

const turn = (client) => Number(/T:(\d+)/.exec(client.text())?.[1] ?? 0);

// all are at a command
async function settle(clients) {
    for (;;) {
        await Promise.all(clients.map((c) => c.until(() => /T:\d+|--More/.test(c.text()), 'the map')));
        await Promise.all(clients.map((c) => c.quiet()));
        const asked = clients.filter((c) => /--More/.test(c.text()));
        if (!asked.length)
            return clients;
        asked.forEach((c) => c.type('\n'));
    }
}

async function begin({ world, container, game = 'Game', players = 1 }) {
    await world.create(game, players);
    const clients = [];
    for (const hero of HEROES.slice(0, players)) {
        const client = await join(container, { game });
        client.send({ type: 'hero', race: 'human', options: OPTIONS, ...hero });
        clients.push(client);
    }
    return settle(clients);
}

const rejoin = async (container, { game = 'Game', players = 1 } = {}) => settle(await Promise.all(
    HEROES.slice(0, players).map(({ name }) => join(container, { game, hero: name }))));

async function playUntil(clients, until) {
    await Promise.all(clients.map((client) => client.until(() => {
        if (turn(client) >= until)
            return true;
        if (client.latest.waiting?.place === client.place || clients.length === 1)
            client.type('s');
        return false;
    }, `turn ${until}`)));
    await settle(clients);
}

const isUploaded = (world, more = () => true) => eventually(async () => {
    const { saved } = await world.record('game');
    return saved?.object && world.s3.objects.has(saved.object) && more(saved) && saved;
}, 'an uploaded save');

const savedNow = async (clients) => {
    clients[0].type('Sy');
    for (const client of clients.slice(1))
        await client.until(() => client.latest.lobby.proposal, 'a proposal')
            .then(() => client.send({ type: 'vote', on: 'save', yes: true }));
    await Promise.all(clients.map((client) => client.closed));
};

describe('games on AWS', LIMITS, () => {
    test('a game goes on in another container with an empty disk', async (t) => {
        const world = await newWorld(t);
        const first = await world.start();
        const clients = await begin({ world, container: first, players: 2 });
        clients.forEach((client, place) => { client.place = place; });
        await playUntil(clients, 13);
        // the first save, in turn 10, is uploaded while they play
        await isUploaded(world);
        assert.equal((await world.record('game')).owner.id, first.id);
        const at = turn(clients[0]);
        await first.stop();
        assert.deepEqual(await Promise.all(clients.map(async (c) => (await c.closed).reason)),
                         ['server stopped', 'server stopped']);
        const record = await world.record('game');
        assert.deepEqual([record.state, record.owner, record.pid], ['saved', undefined, undefined]);
        assert.equal(world.saves().length, 1, 'only the last one');
        assert.deepEqual(await fs.readdir(first.gamesDir), ['.engines']);

        const second = await world.start();
        const back = await rejoin(second, { players: 2 });
        assert.ok(Math.abs(turn(back[0]) - at) <= 1, `${turn(back[0])} ${at}`);
        assert.match(back[1].text(), /Bob/);
        await second.stop();
        assert.deepEqual([first.log, second.log], [[], []]);
        assert.deepEqual(world.events, [`${first.id} published`, `${second.id} published`]);
    });

    test('a container that is destroyed: the game goes on from the last upload', async (t) => {
        const world = await newWorld(t);
        const wire = newWire();
        const first = await world.start({ reach: wire.reach });
        const [client] = await begin({ world, container: first });
        await playUntil([client], 12);
        const saved = await isUploaded(world);
        // nothing that it does from now on reaches the others
        wire.isCut = true;
        client.type('5s');
        await client.until(() => turn(client) >= 16, 'more turns');
        const second = await world.start();     // when the lease has run out
        assert.deepEqual(world.events, [`${first.id} published`, `${first.id} lost`, `${second.id} published`]);
        assert.equal((await client.closed).reason, 'server stopped');
        const [back] = await rejoin(second);
        assert.ok(turn(back) >= saved.turn && turn(back) < 16, `${turn(back)} ${saved.turn}`);
        assert.equal((await world.record('game')).owner.id, second.id);
        // it is back, and too late
        wire.isCut = false;
        await first.stop();
        assert.equal((await world.record('game')).owner.id, second.id);
    });

    test('games that are given up leave nothing behind, and one that ended frees its name', async (t) => {
        const world = await newWorld(t);
        const container = await world.start();
        const [client] = await begin({ world, container });
        await playUntil([client], 12);
        await savedNow([client]);
        await eventually(async () => !(await world.record('game')).owner, 'no owner');
        await eventually(async () => (await fs.readdir(container.gamesDir)).length === 1, 'an empty disk');
        const [back] = await rejoin(container);
        back.type('#quit\n');
        await back.screen(/Really quit/);
        back.type('y');
        const keys = setInterval(() => back.type('q'), 50);
        assert.equal((await back.message('ended')).state, 'ended');
        clearInterval(keys);
        await eventually(async () => (await world.record('game')).state === 'ended', 'the end');
        // while the player still reads how it went
        await world.create('game');
        const next = await join(container, { game: 'game' });
        assert.equal(next.latest.hello.state, 'gathering');
        await back.close();
        await eventually(() => !world.saves().length, 'no saves');
        await next.close();
        await container.stop();
        assert.deepEqual(container.log, []);
    });

    test('a server that has lost its slot kills its games and can\'t save', async (t) => {
        const world = await newWorld(t);
        const first = await world.start();
        const [client] = await begin({ world, container: first });
        await playUntil([client], 12);
        const saved = await isUploaded(world);
        // as if it had been frozen past its lease, and somebody else had come
        const thief = { id: 'thief', slot: 1 };
        await world.registry.takeSlot({ ...thief, leaseMs: 1e6, now: Date.now() + 1e6 });
        const stolen = await world.registry.claim({ key: 'game', owner: thief, now: Date.now() });
        assert.equal(stolen.owner.id, first.id);
        client.type('20s');
        assert.equal((await client.closed).reason, 'server stopped');
        await eventually(() => world.events.includes(`${first.id} lost`), 'the loss');
        assert.match(first.log.join('\n'), /slot is lost/);
        await sleep(300);
        const record = await world.record('game');
        assert.deepEqual([record.owner.id, record.saved], ['thief', saved]);
        assert.ok(world.s3.objects.has(saved.object));
        await first.stop();
        assert.equal((await world.record('game')).owner.id, 'thief');
    });

    test('a server that has lost only a game stops that one', async (t) => {
        const world = await newWorld(t);
        const container = await world.start();
        const [lost] = await begin({ world, container });
        const [kept] = await begin({ world, container, game: 'Other' });
        await playUntil([lost], 12);
        const saved = await isUploaded(world);
        const thief = { id: 'thief', slot: 2 };
        await world.registry.takeSlot({ ...thief, leaseMs: 1e6 });
        await world.registry.claim({ key: 'game', owner: thief, now: Date.now() + 1e5 });
        await playUntil([kept], 5);
        // it notices when it writes the next time
        lost.type('Sy');
        await lost.closed;
        await eventually(() => /belongs to another server/.test(container.log.join()), 'the loss');
        const record = await world.record('game');
        assert.deepEqual([record.owner.id, record.saved], ['thief', saved]);
        const again = await Client.open(container.url);
        again.send({ type: 'join', game: 'game', hero: 'Alice', client: 'terminal' });
        assert.equal((await again.message('error')).canRetry, true);
        await playUntil([kept], 15);
        await again.close();
        await container.stop();
        assert.equal((await world.record('other')).state, 'saved');
        assert.equal((await world.record('game')).owner.id, 'thief');
    });

    test('the program dies, and goes on with the same container', async (t) => {
        const world = await newWorld(t);
        const first = await world.start();
        const [client] = await begin({ world, container: first });
        await playUntil([client], 12);
        const uploaded = await isUploaded(world);
        // From now on nothing can be uploaded.  What the engine saves when the
        // program dies is only on the disk, which a copy shows as it was.
        world.s3.before = async ({ method }) => (method === 'PUT' ? 503 : undefined);
        client.type('5s');
        await client.until(() => turn(client) >= 16, 'more turns');
        const { id } = (await Promise.all((await fs.readdir(first.gamesDir))
            .filter((name) => !name.startsWith('.')).map(async (name) =>
                JSON.parse(await fs.readFile(path.join(first.gamesDir, name, 'game.json'), 'utf8')))))[0];
        const copy = path.join(topDir, `${first.id}-copy`);
        const at = turn(client);
        const dir = path.join(first.gamesDir, id);
        const { mtimeMs } = await fs.stat(path.join(dir, 'save', 'game'));
        client.type('Sy');
        await eventually(async () => (await fs.stat(path.join(dir, 'save', 'game'))).mtimeMs > mtimeMs, 'a save');
        await fs.cp(first.gamesDir, copy, {
            recursive: true, verbatimSymlinks: true, preserveTimestamps: true,
        });
        const file = path.join(copy, id, 'game.json');
        const journal = JSON.parse(await fs.readFile(file, 'utf8'));
        await fs.writeFile(file, JSON.stringify({ ...journal, state: 'running', saved: uploaded, pid: undefined }));
        world.s3.before = async () => {};

        const again = await world.start({ id: first.id, gamesDir: copy });
        const [back] = await rejoin(again);
        assert.ok(turn(back) >= at, `${turn(back)} ${at}: nothing is lost`);
        const recovered = await isUploaded(world, (saved) => saved.object !== uploaded.object);
        assert.ok(recovered.turn >= at);
        await back.close();
        await again.stop();
        await first.stop();
    });

    test('uploads that fail are repeated, and the players are told', async (t) => {
        const world = await newWorld(t);
        const container = await world.start({ storeTimes: { firstPauseMs: 20, troubleMs: 150 } });
        const [client] = await begin({ world, container });
        let isDown = true;
        world.s3.before = async ({ method }) => (isDown && method === 'PUT' ? 500 : undefined);
        await playUntil([client], 12);
        assert.equal((await client.message('trouble')).isTrouble, true);
        assert.equal((await world.record('game')).saved, null);
        assert.equal((await world.record('game')).state, 'running');
        isDown = false;
        assert.equal((await client.message('trouble')).isTrouble, false);
        await isUploaded(world);
        // it stops only when the last one is there
        isDown = true;
        client.type('5s');
        await client.until(() => turn(client) >= 16, 'more turns');
        setTimeout(() => { isDown = false; }, 500);
        await container.stop();
        const { state, saved } = await world.record('game');
        assert.equal(state, 'saved');
        assert.deepEqual(world.saves(), [saved.object]);
        assert.ok(container.log.every((line) => /can't be uploaded/.test(line)), container.log.join('\n'));
    });

    test('a slow upload doesn\'t hold up the game, or later ones', async (t) => {
        const world = await newWorld(t);
        const container = await world.start();
        const [client] = await begin({ world, container });
        let puts = 0;
        world.s3.before = async ({ method }) => {
            if (method === 'PUT' && ++puts === 1)
                await sleep(1500);
        };
        await playUntil([client], 12);
        const from = Date.now();
        await playUntil([client], 30);
        assert.ok(Date.now() - from < 1400);
        await savedNow([client]);
        await eventually(async () => !(await world.record('game')).owner, 'no owner');
        const { state, saved } = await world.record('game');
        assert.equal(state, 'saved');
        assert.deepEqual(world.saves(), [saved.object]);
        await container.stop();
        const [back] = await rejoin(await world.start());
        assert.ok(turn(back) >= 30);
        await back.close();
    });

    test('a saved game keeps its engine', async (t) => {
        const world = await newWorld(t);
        const first = await world.start();
        const clients = await begin({ world, container: first });
        await playUntil(clients, 3);
        await first.stop();
        const { engine } = await world.record('game');
        // the same program with something at its end is another build
        const newer = path.join(topDir, `newer${count}`);
        await fs.cp(engineDir, newer, { recursive: true, filter: (file) => !/save$|\.\d+$/.test(file) });
        await fs.appendFile(path.join(newer, 'nethack'), 'x');
        const second = await world.start({ engineDir: newer });
        const [back] = await rejoin(second);
        await playUntil([back], 6);
        await second.stop();
        assert.equal((await world.record('game')).engine, engine);
        assert.equal(new Set([...world.s3.objects.keys()].filter((key) => key.startsWith('engines/'))
            .map((key) => key.split('/')[1])).size, 2);
        // one that has been damaged isn't run
        world.s3.objects.set(`engines/${engine}/nethack`, Buffer.from('something else'));
        const third = await world.start({ engineDir: newer });
        const client = await Client.open(third.url);
        client.send({ type: 'join', game: 'game', hero: 'Alice', client: 'terminal' });
        assert.match((await client.message('error')).text, /Something went wrong/);
        assert.match(third.log.join('\n'), /is damaged/);
        await client.close();
        await third.stop();
        assert.equal((await world.record('game')).state, 'saved');
    });
});

describe('the container', LIMITS, () => {
    test('stops when nobody plays, in the right order', async (t) => {
        const world = await newWorld(t);
        const container = await world.start({ lingerMs: 300 });
        const [client] = await begin({ world, container });
        await sleep(500);
        assert.deepEqual(world.events, [`${container.id} published`]);
        const find = () => world.registry.findServer({ slot: 1, start: async () => world.events.push('start') });
        assert.equal(await find(), 'ready');
        await savedNow([client]);
        await eventually(() => world.events.includes(`${container.id} idle`), 'the end');
        running.delete(container);
        assert.deepEqual(world.events.slice(1), [`${container.id} desired 0`, `${container.id} idle`]);
        assert.equal(await find(), 'starting');
        assert.equal(world.events.at(-1), 'start');
        assert.deepEqual(container.log, []);
    });

    test('stops too if nobody ever comes', async (t) => {
        const world = await newWorld(t);
        const container = await world.start({ lingerMs: 200 });
        await eventually(() => world.events.includes(`${container.id} idle`), 'the end');
        running.delete(container);
    });

    test('a player who comes while it stops is sent back to the Lambda', async (t) => {
        const world = await newWorld(t);
        await world.create('late');
        let hasAsked;
        const asked = new Promise((resolve) => { hasAsked = resolve; });
        let goOn;
        const container = await world.start({
            lingerMs: 100,
            cloud: {
                async publish() {},
                async setDesiredCount() {
                    hasAsked();
                    await new Promise((resolve) => { goOn = resolve; });
                },
            },
        });
        await asked;
        await assert.rejects(Client.open(container.url), /503/);
        let starts = 0;
        const find = () => world.registry.findServer({ slot: 1, start: async () => { starts++; } });
        assert.equal(await find(), 'starting');
        assert.equal(starts, 0, 'not while the service may still be set to 0');
        goOn();
        await eventually(() => world.events.includes(`${container.id} idle`), 'the end');
        running.delete(container);
        await find();
        assert.equal(starts, 1);
    });

    test('a second one waits until the first has stopped', async (t) => {
        const world = await newWorld(t);
        const first = await world.start();
        const [client] = await begin({ world, container: first });
        const second = world.start();
        await sleep(300);
        assert.equal(world.events.length, 1);
        await playUntil([client], 5);
        await first.stop();
        const [back] = await rejoin(await second);
        assert.ok(turn(back) >= 5);
        await back.close();
    });

    test('it is full', async (t) => {
        const world = await newWorld(t);
        const container = await world.start({ maxGames: 2 });
        const clients = [];
        for (const game of ['a', 'b', 'c'])
            await world.create(game);
        for (const game of ['a', 'b'])
            clients.push(await join(container, { game }));
        const client = await Client.open(container.url);
        client.send({ type: 'join', game: 'c', client: 'terminal' });
        assert.match((await client.message('error')).text, /is full/);
        await clients[0].close();
        await eventually(async () => {
            client.send({ type: 'join', game: 'c', client: 'terminal' });
            const { type } = await client.until(() => client.messages.shift(), 'an answer');
            return type === 'hello';
        }, 'a place');
        await container.stop();
    });

    test('an engine that needs too much memory ends alone', async (t) => {
        const world = await newWorld(t);
        const roomy = await world.start({ maxMemoryMb: 256 });
        const clients = await begin({ world, container: roomy });
        await playUntil(clients, 5);
        await roomy.stop();
        assert.deepEqual(roomy.log, []);
        await world.create('big');
        const tight = await world.start({ maxMemoryMb: 7 });
        const client = await join(tight, { game: 'big' });
        client.send({ type: 'hero', options: OPTIONS, ...HEROES[0] });
        assert.equal((await client.message('ended')).state, 'crashed');
        assert.match(tight.log.join('\n'), /the engine ended with/);
        assert.equal((await fetch(`${tight.url}/health`)).status, 200);
        await tight.stop();
    });
});
