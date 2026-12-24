// The client in a real browser: create a game, choose a hero, play, and come
// back to it.  test/server.test.mjs covers what the server does.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { startServer } from '../../server/host.mjs';
import { buildEngine } from '../lib/build.mjs';
import { createGame } from '../lib/client.mjs';

let server;
let gamesDir;
let engineDir;

test.beforeAll(async () => {
    engineDir = path.join(await buildEngine({ name: 'current' }), 'playground');
    gamesDir = await mkdtemp(path.join(os.tmpdir(), 'nhbrowser-'));
    server = await startServer({
        port: 0, engineDir, gamesDir,
        engineEnv: { NH_TESTSEED: '3' },
    });
});

test.afterAll(async () => {
    await server?.close();
    await rm(gamesDir, { recursive: true, force: true });
});

// errors on the page, including violations of its security policy
function watch(page) {
    const problems = [];
    page.on('console', (msg) => { if (msg.type() === 'error') problems.push(msg.text()); });
    page.on('pageerror', (err) => problems.push(err.message));
    return problems;
}

const screen = async (page) =>
    (await page.evaluate(() => globalThis.multihero.screenText())).join('\n');
const shows = (page, pattern) => expect.poll(() => screen(page)).toMatch(pattern);

// the terminal fits below the notices
const hasWholeTerminal = (page) => page.evaluate(() => {
    const { bottom } = document.querySelector('.xterm-screen').getBoundingClientRect();
    return bottom <= innerHeight && bottom > innerHeight / 2;
});

// past the --More-- prompts to the map
async function skipMore(page) {
    await expect.poll(async () => {
        const text = await screen(page);
        if (/--More/.test(text))
            await page.keyboard.press('Enter');
        return /T:\d/.test(text) && !/--More/.test(text);
    }, { intervals: [200] }).toBe(true);
}

// fill in the landing page
async function submit({ page, action, game, players, hero }) {
    await page.getByLabel(action, { exact: true }).check();
    await page.getByLabel('Name of the game').fill(game);
    if (players)
        await page.getByLabel('Players').fill(String(players));
    if (hero)
        await page.getByLabel('Name of your hero').fill(hero);
    await page.getByRole('button', { name: 'Go' }).click();
}
const CREATE = 'Create a game';
const JOIN = 'Join a new game';
const REJOIN = 'Rejoin a game';

test('create a game, play it, and come back', async ({ page }) => {
    const problems = watch(page);
    await page.goto(server.url);
    await expect(page.getByLabel('Name of your hero')).toBeHidden();
    await page.screenshot({ path: test.info().outputPath('landing.png') });
    await submit({ page, action: REJOIN, game: 'nothing', hero: 'Alice' });
    await expect(page.getByRole('alert')).toHaveText('There is no game called "nothing".');
    await expect(page.getByLabel('Players')).toBeHidden();
    // the browser reports the refusal by itself
    expect(problems.splice(0)).toEqual([expect.stringContaining('404')]);
    await submit({ page, action: CREATE, game: ' Friday   night', players: 1 });
    await expect(page.getByText('The game "Friday night" is for 1 player.')).toBeVisible();
    expect(new URL(page.url()).hash).toBe('#join/Friday%20night');

    await page.getByLabel('Name', { exact: true }).fill('Alice');
    await page.getByLabel('Role').selectOption('Samurai');
    // what doesn't go with a samurai can't be chosen
    await expect(page.getByLabel('Race').locator('option', { hasText: 'elf' }).first()).toBeDisabled();
    await page.getByLabel('NetHack options').fill(
        '!legacy,!tutorial,!tips,!autopickup,pettype:none,time\nsymset:DECgraphics');
    await page.getByRole('button', { name: 'Play' }).click();

    await shows(page, /Alice the Hatamoto/);
    await expect(page.locator('#status')).toHaveText('Your turn');
    await skipMore(page);
    await shows(page, /[│─┌┐└┘]/);     // line drawing
    await page.keyboard.type('5s');
    // a samurai is fast
    await shows(page, /T:([3-9]|\d\d)/);
    const at = () => page.evaluate(() => globalThis.multihero.screenText()
        .map((line, y) => [line.indexOf('@'), y]).find(([x]) => x >= 0));
    const before = await at();
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
        await page.keyboard.press(key);
        await page.waitForTimeout(100);
        if (String(await at()) !== String(before))
            break;
    }
    expect(await at()).not.toEqual(before);

    await page.keyboard.type('i');
    await shows(page, /Weapons/);
    expect(new URL(page.url()).hash).toBe('#rejoin/Friday%20night/Alice');
    const inventory = await screen(page);
    await page.reload();
    await shows(page, /Weapons/);
    expect(await screen(page)).toBe(inventory);
    await page.keyboard.press('Escape');

    await page.keyboard.type('Sy');
    await expect(page.locator('#status')).toHaveText(/The game is saved/);
    await expect(page.getByText('with the game "Friday night" and the hero Alice.')).toBeVisible();
    await page.getByRole('button', { name: 'Rejoin' }).click();
    await skipMore(page);
    await page.keyboard.type('Sy');
    await expect(page.locator('#status')).toHaveText(/The game is saved/);
    // opening the address again only fills in the form
    await page.goto('about:blank');
    await page.goto(`${server.url}/#rejoin/Friday%20night/Alice`);
    await expect(page.getByLabel('Name of your hero')).toHaveValue('Alice');
    await page.getByRole('button', { name: 'Go' }).click();
    await skipMore(page);
    await shows(page, /Alice the Hatamoto/);
    await page.screenshot({ path: test.info().outputPath('game.png') });
    expect(problems).toEqual([]);
});

