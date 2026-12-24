// The server with several players in a game: stopping and going on with a
// saved game, players who are slow or away, and crashes.

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { startServer } from '../server/host.mjs';
import { buildEngine } from './lib/build.mjs';
import { Client, createGame, request } from './lib/client.mjs';

const OPTIONS = '!legacy,!tutorial,!tips,!autopickup,pettype:none,time,!safe_wait';
const HEROES = [
    { name: 'Alice', role: 'Valkyrie', race: 'human', gender: 'female', align: 'neutral' },
    { name: 'Bob', role: 'Archeologist', race: 'human', gender: 'male', align: 'neutral' },
    { name: 'Carol', role: 'Samurai', race: 'human', gender: 'female', align: 'lawful' },
];
// so that a test that waits for something forever says so
const LIMITS = { concurrency: true, timeout: 40_000 };
const DAY_MS = 24 * 3600 * 1000;

let engineDir;
let topDir;
let count = 0;
const servers = new Set();

before(async () => {
    engineDir = path.join(await buildEngine({ name: 'current' }), 'playground');
    topDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nhseveral-'));
});
after(async () => {
    await Client.closeAll();
    await Promise.all([...servers].map((s) => s.close()));
    await fs.rm(topDir, { recursive: true, force: true });
});

// a server; its log is part of it, and must be as the test expects
async function serve(more = {}) {
    const gamesDir = more.gamesDir ?? path.join(topDir, `games${count++}`);
    const log = [];
    const server = await startServer({
        port: 0, engineDir, canDebug: true, minActionSeconds: 1,
        engineEnv: { NH_TESTSEED: '3' }, log: (line) => log.push(line), ...more, gamesDir,
    });
    servers.add(server);
    return Object.assign(server, { gamesDir, log });
}

async function stop(server) {
    servers.delete(server);
    await server.close();
}

// Returns the id of the game, which is the name of its directory, and for
// each place who plays there: { game, hero }.
async function create({ server, places, ...settings }) {
    const name = await createGame({ url: server.url, players: places, settings });
    for (const id of await fs.readdir(server.gamesDir))
        if (!id.startsWith('.') && (await meta({ server, game: id })).name === name)
            return { game: id, name, seats: HEROES.slice(0, places).map((hero) => ({ game: name, hero: hero.name })) };
    throw new Error('the game isn\'t there');
}

async function join({ server, seat, isNew = false }) {
    const client = await Client.open(server.url);
    client.send({ type: 'join', ...seat, ...(isNew ? { hero: undefined } : {}), client: 'terminal' });
    await client.message('hello');
    return client;
}

const meta = async ({ server, game }) =>
    JSON.parse(await fs.readFile(path.join(server.gamesDir, game, 'game.json'), 'utf8'));

async function changeMeta({ server, game, change }) {
    const data = await meta({ server, game });
    change(data);
    await fs.writeFile(path.join(server.gamesDir, game, 'game.json'), JSON.stringify(data));
}

const turn = (client) => Number(/T:(\d+)/.exec(client.text())?.[1] ?? 0);
const lobby = (client) => client.latest.lobby;
const whose = (client) => client.latest.waiting?.place;
const lobbyIs = (client, isWanted, what) => client.until(() => {
    const last = lobby(client);
    return last && isWanted(last) && last;
}, what);

// All clients are at a command prompt or wait for somebody else's.  clients:
// for each place, or null.
async function settle(clients) {
    const present = clients.filter(Boolean);
    for (let i = 0; i < 100; i++) {
        await Promise.all(present.map((client) => client.quiet()));
        const place = whose(present[0]);
        const client = clients[place];
        if (client && /--More--|\(end\)/.test(client.text()))
            client.type('\n');
        else if (client && present.every((c) => turn(c)))
            return place;
    }
    throw new Error(`the game doesn't settle\n${present.map((c) => c.text()).join('\n')}`);
}

async function begin({ server, places = 2, ...more }) {
    const { game, seats } = await create({ server, places, ...more });
    const clients = [];
    for (const [i, seat] of seats.entries()) {
        clients.push(await join({ server, seat, isNew: true }));
        clients[i].send({ type: 'hero', options: OPTIONS, ...HEROES[i] });
    }
    await settle(clients);
    return { game, seats, clients };
}

