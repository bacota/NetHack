// The server with real engines: creating a game, playing it, coming back to
// it, and what happens when clients or programs misbehave.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import headless from '@xterm/headless';
import serialize from '@xterm/addon-serialize';
import { startServer } from '../server/host.mjs';
import { Screen } from '../server/clients/terminal.mjs';
import { buildEngine } from './lib/build.mjs';
import { Client, createGame as create, request } from './lib/client.mjs';

const OPTIONS = '!legacy,!tutorial,!tips,!autopickup,pettype:none,time';
const VALKYRIE = { role: 'Valkyrie', race: 'human', gender: 'female', align: 'neutral' };

let engineDir;
let gamesDir;
let server;
const servers = new Set();
const log = [];

// every game has the same dungeon, in which nothing dangerous is near
const ENGINE_ENV = { NH_TESTSEED: '3' };

async function start(more = {}) {
    const started = await startServer({
        port: 0, engineDir, gamesDir, canDebug: true,
        engineEnv: ENGINE_ENV, log: (line) => log.push(line), ...more,
    });
    servers.add(started);
    return started;
}

async function stop(running) {
    servers.delete(running);
    await running.close();
}

// a server in a process of its own
async function spawnServer(dir) {
    const child = spawn(process.execPath, [
        new URL('../server/host.mjs', import.meta.url).pathname,
        '--engine', engineDir, '--games', dir, '--port', '0',
    ], { stdio: ['ignore', 'pipe', 'inherit'] });
    const url = await new Promise((resolve) => {
        child.stdout.on('data', (data) => resolve(/http:\S+?(?=\/\s)/.exec(data)[0]));
    });
    return { child, url };
}

// the id of a game, which is the name of its directory
async function idOf(name, dir = gamesDir) {
    for (const id of await fs.readdir(dir))
        // another test may just be making one
        if (!id.startsWith('.') && (await recordOf(dir, id).catch(() => ({}))).name === name)
            return id;
    return null;
}

async function createGame({ on = server, dir = gamesDir, ...more } = {}) {
    const name = await create({ url: on.url, ...more });
    return { name, game: await idOf(name, dir) };
}

// who: { game, hero }, without a hero to join a new game
async function join(who, on = server) {
    const client = await Client.open(on.url);
    client.send({ type: 'join', ...who, client: 'terminal' });
    await client.message('hello');
    return client;
}

// a game at its first command
async function play({ on = server, name = 'Alice', options = OPTIONS, ...more } = {}) {
    const { game, name: gameName } = await createGame({ on, ...more });
    const client = await join({ game: gameName }, on);
    client.send({ type: 'hero', name, options, ...VALKYRIE });
    await skipMore(client);
    return { game, who: { game: gameName, hero: name }, client };
}

// past the --More-- prompts to the map
async function skipMore(client) {
    for (;;) {
        await client.until(() => /T:\d+|--More/.test(client.text()), 'the map');
        await client.quiet();
        // it can be split at the end of a line
        if (!/--More/.test(client.text()))
            return;
        client.type('\n');
    }
}

const turn = (client) => Number(/T:(\d+)/.exec(client.text())[1]);
const recordOf = async (dir, game) => JSON.parse(
    await fs.readFile(path.join(dir, game, 'game.json'), 'utf8'));
const enginePid = async (game) => (await recordOf(gamesDir, game)).pid;
const stateOf = async (dir, game) => (await recordOf(dir, game)).state;
const saves = (game) => fs.readdir(path.join(gamesDir, game, 'save'));