test('a page whose connection has died without a word connects again', async ({ page }) => {
    const problems = watch(page);
    let connections = 0;
    let isDead = false;     // the first connection: nothing gets through, nor does its end
    await page.routeWebSocket(/\/play$/, (ws) => {
        const isFirst = ++connections === 1;
        const upstream = ws.connectToServer();
        const pass = (to) => (data) => { if (!(isFirst && isDead)) to.send(data); };
        ws.onMessage(pass(upstream));
        upstream.onMessage(pass(ws));
        upstream.onClose((code, reason) => { if (!(isFirst && isDead)) ws.close({ code, reason }); });
    });
    const game = await createGame({ url: server.url });
    await page.goto(server.url);
    await submit({ page, action: JOIN, game });
    await page.getByLabel('Name', { exact: true }).fill('Dora');
    await page.getByLabel('Role').selectOption('Samurai');
    await page.getByLabel('NetHack options').fill('!legacy,!tutorial,!tips,!autopickup,pettype:none,time');
    await page.getByRole('button', { name: 'Play' }).click();
    await skipMore(page);
    const comeBack = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

    // a connection that works is kept
    await comeBack();
    await page.waitForTimeout(6000);
    expect(connections).toBe(1);

    isDead = true;
    await comeBack();
    await expect.poll(() => connections, { timeout: 8000 }).toBe(2);
    await expect(page.locator('#problem')).toBeHidden();
    await shows(page, /Dora the Hatamoto/);
    await page.keyboard.type('5s');
    await shows(page, /T:([3-9]|\d\d)/);
    // and the end of the old one, which the server replaced, does nothing
    await expect(page.locator('#status')).toHaveText('Your turn');
    expect(connections).toBe(2);
    expect(problems).toEqual([]);
});

test('nobody makes a move', async ({ page }) => {
    const problems = watch(page);
    const quick = await startServer({
        port: 0, engineDir, gamesDir: `${gamesDir}-idle`, engineEnv: { NH_TESTSEED: '3' },
        idleMs: 4000, idleWarningMs: 2500,
    });
    let connections = 0;
    page.on('websocket', () => connections++);
    await page.goto(quick.url);
    await submit({ page, action: CREATE, game: 'quiet', players: 1 });
    // in the waiting room
    await expect(page.getByText(/This waiting room will be closed at \d/)).toBeVisible();
    await page.getByRole('button', { name: 'Keep playing' }).click();
    await expect(page.getByText(/This waiting room/)).toBeHidden();
    await page.getByLabel('Name', { exact: true }).fill('Eve');
    await page.getByLabel('NetHack options').fill('!legacy,!tutorial,!tips,!autopickup,pettype:none,time');
    await page.getByRole('button', { name: 'Play' }).click();
    await skipMore(page);
    await expect(page.getByText(/The game will be saved and stopped at \d.* the hero Eve/)).toBeVisible();
    await expect(page).toHaveTitle(/Still there/);
    await expect.poll(() => hasWholeTerminal(page)).toBe(true);
    await page.screenshot({ path: test.info().outputPath('idle.png') });
    await page.keyboard.press('s');
    await expect(page).toHaveTitle('NetHack');
    await expect(page.getByText(/The game was saved because nobody made a move/)).toBeVisible();
    // and it stays that way
    await page.waitForTimeout(3000);
    expect(connections).toBe(1);
    await page.getByRole('button', { name: 'Rejoin' }).click();
    await expect.poll(() => connections).toBe(2);
    await expect(page.locator('#status')).toHaveText('Your turn');
    await expect(page.getByRole('button', { name: 'Rejoin' })).toBeHidden();
    await quick.close();
    // a server that has stopped may come back
    await expect(page.getByText(/connection to the server is lost/)).toBeVisible();
    expect(problems.filter((text) => !/ERR_CONNECTION_REFUSED/.test(text))).toEqual([]);
    await page.close();
    await rm(`${gamesDir}-idle`, { recursive: true, force: true });
});

