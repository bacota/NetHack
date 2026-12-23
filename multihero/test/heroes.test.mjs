// Games with several heroes: played by the built-in fuzzer with all sanity
// checks on, and by scripted clients on a server.
//
// NH_TESTTURNS turns are played for each of NH_TESTSEEDS seeds.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../server/host.mjs';
import { buildEngine } from './lib/build.mjs';
import { Client } from './lib/client.mjs';
import { makePlayground } from './lib/trace.mjs';

const TURNS = Number(process.env.NH_TESTTURNS ?? 5000);
const SEEDS = Number(process.env.NH_TESTSEEDS ?? 4);
const ROLES = ['Valkyrie', 'Wizard', 'Samurai', 'Priest', 'Tourist', 'Knight'];
const OPTIONS = '!legacy,!tutorial,!tips,!autopickup,pettype:none,time';
const PASSWORD = 'xyzzy';

let build;
before(async () => { build = await buildEngine({ name: 'current' }); });

// run the fuzzer; the engine panics at the first impossible()
// travel: they often change levels; 'planes': also to the Planes
async function fuzz({ heroes, seed, turns, areMortal = false, travel }) {
    const dir = await makePlayground(build);
    try {
        const file = path.join(dir, 'start');
        await fs.writeFile(file, ['control 3', 'debug', ...ROLES.slice(0, heroes).flatMap((role, i) => [
            `hero ${4 + i}`, `name ${role}`, `role ${role}`, 'option !legacy', 'option !tutorial',
        ])].map((line) => `${line}\n`).join(''));
        let deaths = 0;
        const child = spawn(path.join(dir, 'nethack'), [`--server=${file}`, '-D', '--debug:fuzzer'], {
            cwd: dir,
            env: {
                PATH: process.env.PATH, HOME: dir, TERM: 'xterm', TZ: 'UTC', NETHACKDIR: dir,
                NH_TESTSEED: String(seed), NH_TESTTURNS: String(turns),
                NH_TESTTRACE: path.join(dir, 'trace'),
                ...(areMortal ? { NH_TESTDEATHS: '1' } : {}),
                ...(travel ? { NH_TESTLEVELS: travel } : {}),
            },
            stdio: ['ignore', 'ignore', 'pipe', ...Array(heroes + 1).fill('pipe')],
        });
        let log = '';
        child.stderr.on('data', (data) => { log += data; });
        for (const stream of child.stdio.slice(3))
            stream.on('error', () => {});
        for (let i = 0; i < heroes; i++)
            child.stdio[4 + i].resume();
        // --More-- before the first turn; later the fuzzer answers everything
        child.stdio[3].on('data', (data) => {
            for (const line of String(data).split('\n').filter(Boolean)) {
                const message = JSON.parse(line);
                if (message.type === 'waiting')
                    child.stdio[4 + message.hero].write('\x1b');
                else if (message.type === 'left')
                    deaths++;
            }
        });
        const timer = setTimeout(() => child.kill('SIGKILL'), 240_000);
        const code = await new Promise((resolve) => {
            child.on('close', (exit, signal) => resolve(exit ?? signal));
        });
        clearTimeout(timer);
        const trace = (await fs.readFile(path.join(dir, 'trace'), 'utf8').catch(() => '')).split('\n');
        const panics = await fs.readFile(path.join(dir, 'paniclog'), 'utf8').catch(() => '');
        // the original has this fault too: a counted move into a locked door
        // takes the kick that was just agreed to for an answer
        const problems = (panics + log).replace(/^.* yn debug Kick it\?.*\n.*yn_function\(\) returned.*\n?/gm, '');
        const result = { code, turns: trace.length - 1, problems: problems.trim() };
        return areMortal ? { ...result, deaths } : result;
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
}

describe('fuzzing', { concurrency: Math.max(2, os.availableParallelism() - 2) }, () => {
    for (const heroes of [2, 3, 6])
        for (let seed = 1; seed <= SEEDS; seed++)
            test(`${heroes} heroes, seed ${seed}, ${TURNS} turns`, async () => {
                const result = await fuzz({ heroes, seed, turns: TURNS });
                assert.deepEqual(result, { code: 0, turns: TURNS, problems: '' });
            });

    for (let seed = 101; seed <= 100 + SEEDS; seed++)
        test(`6 heroes who can die, seed ${seed}, ${TURNS} turns`, async () => {
            const { deaths, ...result } = await fuzz({ heroes: 6, seed, turns: TURNS, areMortal: true });
            assert.deepEqual(result, { code: 0, turns: TURNS, problems: '' });
            assert.ok(deaths > 0, 'nobody has died');
        });

    for (const travel of ['dungeon', 'planes'])
        for (const heroes of [2, 3, 6])
            for (let seed = 201; seed <= 200 + SEEDS; seed++)
                test(`${heroes} heroes who travel (${travel}), seed ${seed}, ${TURNS} turns`, async () => {
                    const areMortal = seed % 2 === 0;
                    const { code, turns, problems } = await fuzz({
                        heroes, seed, turns: TURNS, areMortal, travel,
                    });
                    assert.deepEqual({ code, turns, problems }, { code: 0, turns: TURNS, problems: '' });
                });

    test('six heroes find a place at the start of many games', async () => {
        const seeds = Array.from({ length: 100 }, (_, i) => 1000 + i);
        const work = async () => {
            while (seeds.length) {
                const seed = seeds.pop();
                const result = await fuzz({ heroes: 6, seed, turns: 3 });
                assert.deepEqual(result, { code: 0, turns: 3, problems: '' }, `seed ${seed}`);
            }
        };
        await Promise.all([work(), work(), work(), work()]);
    });
});

describe('scenes', { concurrency: true }, () => {
    let server;
    let gamesDir;
    const log = [];

    before(async () => {
        gamesDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nhheroes-'));
        server = await startServer({
            port: 0, engineDir: path.join(build, 'playground'), gamesDir, password: PASSWORD,
            engineEnv: { NH_TESTSEED: '3' }, graceMs: 200, log: (line) => log.push(line),
        });
    });
    after(async () => {
        await Client.closeAll();
        await server.close();
        await fs.rm(gamesDir, { recursive: true, force: true });
    });

    const connect = async (token) => {
        const client = await Client.open(server.url);
        client.send({ type: 'join', token, client: 'terminal' });
        client.place = (await client.message('hello')).place;
        return client;
    };
    const createPlaces = async (places) => {
        const client = await Client.open(server.url);
        client.send({ type: 'create', password: PASSWORD, places });
        const { tokens } = await client.message('created');
        await client.close();
        return tokens;
    };
    // keep answering --More-- until every hero has the map
    const begin = async (clients) => {
        for (;;) {
            await Promise.all(clients.map((c) => c.until(() => /T:\d+|--More/.test(c.text()), 'the map')));
            await Promise.all(clients.map((c) => c.quiet()));
            const asked = clients.filter((c) => /--More/.test(c.text()));
            if (!asked.length)
                return;
            asked.forEach((c) => c.type('\n'));
        }
    };
    const playTwo = async (options = [OPTIONS, OPTIONS]) => {
        const tokens = await createPlaces(2);
        const clients = await Promise.all(tokens.map(connect));
        clients[0].send({ type: 'hero', name: 'Alice', role: 'Valkyrie', race: 'human', options: options[0] });
        clients[1].send({ type: 'hero', name: 'Bob', role: 'Archeologist', race: 'human', options: options[1] });
        await begin(clients);
        return { tokens, clients };
    };
    const map = (client) => client.text().split('\n').slice(1, 22);
    const count = (client) => map(client).join('').split('@').length - 1;
    const turn = (client) => Number(/T:(\d+)/.exec(client.text())[1]);
    const turnOf = (client) => client.messages.findLast((m) => m.type === 'waiting')?.place;
    const closeAll = (clients) => Promise.all(clients.map((c) => c.close()));

    test('heroes take turns and see each other', async () => {
        const { clients } = await playTwo();
        const [alice, bob] = clients;
        assert.match(alice.text(), /Alice the Stripling/);
        assert.match(bob.text(), /Bob the Digger/);
        assert.deepEqual([count(alice), count(bob)], [2, 2]);
        await alice.until(() => turnOf(alice) === 0, 'the first is first');
        const before = turn(alice);
        alice.type('s');
        await bob.until(() => turnOf(bob) === 1, 'then the second');
        await alice.quiet();
        assert.equal(turn(alice), before, 'the turn isn\'t over yet');
        for (let i = 0; i < 5; i++)
            clients.forEach((c) => c.type('s'));
        await Promise.all(clients.map((c) => c.until(() => turn(c) >= before + 4, 'turns pass')));
        await closeAll(clients);
    });

    test('a hero sees another one move, and not what they are told', async () => {
        const { clients } = await playTwo();
        const [alice, bob] = clients;
        const seen = map(bob).join('\n');
        const heard = bob.received.length;
        const top = bob.text().split('\n')[0];
        alice.type(':');
        await alice.screen(/You see|There is|staircase/);
        alice.type('i');
        await alice.screen(/Weapons/);
        await bob.quiet();
        assert.equal(map(bob).join('\n'), seen, 'nothing happened that Bob can see');
        assert.equal(bob.text().split('\n')[0], top);
        assert.doesNotMatch(bob.received.slice(heard).join(''), /You see|There is|Weapons|Alice/);
        alice.type('\x1b');
        // into some direction that is free
        for (const key of 'hjklyubn') {
            alice.type(key);
            await alice.quiet();
            if (turnOf(alice) === 1)
                break;
        }
        await bob.until(() => map(bob).join('\n') !== seen, 'Bob sees it');
        assert.equal(count(bob), 2);
        await closeAll(clients);
    });

    test('each hero has their own symbols and options', async () => {
        const { clients } = await playTwo([`${OPTIONS},symset:DECgraphics`, OPTIONS]);
        const [alice, bob] = clients;
        assert.match(alice.text(), /[│┌┐└┘]/);
        assert.doesNotMatch(bob.text(), /[│┌┐└┘]/);
        assert.match(bob.text(), /-----/);
        await closeAll(clients);
    });

    test('the creator can start without the others', async () => {
        const tokens = await createPlaces(4);
        const clients = await Promise.all(tokens.slice(0, 3).map(connect));
        const [first, second, third] = clients;
        assert.match(await second.refused({ type: 'start' }), /who created/);
        assert.match(await first.refused({ type: 'start' }), /own hero first/);
        first.send({ type: 'hero', name: 'Alice', role: 'Valkyrie', options: OPTIONS });
        assert.match(await second.refused({ type: 'hero', name: 'ALICE' }), /that name already/);
        third.send({ type: 'hero', name: 'Carol', role: 'Healer', options: OPTIONS });
        await first.until(() => first.messages.findLast((m) => m.type === 'lobby')
            ?.places.filter((p) => p.hero).length === 2, 'both heroes');
        first.send({ type: 'start' });
        assert.equal((await second.closed).reason, 'started without you');
        await begin([first, third]);
        assert.equal((await third.message('place')).place, 1);
        assert.match(third.text(), /Carol the/);
        for (const token of [tokens[1], tokens[3]]) {
            const late = await Client.open(server.url);
            assert.match(await late.refused({ type: 'join', token, client: 'terminal' }), /no game/);
            await late.close();
        }
        await closeAll([first, third]);
    });

    test('the others play on without somebody who has gone', async () => {
        const { tokens, clients } = await playTwo();
        const [alice, bob] = clients;
        await bob.close();
        const before = turn(alice);
        for (let i = 0; i < 10; i++)
            alice.type('s');
        await alice.until(() => turn(alice) >= before + 5, 'Bob is played automatically');
        const back = await connect(tokens[1]);
        await back.screen(/Bob the Digger/);
        alice.type('s');
        await back.until(() => turnOf(back) === 1, 'Bob is asked again');
        await closeAll([alice, back]);
    });

    test('a player whose hero is gone gets the log, and the others play on', async () => {
        const { tokens, clients } = await playTwo();
        const [alice, bob] = clients;
        alice.type('s');
        await bob.until(() => turnOf(bob) === 1, 'Bob\'s turn');
        bob.type('#quit\n');
        await bob.screen(/Really quit/);
        bob.type('y');
        const ended = await bob.message('ended');
        assert.deepEqual([ended.state, ended.how], ['left', 'quit']);
        assert.match(ended.log, /Bob the Archeologist's attributes/);
        assert.doesNotMatch(ended.log, /Alice the Valkyrie's attributes/);
        const before = turn(alice);
        for (let i = 0; i < 5; i++)
            alice.type('s');
        await alice.until(() => turn(alice) >= before + 3, 'Alice plays on');
        await bob.close();
        const back = await Client.open(server.url);
        back.send({ type: 'join', token: tokens[1], client: 'terminal' });
        assert.equal((await back.message('ended')).how, 'quit');
        // and the last one ends the game
        alice.type('#quit\n');
        await alice.screen(/Really quit/);
        alice.type('y');
        await alice.until(() => {
            if (alice.messages.some((m) => m.type === 'ended'))
                return true;
            alice.type('q');
            return false;
        }, 'the end');
        const last = await alice.message('ended');
        assert.equal(last.state, 'ended');
        assert.match(last.log, /Alice the Valkyrie's attributes/);
        await closeAll([alice, back]);
    });

    test('nothing went wrong on the server', () => assert.deepEqual(log, []));
});