async function eventually(probe, what) {
    for (let i = 0; i < 200; i++) {
        if (await probe())
            return;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(`timeout: ${what}`);
}

before(async () => {
    engineDir = path.join(await buildEngine({ name: 'current' }), 'playground');
    gamesDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nhgames-'));
    server = await start();
});

// also what failed tests have left behind
after(async () => {
    await Client.closeAll();
    await Promise.all([...servers].map(stop));
    for (const suffix of ['', '-none', '-grace', '-stop', '-kill', '-story', '-tutorial', '-early'])
        await fs.rm(gamesDir + suffix, { recursive: true, force: true });
});

describe('playing', { concurrency: true }, () => {
    test('a game starts with the hero that was chosen', async () => {
        const { client } = await play();
        assert.match(client.text(), /Alice the Stripling .*Neutral/);
        const before = turn(client);
        client.type('20s');
        await client.until(() => turn(client) >= before + 5, 'turns pass');
        await client.close();
    });

    test('what is left to chance is filled in', async () => {
        const { name } = await createGame();
        const client = await join({ game: name });
        client.send({ type: 'hero', name: 'Bob', role: 'Samurai', options: OPTIONS });
        await skipMore(client);
        const { hero } = client.messages.findLast((m) => m.type === 'lobby').places[0];
        assert.deepEqual([hero.role, hero.race, hero.align], ['Samurai', 'human', 'lawful']);
        assert.match(client.text(), /Bob the Hatamoto .*Lawful/);
        await client.close();
    });

    test('arrow keys follow number_pad', async () => {
        const { client } = await play({ options: `${OPTIONS},number_pad:1`, name: 'Carol' });
        client.type('n5s');      // a count, which only works with number_pad
        client.type('\x1b[A');
        client.type('\x1b[A');
        await client.until(() => turn(client) >= 5, 'the count');
        assert.doesNotMatch(client.text(), /Unknown command/);
        await client.close();
    });

    test('coming back in the middle of a prompt shows the same screen', async () => {
        const { who, client } = await play({ name: 'Dave' });
        client.type('d');
        await client.screen(/What do you want to drop\?/);
        const [text, cursor] = [client.text(), client.cursor()];
        await client.close();
        const again = await join(who);
        await again.screen(/What do you want to drop\?/);
        assert.equal(again.text(), text);
        assert.deepEqual(again.cursor(), cursor);
        again.type('\x1b');
        await again.screen(/Never mind/);
        await again.close();
    });

    test('a second connection replaces the first', async () => {
        const { who, client } = await play({ name: 'Erin' });
        const second = await join(who);
        assert.equal((await client.closed).reason, 'replaced');
        await second.screen(/Erin/);
        const before = turn(second);
        second.type('5s');
        await second.until(() => turn(second) > before, 'a turn');
        await second.close();
    });

    test('S saves, and joining again goes on', async () => {
        const { game, who, client } = await play({ name: 'Frank' });
        client.type('10s');
        await client.until(() => turn(client) >= 11, 'all ten turns');
        const before = turn(client);
        client.type('Sy');
        assert.equal((await client.message('ended')).state, 'saved');
        assert.equal((await saves(game)).length, 1);
        await client.close();
        const again = await join(who);
        await skipMore(again);
        assert.equal(turn(again), before);
        assert.match(again.text(), /Frank/);
        await again.close();
    });

    test('quitting ends the game', async () => {
        const { who, client } = await play({ name: 'Grace' });
        client.type('#quit\n');
        await client.screen(/Really quit/);
        client.type('y');
        const keys = setInterval(() => client.type('q'), 50);
        assert.equal((await client.message('ended')).state, 'ended');
        clearInterval(keys);
        const again = await Client.open(server.url);
        assert.match(await again.refused({ type: 'join', ...who, client: 'terminal' }), /There is no game/);
        await again.close();
        // even while somebody still reads how it went
        await create({ url: server.url, game: who.game });
        const next = await join({ game: who.game });
        assert.equal(next.latest.hello.state, 'gathering');
        await next.close();
        await client.close();
    });

    test('nothing reaches other programs or files', async () => {
        const { client } = await play({ name: 'Heidi', options: `${OPTIONS},windowtype:curses,playmode:debug` });
        for (const [command, answer] of [
            ['!', /'#shell' command not available/], ['\x1a', /'#suspend' command not available/],
            ['#saveoptions\n', /Options can't be saved/],
        ]) {
            client.type(command);
            await client.screen(answer);
        }
        client.type('\x17');    // ^W is a wish in wizard mode
        await client.screen(/Unavailable command|Unknown command|not available/i);
        await client.close();
    });
});

describe('refusals', { concurrency: true }, () => {
    const ask = async (body) => {
        const answer = await request(server.url, body);
        return `${answer.status} ${answer.body.error ?? answer.body.server}`;
    };

    test('creating a game', async () => {
        const game = { action: 'create', game: 'Creating', players: 1 };
        for (const body of [null, 7, [], {}, { ...game, action: 'toString' }, { ...game, settings: 7 },
                            { ...game, requestId: 'a b' }])
            assert.match(await ask(body), /^400 .*doesn't understand/);
        for (const name of [undefined, '', ' ', 'a/b', 'é', 'a\nb', 'x'.repeat(31), ['a'], '__proto__!'])
            assert.match(await ask({ ...game, game: name }), /^400 The name of a game/);
        for (const players of [undefined, 0, 7, 1.5, '1', null])
            assert.match(await ask({ ...game, players }), /^400 .*1 to 6 players/);
        const noDebug = await start({ canDebug: false, gamesDir: `${gamesDir}-none` });
        assert.match((await request(noDebug.url, { ...game, isDebug: true })).body.error, /wizard/);
        await stop(noDebug);
        assert.equal(await ask(game), '200 ready');
        for (const name of ['Creating', ' creating ', 'CREATING'])
            assert.equal(await ask({ ...game, game: name }), '409 There is already a game called "Creating".');
    });

    test('two players who want the same name at once', async () => {
        const answers = await Promise.all(Array.from({ length: 20 }, () =>
            ask({ action: 'create', game: 'Same  name', players: 1 })));
        assert.equal(answers.filter((answer) => answer === '200 ready').length, 1, String(answers));
        // but the same request may come twice, if the answer was lost
        const request = { action: 'create', game: 'Repeated', players: 1, requestId: 'a-1' };
        assert.deepEqual([await ask(request), await ask(request)], ['200 ready', '200 ready']);
        assert.match(await ask({ ...request, requestId: 'a-2' }), /^409/);
    });

    test('joining and coming back', async () => {
        const { who, client } = await play({ name: 'Judith' });
        const other = await Client.open(server.url);
        // the page is told before it connects, and the server decides again
        for (const [body, expected] of [
            [{ action: 'join', game: 'nothing' }, /^404 There is no game called "nothing"/],
            [{ action: 'join', game: who.game }, /^409 That game has started/],
            [{ action: 'rejoin', game: 'nothing', hero: 'Judith' }, /^404 There is no game/],
            [{ action: 'rejoin', game: who.game }, /^400 .*name of your hero/],
            [{ action: 'rejoin', game: who.game, hero: 'a b' }, /^400 The name of a hero/],
            [{ action: 'rejoin', game: who.game, hero: 'Holofernes' }, /^404 .*no hero called Holofernes/],
        ]) {
            assert.match(await ask(body), expected);
            const { action, ...names } = body;
            if (action === 'join' || names.hero)
                assert.match(`${/^\d+ /.exec(await ask(body))[0]}${await other.refused({
                    type: 'join', ...names, client: 'terminal' })}`, expected);
        }
        for (const names of [{}, { game: 7 }, { game: who.game, hero: null }])
            assert.match(await other.refused({ type: 'join', ...names, client: 'terminal' }), /The name of a/);
        assert.match(await other.refused({ type: 'join', ...who, client: 'tiles' }), /kind of client/);
        const loud = { game: who.game.toUpperCase(), hero: 'JUDITH' };
        assert.equal(await ask({ action: 'rejoin', ...loud }), '200 ready');
        const again = await join(loud);
        assert.equal(again.latest.hello.game, who.game);
        assert.equal((await client.closed).reason, 'replaced');
        await other.close();
        await again.close();
    });

    test('requests that aren\'t from the page', async () => {
        const send = (more) => fetch(`${server.url}/api/play`, { method: 'POST', ...more });
        const body = JSON.stringify({ action: 'create', game: 'Foreign', players: 1 });
        // what a form on another site can send
        assert.equal((await send({ body, headers: { 'content-type': 'text/plain' } })).status, 400);
        const headers = { 'content-type': 'application/json' };
        assert.equal((await send({ body: '{', headers })).status, 400);
        assert.equal((await send({ body: `${body}${' '.repeat(5000)}`, headers })).status, 413);
        assert.equal((await fetch(`${server.url}/api/play`)).status, 404);
        assert.equal(await idOf('Foreign'), null);
    });

    test('choosing a hero', async () => {
        const client = await join({ game: (await createGame()).name });
        const choose = (hero) => client.refused({ type: 'hero', name: 'Ivan', ...hero });
        for (const name of ['', 'a b', 'x-Wiz', 'é', 'a'.repeat(32), 7, 'a\nhero 4'])
            assert.match(await choose({ name }), /A name has/);
        assert.match(await choose({ role: 'Samurai', race: 'elf' }), /impossible/);
        assert.match(await choose({ role: 'Jester' }), /no role/);
        assert.match(await choose({ options: 'x'.repeat(5000) }), /too long/);
        assert.match(await choose({ options: 'fruit:\x1b[2J' }), /can't read/);
        await client.close();
    });

    test('messages that make no sense do no harm', async () => {
        const { client } = await play({ name: 'Judy' });
        for (const message of ['', '{', 'null', '7', '[]', '{"type":"constructor"}', '{"type":{}}'])
            assert.match(await client.refused(message), /doesn't understand/);
        client.send({ type: 'hero', name: 'Late' });
        assert.match((await client.message('error')).text, /already started/);
        const before = turn(client);
        client.type('5s');
        await client.until(() => turn(client) > before, 'the game goes on');
        client.send('x'.repeat(20_000));
        assert.equal((await client.closed).code, 1009);
    });

    test('a ping is answered at once, even while something else is being done', async () => {
        const client = await Client.open(server.url);
        client.send({ type: 'join', game: (await createGame()).name, client: 'terminal' });
        client.send({ type: 'ping' });
        await client.until(() => client.latest.hello, 'both answers');
        assert.equal(client.messages[0].type, 'pong');
        await client.close();
    });

    test('a flood of messages closes the connection', async () => {
        const client = await Client.open(server.url);
        for (let i = 0; i < 300; i++)
            client.send('{}');
        assert.equal((await client.closed).code, 1008);
    });

    test('pages of other sites can\'t connect', async () => {
        await assert.rejects(Client.open(server.url, { origin: 'http://evil.example' }), /403/);
        const { status } = await fetch(`${server.url}/../server/host.mjs`);
        assert.equal(status, 404);
    });
});

describe('interruptions', { concurrency: true }, () => {
    test('a game that nobody watches is saved, and goes on later', async () => {
        const dir = `${gamesDir}-grace`;
        const quick = await start({ graceMs: 100, gamesDir: dir });
        const { game, who, client } = await play({ on: quick, dir, name: 'Kim' });
        client.type('d');       // even in the middle of a prompt
        await client.screen(/What do you want to drop/);
        await client.close();
        await eventually(async () => (await fs.readdir(path.join(dir, game, 'save'))).length, 'a save');
        const again = await join(who, quick);
        await skipMore(again);
        assert.match(again.text(), /Kim/);
        await again.close();
        await stop(quick);
        await fs.rm(dir, { recursive: true });
    });

    test('an engine that is killed is reported', async () => {
        const { game, client } = await play({ name: 'Leo' });
        process.kill(await enginePid(game), 'SIGKILL');
        assert.equal((await client.message('ended')).state, 'crashed');
        assert.match(log.join('\n'), /SIGKILL/);
        await client.close();
    });

    test('stopping the server saves the games', async () => {
        const dir = `${gamesDir}-stop`;
        const first = await start({ gamesDir: dir });
        const { who, client } = await play({ on: first, dir, name: 'Mallory' });
        const text = client.text();
        await stop(first);
        // so that the page tries again by itself
        assert.equal((await client.closed).reason, 'server stopped');
        assert.equal(client.latest.ended, undefined);
        const second = await start({ gamesDir: dir });
        const again = await join(who, second);
        await skipMore(again);
        assert.equal(again.text().split('\n').slice(1).join('\n'), text.split('\n').slice(1).join('\n'));
        await again.close();
        await stop(second);
        await fs.rm(dir, { recursive: true });
    });

    // nothing can be saved yet
    for (const [when, suffix, options, pattern] of [
        ['while the story is shown', '-story', '!tutorial,pettype:none', /Book of Odin/],
        ['in the tutorial', '-tutorial', 'tutorial,!legacy,!tips,pettype:none', /Tutorial:1/],
    ])
        test(`a game that is stopped ${when} starts again`, async () => {
            const dir = `${gamesDir}${suffix}`;
            const sees = async (client) => {
                while (suffix === '-tutorial' && !pattern.test(client.text())) {
                    await client.quiet();
                    if (/--More/.test(client.text()))
                        client.type('\n');
                }
                await client.screen(pattern);
            };
            const first = await start({ gamesDir: dir, graceMs: 100 });
            const { game, name } = await createGame({ on: first, dir });
            const who = { game: name, hero: 'Olivia' };
            const client = await join({ game: name }, first);
            client.send({ type: 'hero', name: 'Olivia', options, ...VALKYRIE });
            await sees(client);
            await client.close();           // nobody is left
            await eventually(async () => await stateOf(dir, game) === 'gathering', 'the engine stops');
            const again = await join(who, first);
            await sees(again);              // without choosing a hero again
            await stop(first);
            assert.equal(await stateOf(dir, game), 'gathering');
            const second = await start({ gamesDir: dir });
            const last = await join(who, second);
            await sees(last);
            await skipMore(last);
            assert.match(last.text(), /Olivia/);
            await last.close();
            await stop(second);
            await fs.rm(dir, { recursive: true });
        });

    test('a server that is killed before the first turn too', async () => {
        const dir = `${gamesDir}-early`;
        const { child, url } = await spawnServer(dir);
        const { game, name } = await createGame({ on: { url }, dir });
        const client = await join({ game: name }, { url });
        client.send({ type: 'hero', name: 'Peggy', options: '!tutorial', ...VALKYRIE });
        await client.screen(/Book of Odin/);
        child.kill('SIGKILL');
        await client.closed;
        const second = await start({ gamesDir: dir });
        assert.equal(await stateOf(dir, game), 'gathering');
        const again = await join({ game: name, hero: 'Peggy' }, second);
        await again.screen(/Book of Odin/);
        await again.close();
        await stop(second);
        await fs.rm(dir, { recursive: true });
    });

    test('when the server is killed, the engine saves the game', async () => {
        const dir = `${gamesDir}-kill`;
        const { child, url } = await spawnServer(dir);
        const { who, client } = await play({ on: { url }, dir, name: 'Niaj' });
        child.kill('SIGKILL');
        await client.closed;
        const second = await start({ gamesDir: dir });
        const again = await join(who, second);
        await skipMore(again);
        assert.match(again.text(), /Niaj/);
        await again.close();
        await stop(second);
        await fs.rm(dir, { recursive: true });
    });
});

test('keys typed ahead are dropped when the hero is attacked', () => {
    const sent = [];
    const screen = new Screen({ rows: 24, cols: 80, toEngine: (data) => sent.push(String(data)) });
    const waiting = (attacked) => screen.waiting({ attacked, arrows: '8264' });
    screen.message(Buffer.from('abc'));
    assert.deepEqual(sent, []);
    waiting(false);
    waiting(false);
    assert.deepEqual(sent, ['a', 'b']);
    waiting(true);
    assert.deepEqual(sent, ['a', 'b']);
    screen.message(Buffer.from('\x1b[D'));
    screen.message(Buffer.from('\x1bOA'));
    waiting(false);
    assert.deepEqual(sent, ['a', 'b', '4', '8']);
    screen.close();
});

test('a screen that is closed shows nothing to somebody who has just come', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const sent = [];
    const screen = new Screen({ rows: 24, cols: 80, toEngine() {} });
    screen.output(Buffer.from('a map'));
    screen.attach((data) => sent.push(String(data)));
    screen.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(sent, []);
    assert.equal(warn.mock.callCount(), 0);
});

// a client whose network takes data only when the test says so
function slowClient() {
    const term = new headless.Terminal({
        rows: 24, cols: 80, scrollback: 0, convertEol: true, allowProposedApi: true,
    });
    const serializer = new serialize.SerializeAddon();
    term.loadAddon(serializer);
    const queue = [];
    const settled = () => new Promise((resolve) => { setTimeout(resolve, 5); });
    const client = {
        term, queue,
        send: (data, onSent) => queue.push({ data, onSent }),
        receive() {
            const { data, onSent } = queue.shift();
            term.write(data);
            onSent();
        },
        // until nothing more comes
        async receiveAll() {
            for (await settled(); queue.length; await settled())
                while (queue.length)
                    client.receive();
        },
        shown: () => new Promise((resolve) => {
            term.write('', () => resolve(serializer.serialize()));
        }),
    };
    return client;
}

test('a slow client gets the present screen instead of all that led to it', async () => {
    const screen = new Screen({ rows: 24, cols: 80, toEngine() {} });
    const [slow, other] = [slowClient(), slowClient()];
    screen.attach(slow.send);
    screen.attach(other.send);
    await Promise.all([slow.receiveAll(), other.receiveAll()]);
    const redraw = (n) => Buffer.from(`\x1b[H\x1b[2J${`screen ${n} `.padEnd(79, '.')}\n`.repeat(20));
    for (let n = 1; n <= 100; n++) {
        screen.output(redraw(n));
        await other.receiveAll();
    }
    const waiting = slow.queue.reduce((sum, { data }) => sum + data.length, 0);
    assert.ok(waiting < 10_000, `${waiting} bytes wait`);
    while (slow.queue.length)
        slow.receive();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(slow.queue.length, 1);
    slow.receive();
    assert.match(await slow.shown(), /screen 100 /);
    assert.equal(await slow.shown(), await other.shown());
    screen.output(Buffer.from('and more'));     // as it comes again
    assert.deepEqual(slow.queue.map(({ data }) => String(data)), ['and more']);
    screen.close();
});

test('a client that comes in the middle of an escape sequence sees no part of it', async () => {
    const output = '\x1b[2;3H\x1b[31mred\x1b(B';
    for (let at = 1; at < output.length; at++) {
        const screen = new Screen({ rows: 24, cols: 80, toEngine() {} });
        const [early, late] = [slowClient(), slowClient()];
        screen.attach(early.send);
        screen.output(Buffer.from(output.slice(0, at)));
        screen.attach(late.send);
        await late.receiveAll();
        screen.output(Buffer.from(output.slice(at)));
        await Promise.all([early.receiveAll(), late.receiveAll()]);
        assert.equal(await late.shown(), await early.shown(), `cut at ${at}`);
        screen.close();
    }
});

test('however slow a client is, it ends with the right screen', async () => {
    let state = 1;
    const random = (n) => {
        state = (state * 48271) % 2147483647;
        return state % n;
    };
    const pieces = [
        () => `\x1b[${1 + random(24)};${1 + random(80)}H`, () => `\x1b[${random(8) + 30}m`,
        () => ['\x1b[7m', '\x1b[1m', '\x1b[0m', '\x1b[K', '\x1b[J', '\x1b(B', '\n', '\r'][random(8)],
        () => 'abcdefghij'.repeat(1 + random(8)), () => '@',
    ];
    for (let round = 0; round < 40; round++) {
        const screen = new Screen({ rows: 24, cols: 80, toEngine() {} });
        const [slow, other] = [slowClient(), slowClient()];
        screen.attach(slow.send);
        await other.receiveAll();
        const all = Buffer.from(Array.from({ length: 1500 }, () => pieces[random(5)]()).join(''));
        // cut anywhere, also within an escape sequence
        for (let at = 0; at < all.length;) {
            const end = Math.min(all.length, at + 1 + random(400));
            screen.output(all.subarray(at, end));
            other.term.write(all.subarray(at, end));
            at = end;
            for (let n = random(4) ? 0 : random(40); n > 0 && slow.queue.length; n--)
                slow.receive();
            if (!random(4))
                await new Promise(setImmediate);
        }
        await slow.receiveAll();
        assert.equal(await slow.shown(), await other.shown(), `round ${round}`);
        screen.close();
    }
});

test('no engine is left behind', { skip: process.platform !== 'linux' }, async () => {
    await Client.closeAll();
    await Promise.all([...servers].map(stop));
    const running = execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' });
    assert.equal(running.includes(path.basename(gamesDir)), false);
});