test('the server must be started first', async ({ page }) => {
    const problems = watch(page);
    let isStarting = true;
    const asked = [];
    // as the Lambda on AWS answers
    await page.route('**/api/play', async (route) => {
        const response = await route.fetch();
        asked.push(route.request().postDataJSON().action);
        await (isStarting ? route.fulfill({ response, json: { server: 'starting' } }) : route.fulfill({ response }));
    });
    await page.clock.install();
    await page.goto(server.url);
    await submit({ page, action: CREATE, game: 'Patience', players: 1 });
    await expect(page.getByText('The server is starting.')).toBeVisible();
    for (const n of [2, 3]) {
        await page.clock.runFor(2100);
        await expect.poll(() => asked.length).toBe(n);
    }
    expect(asked).toEqual(['create', 'join', 'join']);
    // it isn't asked for ever
    await page.clock.fastForward(6 * 60_000);
    const again = page.getByRole('button', { name: 'Try again' });
    await expect(again).toBeVisible();
    await expect(page.getByText('The server is starting.')).toBeHidden();
    const { length } = asked;
    await page.clock.runFor(10_000);
    expect(asked.length).toBe(length);
    await again.click();
    await expect(page.getByText('The server is starting.')).toBeVisible();
    isStarting = false;
    await page.clock.runFor(2100);
    await expect(page.locator('#lobby')).toBeVisible();
    await expect(page.getByText('The server is starting.')).toBeHidden();
    expect(problems).toEqual([]);
});

test('two players in one game', async ({ browser }) => {
    const OPTIONS = '!legacy,!tutorial,!tips,!autopickup,pettype:none,time';
    // contexts share nothing, like the browsers of two people
    const pages = await Promise.all([1, 2].map(async () =>
        (await browser.newContext()).newPage()));
    const [alice, bob] = pages;
    const problems = pages.map(watch);
    await alice.goto(server.url);
    await submit({ page: alice, action: CREATE, game: 'two', players: 2 });
    await expect(alice.getByText('and 1 place is free')).toBeVisible();
    const link = await alice.getByLabel('Link to this game').inputValue();
    await alice.getByLabel('Name', { exact: true }).fill('Alice');
    await alice.getByLabel('Role').selectOption('Valkyrie');
    await alice.getByLabel('NetHack options').fill(OPTIONS);
    await alice.getByRole('button', { name: 'Play' }).click();
    await expect(alice.getByText('The game starts when every player')).toBeVisible();

    await bob.goto(link);
    await expect(bob.getByLabel(JOIN)).toBeChecked();
    await bob.getByRole('button', { name: 'Go' }).click();
    await expect(bob.getByText('Player 1: Alice Valkyrie')).toBeVisible();
    await expect(alice.getByLabel('Link to this game')).toBeHidden();
    await expect(bob.getByRole('button', { name: 'Start without' })).toBeHidden();
    await bob.getByLabel('Name', { exact: true }).fill('Bob');
    await bob.getByLabel('Role').selectOption('Wizard');
    await bob.getByLabel('NetHack options').fill(OPTIONS);
    await bob.getByRole('button', { name: 'Play' }).click();

    // the prompts come in the order of the turns
    await expect.poll(async () => {
        const texts = await Promise.all(pages.map(screen));
        for (const [i, text] of texts.entries())
            if (/--More/.test(text))
                await pages[i].keyboard.press('Enter');
        return texts.every((text) => /T:\d/.test(text) && !/--More/.test(text));
    }, { intervals: [200], timeout: 15_000 }).toBe(true);
    await shows(alice, /Alice the Stripling/);
    await shows(bob, /Bob the Evoker/);
    for (const page of pages)
        expect((await screen(page)).split('@').length - 1).toBe(2);

    await expect(alice.locator('#status')).toHaveText('Your turn');
    await expect(bob.locator('#status')).toHaveText('Waiting for Alice');
    await alice.keyboard.type('s');
    await expect(bob.locator('#status')).toHaveText('Your turn');
    await expect(alice.locator('#status')).toHaveText('Waiting for Bob');
    await bob.screenshot({ path: test.info().outputPath('bob.png') });
    expect(problems).toEqual([[], []]);
});

