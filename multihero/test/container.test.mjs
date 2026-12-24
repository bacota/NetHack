// The server's container as a whole: container/supervisor.sh and
// server/container.mjs as programs of their own, which use the interfaces of
// AWS as they do there, against stand-ins (lib/aws.mjs).
//
// NH_TESTCONTAINER is a program that does the same in a container: it gets
// the name of a file with the environment, and runs the server with that in
// the network of this computer.  For Docker:
//
//   exec docker run --rm --init --network host --env-file "$1" IMAGE

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Registry } from '../shared/registry.mjs';
import { play } from '../shared/requests.mjs';
import { freePort, isDynamoMissing, startDynamo, startS3, startServices } from './lib/aws.mjs';
import { buildEngine } from './lib/build.mjs';
import { Client } from './lib/client.mjs';
import { begin, eventually, playUntil, rejoin, sleep, turn } from './lib/play.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const runner = process.env.NH_TESTCONTAINER;
const DOMAIN = 'play.example.com';
const ORIGIN = `https://${DOMAIN}`;
const LIMITS = { skip: isDynamoMissing, concurrency: true, timeout: 60_000 };
const PUBLISHED = 'UPSERT origin.play.example.com 10 203.0.113.7';

let dynamo;
let engineDir;
let topDir;
const children = new Set();

before(async () => {
    topDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nhcontainer-'));
    if (!runner)
        engineDir = path.join(await buildEngine({ name: 'current' }), 'playground');
    dynamo = isDynamoMissing ? null : await startDynamo();
});
after(async () => {
    await Client.closeAll();
    for (const container of children)
        container.kill('SIGTERM');
    await Promise.all([...children].map((container) => container.ended));
    dynamo?.stop();
    await fs.rm(topDir, { recursive: true, force: true });
});

async function newWorld(t) {
    const [s3, services, table] = await Promise.all([startS3(), startServices(), dynamo.createTable()]);
    const registry = new Registry({ client: dynamo.client, table });
    const mine = [];
    t.after(async () => {
        services.before = async () => {};
        mine.forEach((container) => container.kill('SIGTERM'));
        await Promise.all(mine.map((container) => container.ended));
        s3.stop();
        services.stop();
    });
    const server = async () => (await dynamo.scan(table)).find(({ pk }) => pk === 'server#1');
    return {
        s3, services, registry, server,
        create: (game, players = 1) => play({ registry, body: { action: 'create', game, players } }),
        record: (key) => registry.find(key),
        // isReady: false to return at once
        async start({ isReady = true, ...more } = {}) {
            const port = await freePort();
            const gamesDir = path.join(topDir, `games${port}`);
            await fs.mkdir(gamesDir);
            const env = {
                AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test', AWS_REGION: 'us-east-1',
                AWS_ENDPOINT_URL: services.url, AWS_ENDPOINT_URL_S3: s3.settings.endpoint,
                AWS_ENDPOINT_URL_DYNAMODB: dynamo.settings.endpoint,
                ECS_CONTAINER_METADATA_URI_V4: `${services.url}/metadata`,
                TABLE_NAME: table, SAVES_BUCKET: 'saves', CLUSTER: 'cluster', SERVICE: 'service',
                ZONE_ID: 'Z1', ORIGIN_NAME: `origin.${DOMAIN}`, DOMAIN_NAME: DOMAIN, SLOT: '1',
                PORT: String(port), IDLE_MINUTES: '15', IDLE_WARNING_MINUTES: '5', LINGER_MINUTES: '5',
                MAX_RUNNING_GAMES: '40', MAX_ENGINE_MB: '256', NH_TESTSEED: '3',
                ...(runner ? {} : { GAMES_DIR: gamesDir, ENGINE_DIR: engineDir }), ...more,
            };
            const file = path.join(topDir, `env${port}`);
            await fs.writeFile(file, Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join(''));
            const child = runner ? spawn(runner, [file], { stdio: ['ignore', 'pipe', 'pipe'] })
                : spawn('container/supervisor.sh', ['node', 'server/container.mjs'], {
                    cwd: root, env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
                });
            const container = {
                port, gamesDir, url: `http://127.0.0.1:${port}`, origin: ORIGIN, log: '',
                kill: (signal) => child.kill(signal),
                ended: new Promise((resolve) => { child.on('close', (code) => resolve(code)); }),
                // the process of Node.js, which isn't a child of this one
                async node() {
                    for (const pid of await fs.readdir('/proc')) {
                        const read = (name) => fs.readFile(`/proc/${pid}/${name}`, 'latin1').catch(() => '');
                        if (/^\d+$/.test(pid) && (await read('cmdline')).startsWith('node\0server/container.mjs')
                            && (await read('environ')).split('\0').includes(`PORT=${port}`))
                            return Number(pid);
                    }
                    return null;
                },
            };
            for (const stream of [child.stdout, child.stderr])
                stream.on('data', (data) => { container.log += data; });
            children.add(container);
            mine.push(container);
            container.ended.then(() => children.delete(container));
            if (isReady)
                await eventually(async () => (await server())?.state === 'ready', 'a container that is ready');
            return container;
        },
    };
}

