// The client in a real browser: create a game, choose a hero, play, and come
// back to it.  test/server.test.mjs covers what the server does.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { startServer } from '../../server/host.mjs';
import { buildEngine } from '../lib/build.mjs';

let server;
let gamesDir;

test.beforeAll(async () => {
    const engine = await buildEngine({ name: 'current' });
    gamesDir = await mkdtemp(path.join(os.tmpdir(), 'nhbrowser-'));
    server = await startServer({
        port: 0, engineDir: path.join(engine, 'playground'), gamesDir, password: 'xyzzy',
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

// past the --More-- prompts to the map
async function skipMore(page) {
    await expect.poll(async () => {
        const text = await screen(page);
        if (/--More/.test(text))
            await page.keyboard.press('Enter');
        return /T:\d/.test(text) && !/--More/.test(text);
    }, { intervals: [200] }).toBe(true);
}

test('create a game, play it, and come back', async ({ page }) => {
    const problems = watch(page);
    await page.goto(server.url);
    await page.getByLabel('Password').fill('plugh');
    await page.getByRole('button', { name: 'Create' }).click();
    await expect(page.getByRole('alert')).toHaveText(/password is wrong/);
    await page.getByLabel('Password').fill('xyzzy');
    await page.getByRole('button', { name: 'Create' }).click();

    await page.getByLabel('Name', { exact: true }).fill('Alice');
    await page.getByLabel('Role').selectOption('Samurai');
    // what doesn't go with a samurai can't be chosen
    await expect(page.getByLabel('Race').locator('option', { hasText: 'elf' }).first()).toBeDisabled();
    await page.getByLabel('NetHack options').fill(
        '!legacy,!tutorial,!tips,!autopickup,pettype:none,time\nsymset:DECgraphics');
    await page.getByRole('button', { name: 'Play' }).click();

    await shows(page, /Alice the Hatamoto/);
    await expect(page.getByRole('status')).toHaveText('Your turn');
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
    const inventory = await screen(page);
    await page.reload();
    await shows(page, /Weapons/);
    expect(await screen(page)).toBe(inventory);
    await page.keyboard.press('Escape');

    await page.keyboard.type('Sy');
    await expect(page.getByRole('status')).toHaveText(/The game is saved/);
    await page.reload();
    await skipMore(page);
    await shows(page, /Alice the Hatamoto/);
    await page.screenshot({ path: test.info().outputPath('game.png') });
    expect(problems).toEqual([]);
});