// the heroes search until some turn
async function playUntil({ clients, until }) {
    const present = clients.filter(Boolean);
    while (present.every((client) => turn(client) < until)) {
        const place = await settle(clients);
        clients[place].type('s');
    }
    return settle(clients);
}

// one hero gives a command when it's their turn
async function command({ clients, place, keys }) {
    for (;;) {
        const now = await settle(clients);
        clients[now].type(now === place ? keys : 's');
        if (now === place)
            return;
    }
}

async function saveTogether({ clients }) {
    await command({ clients, place: 0, keys: 'S' });
    for (const client of clients.slice(1)) {
        await lobbyIs(client, (m) => m.proposal?.by === 0, 'a proposal');
        client.send({ type: 'vote', on: 'save', yes: true });
    }
    for (const client of clients)
        assert.equal((await client.message('ended')).state, 'saved');
    assert.equal((await clients[0].closed).reason, 'saved');
}

const joinAll = ({ server, seats }) =>
    Promise.all(seats.map((seat) => join({ server, seat })));

async function closeAll(clients) {
    await Promise.all(clients.filter(Boolean).map((client) => client.close()));
}

describe('stopping and going on', LIMITS, () => {
    test('all agree to stop, and the game goes on when all are back', async () => {
        const server = await serve();
        const { game, seats, clients } = await begin({ server });
        await playUntil({ clients, until: 8 });
        await command({ clients, place: 0, keys: 'S' });
        assert.deepEqual((await lobbyIs(clients[1], (m) => m.proposal, 'a proposal')).proposal,
                         { by: 0, yes: [0] });
        const before = turn(clients[1]);
        clients[1].send({ type: 'vote', on: 'save', yes: true });
        assert.equal((await clients[1].message('ended')).state, 'saved');
        const data = await meta({ server, game });
        assert.equal(data.state, 'saved');
        assert.deepEqual(data.saved.fates, [null, null]);

        const alice = await join({ server, seat: seats[0] });
        const waiting = await lobbyIs(alice, (m) => m.state === 'gathering', 'gathering');
        assert.deepEqual(waiting.places.map((p) => p.isConnected), [true, false]);
        assert.equal(waiting.start.isAllowed, false, 'one of two is not more than half');
        assert.match(await alice.refused({ type: 'hero', ...HEROES[2] }), /already started/);
        assert.match(await alice.refused({ type: 'vote', on: 'save', yes: true }), /nothing to vote/);
        const bob = await join({ server, seat: seats[1] });
        await settle([alice, bob]);
        assert.ok(Math.abs(turn(alice) - before) <= 1, `${turn(alice)} ${before}`);
        assert.match(alice.text(), /Alice/);
        assert.match(bob.text(), /Bob/);
        await closeAll([alice, bob]);
        assert.deepEqual(server.log, []);
    });

    test('a game that is stopped before the first turn starts again when all are back', async () => {
        const first = await serve();
        const { game, seats } = await create({ server: first, places: 2 });
        const choose = async (seat, i) => {
            const client = await join({ server: first, seat, isNew: true });
            client.send({ type: 'hero', options: '!tutorial,pettype:none,time', ...HEROES[i] });
            return client;
        };
        const clients = [await choose(seats[0], 0), await choose(seats[1], 1)];
        await clients[0].screen(/Book of Odin/);
        await stop(first);
        assert.equal((await meta({ server: first, game })).state, 'gathering');
        const second = await serve({ gamesDir: first.gamesDir });
        const again = [await join({ server: second, seat: seats[1] })];
        await lobbyIs(again[0], (m) => m.state === 'gathering' && m.places[0].hero.name === 'Alice', 'the lobby');
        again.unshift(await join({ server: second, seat: seats[0] }));
        await again[0].screen(/Book of Odin/);
        await settle(again);
        assert.match(again[1].text(), /Bob/);
        await closeAll(again);
        await stop(second);
    });

    test('one who wants to play on is enough', async () => {
        const server = await serve();
        const { clients } = await begin({ server });
        await command({ clients, place: 1, keys: 'S' });
        await lobbyIs(clients[0], (m) => m.proposal?.by === 1, 'a proposal');
        assert.match(await clients[0].refused({ type: 'vote', on: 'save' }), /can't vote/);
        clients[0].send({ type: 'vote', on: 'save', yes: false });
        await clients[1].until(() => lobby(clients[1])?.proposal === null, 'the answer');
        await playUntil({ clients, until: turn(clients[0]) + 3 });
        await closeAll(clients);
    });

    test('most of the players can go on, and the others join later', async () => {
        const server = await serve();
        const { seats, clients } = await begin({ server, places: 3 });
        await playUntil({ clients, until: 5 });
        await saveTogether({ clients });
        const [alice, bob] = await joinAll({ server, seats: seats.slice(0, 2) });
        await lobbyIs(alice, (m) => m.start?.isAllowed, 'a vote');
        alice.send({ type: 'vote', on: 'start', yes: true });
        assert.deepEqual((await lobbyIs(bob, (m) => m.start?.yes.length, 'the vote')).start.yes, [0]);
        assert.equal(lobby(bob).state, 'gathering', 'it must be unanimous');
        bob.send({ type: 'vote', on: 'start', yes: true });
        await lobbyIs(alice, (m) => m.state === 'running', 'the game');
        const both = [alice, bob, null];
        await settle(both);
        assert.equal(lobby(alice).places[2].isAside, true);
        await playUntil({ clients: both, until: turn(alice) + 10 });
        assert.equal((await fs.readdir(server.gamesDir)).length, 2);

        const carol = await join({ server, seat: seats[2] });
        const all = [alice, bob, carol];
        await alice.until(() => {
            // the hero returns at the start of a round
            const client = all[whose(alice)];
            if (client !== carol)
                client?.type('s');
            return lobby(alice).places[2].isAside === false;
        }, 'Carol is back');
        await settle(all);
        assert.ok(Math.abs(turn(carol) - turn(alice)) <= 1);
        await command({ clients: all, place: 2, keys: 's' });
        await closeAll(all);
        assert.deepEqual(server.log, []);
    });

    test('nobody can go on alone, except after a week or if that was agreed', async () => {
        const server = await serve();
        const [first, second] = [
            await begin({ server, restart: 'everyone' }), await begin({ server, restart: 'anyone' }),
        ];
        await saveTogether(first);
        await saveTogether(second);
        const alice = await join({ server, seat: first.seats[0] });
        assert.equal((await lobbyIs(alice, (m) => m.start, 'a lobby')).start.isAllowed, false);
        alice.send({ type: 'vote', on: 'start', yes: true });
        await alice.quiet();
        assert.equal(lobby(alice).state, 'gathering');
        await alice.close();
        // everybody has left: nothing has changed
        await stop(server);
        assert.equal((await meta({ server, ...first })).state, 'saved');
        await changeMeta({ server, ...first, change(data) {
            data.saved.at = new Date(Date.now() - 8 * DAY_MS).toISOString();
        } });

        const later = await serve({ gamesDir: server.gamesDir });
        for (const { seats } of [first, second]) {
            const bob = await join({ server: later, seat: seats[1] });
            await lobbyIs(bob, (m) => m.start?.isAllowed, 'a vote');
            bob.send({ type: 'vote', on: 'start', yes: true });
            await playUntil({ clients: [null, bob], until: 6 });
            await bob.close();
        }
        await stop(later);
        assert.deepEqual([...server.log, ...later.log], []);
    });

    test('the last one leaves while others are set aside', async () => {
        const server = await serve({ graceMs: 50 });
        const { game, seats, clients } = await begin({ server });
        await clients[1].close();
        const alone = [clients[0], null];
        await lobbyIs(clients[0], (m) => !m.places[1].isConnected, 'Bob has gone');
        await new Promise((resolve) => setTimeout(resolve, 100));
        // nothing is near, so 20 turns later the hero is off the map
        await playUntil({ clients: alone, until: 30 });
        await lobbyIs(clients[0], (m) => m.places[1].isAside, 'Bob is set aside');
        clients[0].type('#quit\n');
        await clients[0].screen(/Really quit/);
        clients[0].type('y');
        assert.equal((await clients[0].message('ended')).how, 'quit');
        await clients[0].closed;
        assert.equal((await meta({ server, game })).state, 'saved');
        const bob = await join({ server, seat: seats[1] });
        await settle([null, bob]);
        await playUntil({ clients: [null, bob], until: turn(bob) + 3 });
        await bob.close();
        assert.deepEqual(server.log, []);
    });

    test('the settings of a game', async () => {
        const server = await serve();
        const refused = async (settings) => (await request(server.url, {
            action: 'create', game: 'x', players: 1, settings,
        })).body.error;
        for (const restart of ['toString', '', 7, null])
            assert.match(await refused({ restart }), /no such rule/);
        for (const actionSeconds of [-1, 1.5, '5', 1e9])
            assert.match(await refused({ actionSeconds }), /time for an action/);
    });
});

describe('players who aren\'t there', LIMITS, () => {
    test('a hero without a player is played, set aside, and returns', async () => {
        const server = await serve({ graceMs: 50 });
        const { seats, clients } = await begin({ server });
        await clients[1].close();
        const alone = [clients[0], null];
        await lobbyIs(clients[0], (m) => !m.places[1].isConnected, 'Bob has gone');
        await new Promise((resolve) => setTimeout(resolve, 100));
        const from = turn(clients[0]);
        await playUntil({ clients: alone, until: from + 12 });
        assert.equal(lobby(clients[0]).places[1].isAside, false, 'too early');
        await playUntil({ clients: alone, until: from + 25 });
        await lobbyIs(clients[0], (m) => m.places[1].isAside, 'Bob is set aside');
        const bob = await join({ server, seat: seats[1] });
        assert.match(bob.text() + await bob.screen(/Bob/), /Bob/);
        clients[0].type('s');
        await lobbyIs(clients[0], (m) => !m.places[1].isAside, 'Bob is back');
        await playUntil({ clients: [clients[0], bob], until: from + 30 });
        await closeAll([clients[0], bob]);
    });

    test('a client that has vanished without a word is noticed', async () => {
        const server = await serve({ pingMs: 300, graceMs: 100 });
        const { seats, clients } = await begin({ server });
        await clients[1].close();
        // it receives, but answers no ping, like a computer without a network
        const silent = await Client.open(server.url, { autoPong: false });
        silent.send({ type: 'join', ...seats[1], client: 'terminal' });
        await lobbyIs(clients[0], (m) => m.places[1].isConnected, 'the other is back');
        assert.equal((await silent.closed).code, 1006);
        await lobbyIs(clients[0], (m) => !m.places[1].isConnected, 'the other has gone');
        // and the game goes on without them
        const before = turn(clients[0]);
        await playUntil({ clients: [clients[0], null], until: before + 3 });
        await clients[0].close();
        await stop(server);
        assert.deepEqual(server.log, []);
    });

    test('when nobody is left the game is saved', async () => {
        const server = await serve({ graceMs: 50 });
        const { game, clients } = await begin({ server });
        await closeAll(clients);
        for (let i = 0; i < 100 && (await meta({ server, game })).state !== 'saved'; i++)
            await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal((await meta({ server, game })).state, 'saved');
    });

    test('the time for an action is limited', async () => {
        const server = await serve();
        const { clients } = await begin({ server, actionSeconds: 1 });
        const from = turn(clients[0]);
        // Bob does nothing; after a second the game doesn't wait for him
        const keys = setInterval(() => {
            if (whose(clients[0]) === 0)
                clients[0].type('s');
        }, 20);
        await clients[0].until(() => turn(clients[0]) > from + 5, 'turns without Bob');
        clearInterval(keys);
        // until he does something
        clients[1].type('s');
        await clients[1].until(() => whose(clients[1]) === 1 || (clients[0].type('s'), false), 'Bob\'s turn');
        await closeAll(clients);
    });

    test('a game starts early, with a hero whose player has gone', async () => {
        const server = await serve();
        const { seats } = await create({ server, places: 3 });
        const alice = await join({ server, seat: seats[0], isNew: true });
        const bob = await join({ server, seat: seats[1], isNew: true });
        bob.send({ type: 'hero', options: OPTIONS, ...HEROES[1] });
        await lobbyIs(alice, (m) => m.places[1].hero, 'Bob has chosen');
        await bob.close();
        alice.send({ type: 'hero', options: OPTIONS, ...HEROES[0] });
        await lobbyIs(alice, (m) => m.places[0].hero && !m.places[1].isConnected, 'the heroes');
        alice.send({ type: 'start' });
        await lobbyIs(alice, (m) => m.state === 'running', 'the game');
        await settle([alice, null]);
        assert.equal(lobby(alice).places[1].isAside, true);
        const back = await join({ server, seat: seats[1] });
        const late = await Client.open(server.url);
        assert.match(await late.refused({ type: 'join', game: seats[2].game, client: 'terminal' }), /has started/);
        alice.type('s');
        await back.screen(/T:\d/);
        await settle([alice, back]);
        await closeAll([alice, back, late]);
        assert.deepEqual(server.log, []);
    });

    test('a player without a hero holds a place only while connected', async () => {
        const server = await serve();
        const { name, seats } = await create({ server, places: 2 });
        const alice = await join({ server, seat: seats[0], isNew: true });
        const guest = await join({ server, seat: seats[1], isNew: true });
        const late = await Client.open(server.url);
        const enter = { type: 'join', game: name, client: 'terminal' };
        assert.match(await late.refused(enter), /is full/);
        await guest.close();
        await lobbyIs(alice, (m) => !m.places[1].isConnected, 'the guest has gone');
        late.send(enter);
        assert.equal((await late.message('hello')).place, 1);
        late.send({ type: 'hero', options: OPTIONS, ...HEROES[1] });
        await lobbyIs(alice, (m) => m.places[1].hero, 'a hero');
        await late.close();             // but a hero keeps the place
        await lobbyIs(alice, (m) => !m.places[1].isConnected, 'the second has gone');
        await alice.close();
        const third = await join({ server, seat: seats[0], isNew: true });
        third.send({ type: 'hero', options: OPTIONS, ...HEROES[2] });
        await lobbyIs(third, (m) => m.places[0].hero, 'a hero');
        assert.match((await request(server.url, { action: 'join', game: name, players: 2 })).body.error, /is full/);
        await third.close();
        await stop(server);
        assert.deepEqual(server.log, []);
    });

    test('a name is free after a week, unless there is a saved game', async () => {
        const server = await serve();
        const weekAgo = new Date(Date.now() - 8 * DAY_MS).toISOString();
        const [unused, saved] = [await create({ server, places: 2 }), await begin({ server })];
        await saveTogether(saved);
        const again = (at, on = server) => request(on.url, { action: 'create', game: at.seats[0].game, players: 1 });
        assert.equal((await again(unused)).status, 409);
        await stop(server);
        for (const { game } of [unused, saved])
            await changeMeta({ server, game, change(data) { data.usedAt = weekAgo; data.created = weekAgo; } });
        const later = await serve({ gamesDir: server.gamesDir });
        assert.equal((await again(unused, later)).status, 200);
        assert.equal((await again(saved, later)).status, 409);
        await stop(later);
    });

    test('a game that was never started is removed after a week', async () => {
        const server = await serve();
        const [old, recent] = [await create({ server, places: 2 }), await create({ server, places: 2 })];
        await stop(server);
        await changeMeta({ server, ...old, change(data) {
            data.usedAt = new Date(Date.now() - 8 * DAY_MS).toISOString();
        } });
        const later = await serve({ gamesDir: server.gamesDir });
        assert.deepEqual((await fs.readdir(server.gamesDir)).sort(), ['.engines', recent.game].sort());
        await stop(later);
    });
});

describe('no moves', LIMITS, () => {
    const QUICK = { idleMs: 1500, idleWarningMs: 900 };
    const idle = (client) => client.latest.idle;
    const isDismissed = async (client) => {
        const ended = await client.message('ended');
        const { reason } = await client.closed;
        return `${ended.state} ${ended.reason} ${ended.idleMs} ${reason}`;
    };

    test('a warning, and then the game is saved and everybody sent away', async () => {
        const server = await serve(QUICK);
        const { game, seats, clients } = await begin({ server });
        // playing goes on for longer than that
        for (const from = Date.now(); Date.now() - from < 2000;)
            await command({ clients, place: 0, keys: 's' });
        for (const client of clients) {
            const { endsInMs, quietMs } = await client.message('idle');
            assert.ok(endsInMs > 700 && endsInMs <= 900, `${endsInMs}`);
            assert.equal(quietMs, 600);
        }
        assert.deepEqual(await Promise.all(clients.map(isDismissed)), Array(2).fill('saved idle 1500 idle'));
        assert.equal((await meta({ server, game })).state, 'saved');
        const back = await joinAll({ server, seats });
        await settle(back);
        await closeAll(back);
        assert.deepEqual(server.log, []);
    });

    test('a key, or saying so, puts it off, but not a ping', async () => {
        const server = await serve(QUICK);
        const { clients } = await begin({ server });
        await clients[0].message('idle');
        for (const act of [
            () => clients[whose(clients[0])].type('s'),
            // not only the one whose turn it is
            () => clients[1 - whose(clients[0])].send({ type: 'stay' }),
        ]) {
            const from = Date.now();
            act();
            for (const client of clients)
                await client.until(() => idle(client)?.endsInMs === null, 'all clear');
            await clients[0].message('idle');           // that
            await clients[0].message('idle');           // and the next warning
            assert.ok(Date.now() - from >= 590);
        }
        const pings = setInterval(() => clients[0].send({ type: 'ping' }), 50);
        assert.equal(await isDismissed(clients[0]), 'saved idle 1500 idle');
        clearInterval(pings);
        await stop(server);
    });

    test('somebody who comes back is told, but that is no move', async () => {
        const server = await serve(QUICK);
        const { seats, clients } = await begin({ server });
        await clients[0].message('idle');
        const again = await join({ server, seat: seats[0] });
        const { endsInMs } = await again.message('idle');
        assert.ok(endsInMs > 0 && endsInMs <= 900, `${endsInMs}`);
        assert.equal(await isDismissed(again), 'saved idle 1500 idle');
        await stop(server);
    });

    test('a waiting room is closed too', async () => {
        const server = await serve(QUICK);
        const { game, seats } = await create({ server, places: 2 });
        const alice = await join({ server, seat: seats[0], isNew: true });
        alice.send({ type: 'hero', options: OPTIONS, ...HEROES[0] });
        await alice.message('idle');
        // somebody who comes puts it off
        const bob = await join({ server, seat: seats[1], isNew: true });
        await alice.until(() => idle(alice).endsInMs === null, 'all clear');
        assert.deepEqual(await Promise.all([alice, bob].map(isDismissed)),
                         Array(2).fill('gathering idle 1500 idle'));
        assert.equal((await meta({ server, game })).state, 'gathering');
        const back = await join({ server, seat: seats[0] });
        await lobbyIs(back, (m) => m.places[0].hero.name === 'Alice', 'the hero');
        await back.close();
        await stop(server);
        assert.deepEqual(server.log, []);
    });

    test('the waiting room of a saved game, in which not all want to go on', async () => {
        const server = await serve(QUICK);
        const { game, seats, clients } = await begin({ server, places: 3, restart: 'anyone' });
        await saveTogether({ clients });
        const [alice, bob] = await joinAll({ server, seats: seats.slice(0, 2) });
        bob.send({ type: 'vote', on: 'start', yes: true });
        // Bob alone doesn't start it when Alice is sent away
        assert.deepEqual(await Promise.all([alice, bob].map(isDismissed)),
                         Array(2).fill('gathering idle 1500 idle'));
        await stop(server);
        assert.equal((await meta({ server, game })).state, 'saved');
    });

    test('before the first turn the heroes are kept', async () => {
        const server = await serve(QUICK);
        const { game, seats } = await create({ server, places: 1 });
        const alice = await join({ server, seat: seats[0], isNew: true });
        alice.send({ type: 'hero', options: '!tutorial', ...HEROES[0] });
        await alice.screen(/Book of Odin/);
        assert.equal(await isDismissed(alice), 'gathering idle 1500 idle');
        await stop(server);
        const { state, places } = await meta({ server, game });
        assert.deepEqual([state, places[0].hero.name], ['gathering', 'Alice']);
        assert.deepEqual(server.log, []);
    });
});

describe('crashes', LIMITS, () => {
    const isSavedOnce = async (at) => {
        for (let i = 0; i < 100 && !(await meta(at)).saved; i++)
            await new Promise((resolve) => setTimeout(resolve, 20));
        return (await meta(at)).saved.turn;
    };

    // the first save is in turn 10
    async function longGame({ server }) {
        const started = await begin({ server });
        await playUntil({ clients: started.clients, until: 15 });
        return { ...started, saved: await isSavedOnce({ server, ...started }) };
    }

    test('after a crash of the engine the game goes on from the last save', async () => {
        const server = await serve();
        const { game, clients, saved } = await longGame({ server });
        assert.ok(saved >= 10 && saved < turn(clients[0]), `saved in turn ${saved}`);
        const { pid } = await meta({ server, game });
        process.kill(pid, 'SIGKILL');
        assert.equal((await clients[1].message('restarted')).turn, saved);
        await settle(clients);
        assert.ok(turn(clients[0]) >= saved && turn(clients[0]) <= saved + 1);
        assert.match(server.log.join('\n'), /SIGKILL/);
        // but not again and again
        process.kill((await meta({ server, game })).pid, 'SIGKILL');
        const { state, isSaved } = await clients[0].message('ended');
        assert.deepEqual({ state, isSaved }, { state: 'crashed', isSaved: true });
    });

    test('after a crash of everything too', async () => {
        const server = await serve();
        const { game, seats, clients, saved } = await longGame({ server });
        // What a power cut leaves: a copy of the games in this moment.  Not
        // with fs.cp(), which rounds the times of files up.
        const gamesDir = path.join(topDir, 'after-power-cut');
        await promisify(execFile)('cp', ['-a', server.gamesDir, gamesDir]);
        await closeAll(clients);
        await stop(server);
        await changeMeta({ server: { gamesDir }, game, change(data) {
            delete data.pid;
            data.places[1].fate = 'died';       // after the last save
        } });
        const later = await serve({ gamesDir });
        const back = await joinAll({ server: later, seats });
        await settle(back);
        assert.ok(turn(back[0]) >= saved && turn(back[0]) <= saved + 1);
        assert.equal(lobby(back[1]).places[1].fate, null);
        await closeAll(back);
        await stop(later);
        assert.deepEqual([...server.log, ...later.log], []);
    });

    test('a saved game keeps its engine', async () => {
        const server = await serve();
        const { game, seats, clients } = await begin({ server });
        await saveTogether({ clients });
        await stop(server);
        // another build: the same program with something at its end
        const newer = path.join(topDir, 'newer-engine');
        await fs.cp(engineDir, newer, { recursive: true, filter: (file) => !/save$|\.\d+$/.test(file) });
        await fs.appendFile(path.join(newer, 'nethack'), 'x');
        const later = await serve({ gamesDir: server.gamesDir, engineDir: newer });
        const builds = path.join(server.gamesDir, '.engines');
        const used = async (id) => (await fs.readlink(path.join(server.gamesDir, id, 'nethack'))).split('/').at(-2);
        assert.equal((await fs.readdir(builds)).length, 2);
        const another = await begin({ server: later, places: 1 });
        assert.notEqual(await used(another.game), await used(game));
        await closeAll(another.clients);
        const back = await joinAll({ server: later, seats });
        await settle(back);
        for (const client of back) {
            await client.until(() => whose(client) === back.indexOf(client), 'their turn');
            client.type('#quit\n');
            await client.screen(/Really quit/);
            client.type('y');
            const keys = setInterval(() => client.type('q'), 50);
            await client.message('ended');
            clearInterval(keys);
        }
        await stop(later);
        await stop(await serve({ gamesDir: server.gamesDir, engineDir: newer }));
        assert.equal((await fs.readdir(builds)).length, 1, 'nobody needs the old engine');
        assert.deepEqual([...server.log, ...later.log], []);
    });
});