const lines = (container) => container.log.trim().split('\n');

describe('the container', LIMITS, () => {
    test('starts, is played in, and stops when it is told to', async (t) => {
        const world = await newWorld(t);
        const container = await world.start();
        assert.deepEqual(world.services.calls, [PUBLISHED]);
        assert.equal(world.services.pending, -1, 'it has waited for the name servers');
        const health = spawn(path.join(root, 'container/health.sh'), {
            env: { PORT: String(container.port), PATH: process.env.PATH }, stdio: 'ignore' });
        assert.equal(await new Promise((resolve) => { health.on('close', resolve); }), 0);
        assert.equal((await fetch(container.url)).status, 404, 'the page is elsewhere');
        await assert.rejects(Client.open(container.url, { origin: 'https://example.org' }), /403/, 'from another page');
        const [client] = await begin({ world, container });
        await playUntil([client], 12);
        container.kill('SIGTERM');
        assert.equal((await client.closed).reason, 'server stopped');
        assert.equal(await container.ended, 0);
        const { state, saved, owner } = await world.record('game');
        assert.deepEqual([state, owner, world.s3.objects.has(saved.object)], ['saved', undefined, true]);
        assert.equal((await world.server()).state, 'stopped');
        assert.deepEqual(world.services.calls, [PUBLISHED], 'the service may start another one');
        assert.deepEqual(lines(container), ['ready', 'stopping']);
    });

    test('Node.js is killed, and nothing is lost', async (t) => {
        const world = await newWorld(t);
        const container = await world.start();
        const [client] = await begin({ world, container });
        await playUntil([client], 12);
        const { id } = await world.server();
        const at = turn(client);
        const pid = await container.node();
        process.kill(pid, 'SIGKILL');
        await client.closed;
        await eventually(async () => {
            const node = await container.node();
            return node && node !== pid;
        }, 'another process');
        await eventually(async () => await fetch(container.url).then(() => true, () => false)
            && (await world.server()).state === 'ready', 'that it is ready');
        assert.equal((await world.server()).id, id);
        const [back] = await rejoin(container);
        assert.ok(turn(back) >= at, `${turn(back)} ${at}`);
        await back.close();
        container.kill('SIGTERM');
        assert.equal(await container.ended, 0);
        assert.deepEqual(lines(container).filter((line) => line !== 'Killed'),
                         ['ready', 'supervisor: the server has ended with 137', 'ready', 'stopping']);
    });

    test('ends its service when nobody plays', async (t) => {
        const world = await newWorld(t);
        const container = await world.start({ isReady: false, LINGER_MINUTES: '0.02' });
        assert.equal(await container.ended, 0);
        assert.deepEqual(world.services.calls, [PUBLISHED, 'cluster service 0']);
        assert.equal((await world.server()).state, 'stopped');
    });

    test('frozen until another one has its game, it can\'t save', async (t) => {
        const world = await newWorld(t);
        const container = await world.start();
        const [client] = await begin({ world, container });
        await playUntil([client], 12);
        const { saved } = await eventually(async () => {
            const record = await world.record('game');
            return record.saved && record;
        }, 'an upload');
        const pid = await container.node();
        process.kill(pid, 'SIGSTOP');
        // instead of waiting until the lease has run out
        const thief = { id: 'thief', slot: 1 };
        await world.registry.takeSlot({ ...thief, leaseMs: 1e6, now: Date.now() + 1e5 });
        await world.registry.claim({ key: 'game', owner: thief });
        client.type('20s');
        process.kill(pid, 'SIGCONT');
        // it finds out when it wants to renew the lease
        assert.equal(await container.ended, 3, 'and isn\'t started again');
        const record = await world.record('game');
        assert.deepEqual([record.owner, record.saved, (await world.server()).id], [thief, saved, 'thief']);
        assert.match(container.log, /slot is lost/);
        assert.deepEqual(world.services.calls, [PUBLISHED]);
    });

    test('stops with 40 games', async (t) => {
        const world = await newWorld(t);
        const container = await world.start();
        const names = Array.from({ length: 40 }, (_, i) => `g${i}`);
        const games = await Promise.all(names.map((game) => begin({ world, container, game })));
        await Promise.all(games.map((clients) => playUntil(clients, 3)));
        const from = Date.now();
        container.kill('SIGTERM');
        assert.equal(await container.ended, 0);
        const took = Date.now() - from;
        assert.ok(took < 20_000, `${took} ms`);
        for (const name of names) {
            const { state, saved, owner } = await world.record(name);
            assert.deepEqual([state, owner, world.s3.objects.has(saved?.object)], ['saved', undefined, true]);
        }
        t.diagnostic(`${took} ms`);
    });

    test('if it can\'t start, it ends its service', async (t) => {
        const world = await newWorld(t);
        world.services.before = async (call) => (call.startsWith('UPSERT') ? 403 : undefined);
        const container = await world.start({ isReady: false });
        assert.equal(await container.ended, 3);
        assert.deepEqual(world.services.calls, [PUBLISHED, 'cluster service 0']);
        assert.match(container.log, /not allowed/);
        assert.equal((await world.server()).state, 'stopped');
    });

    test('stops while it starts', async (t) => {
        const world = await newWorld(t);
        world.services.pending = 1000;
        const container = await world.start({ isReady: false });
        await eventually(() => world.services.calls.length, 'a change of the address');
        await sleep(200);
        container.kill('SIGTERM');
        assert.equal(await container.ended, 0);
        assert.equal((await world.server()).state, 'stopped');
        assert.deepEqual(lines(container), ['stopping']);
    });
});