test('save with two players, and one goes on alone', async ({ browser }) => {
    const OPTIONS = '!legacy,!tutorial,!tips,!autopickup,pettype:none,time';
    const pages = await Promise.all([1, 2].map(async () =>
        (await browser.newContext()).newPage()));
    const [alice, bob] = pages;
    const problems = pages.map(watch);
    await alice.goto(server.url);
    await alice.getByText('More settings').click();
    await alice.getByLabel('When the game has been saved').selectOption('anyone');
    await alice.getByLabel('Seconds for an action').fill('600');
    await submit({ page: alice, action: CREATE, game: 'alone', players: 2 });
    await expect(alice.getByLabel('Name', { exact: true })).toBeVisible();
    await bob.goto(server.url);
    await submit({ page: bob, action: JOIN, game: 'Alone' });
    for (const [page, name] of [[alice, 'Alice'], [bob, 'Bob']]) {
        await page.getByLabel('Name', { exact: true }).fill(name);
        await page.getByLabel('Role').selectOption('Valkyrie');
        await page.getByLabel('NetHack options').fill(OPTIONS);
        await page.getByRole('button', { name: 'Play' }).click();
    }
    // whoever is asked something answers, until both see the map
    const arrive = (players) => expect.poll(async () => {
        const texts = await Promise.all(players.map(screen));
        for (const [i, text] of texts.entries())
            if (/--More/.test(text))
                await players[i].keyboard.press('Enter');
        return texts.every((text) => /T:\d/.test(text) && !/--More/.test(text));
    }, { intervals: [200], timeout: 15_000 }).toBe(true);
    await arrive(pages);

    // one suggests it, the other plays on; then they agree
    await expect(alice.locator('#status')).toHaveText('Your turn');
    await alice.keyboard.type('Sy');
    await expect(bob.getByText('Alice suggests')).toBeVisible();
    await expect(alice.getByText('You suggest')).toBeVisible();
    await expect(alice.getByRole('button', { name: 'Save and stop' })).toBeHidden();
    // there is still room for the whole terminal
    await expect.poll(() => hasWholeTerminal(bob)).toBe(true);
    await bob.screenshot({ path: test.info().outputPath('vote.png') });
    await bob.getByRole('button', { name: 'Play on' }).click();
    await expect(alice.getByText('You suggest')).toBeHidden();
    await expect(alice.locator('#status')).toHaveText('Your turn');
    await alice.keyboard.type('Sy');
    await bob.getByRole('button', { name: 'Save and stop' }).click();
    for (const page of pages)
        await expect(page.locator('#status')).toHaveText(/The game is saved/);
    await bob.close();

    // the waiting room
    await alice.getByRole('button', { name: 'Rejoin' }).click();
    await expect(alice.getByRole('heading', { name: 'Saved game' })).toBeVisible();
    await expect(alice.getByText(/The game was saved in turn \d+/)).toBeVisible();
    await alice.screenshot({ path: test.info().outputPath('waiting.png') });
    await alice.getByRole('button', { name: 'Go on without' }).click();
    await arrive([alice]);
    await expect(alice.getByText('Not here: Bob')).toBeVisible();
    await alice.keyboard.type('5s');
    await shows(alice, /T:([4-9]|\d\d)/);
    expect((await screen(alice)).split('@').length - 1).toBe(1);

    // the other one comes back
    const again = await (await browser.newContext()).newPage();
    problems.push(watch(again));
    await again.goto(server.url);
    await submit({ page: again, action: REJOIN, game: 'alone', hero: 'bob' });
    await expect.poll(async () => {
        if (/--More/.test(await screen(again)))
            await again.keyboard.press('Enter');
        await alice.keyboard.type('s');
        return (await screen(alice)).split('@').length - 1;
    }, { intervals: [300], timeout: 15_000 }).toBe(2);
    await expect(alice.getByText('Not here')).toBeHidden();
    expect(problems.flat()).toEqual([]);
});