describe('the supervisor', { concurrency: true, timeout: 30_000, skip: Boolean(runner) }, () => {
    const run = (script) => {
        const child = spawn(path.join(root, 'container/supervisor.sh'), ['sh', '-c', script]);
        let output = '';
        child.stdout.on('data', (data) => { output += data; });
        return { child, ended: new Promise((resolve) => {
            child.on('close', (code) => resolve({ code, output: output.trim().split('\n') }));
        }) };
    };

    test('gives up if the server dies again and again', async () => {
        const { code, output } = await run('echo $CONTAINER_ID; exit 9').ended;
        assert.equal(code, 1);
        assert.deepEqual([output.length, new Set(output).size], [5, 1]);
        const another = await run('echo $CONTAINER_ID').ended;
        assert.equal(another.code, 0);
        assert.notEqual(another.output[0], output[0]);
    });

    test('waits for a server that takes its time to stop', async () => {
        const { child, ended } = run('trap "sleep 1; echo saved; exit 0" TERM; echo up; while :; do sleep 0.1; done');
        await new Promise((resolve) => { child.stdout.once('data', resolve); });
        child.kill('SIGTERM');
        await sleep(300);
        child.kill('SIGTERM');
        assert.deepEqual(await ended, { code: 0, output: ['up', 'saved'] });
    });
});
