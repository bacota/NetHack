#!/usr/bin/env node
// Plays a short game on a server that is running somewhere, through the same
// requests as the page: create, choose a hero, a few turns, save, rejoin, and
// quit, so that nothing is left.  terraform/deploy.sh runs it.
//
//   check.mjs URL [--quiet MINUTES]
//
// --quiet: whether the connection survives when nothing is typed for so long

import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Client, request } from './lib/client.mjs';
import { begin, playUntil, settle, turn } from './lib/play.mjs';

const START_MS = 5 * 60_000;
const ASK_MS = 2000;

const { values, positionals: [url] } = parseArgs({
    allowPositionals: true, options: { quiet: { type: 'string', default: '0' } },
});
const game = `check ${randomBytes(4).toString('hex')}`;
const from = Date.now();
const log = (text) => console.log(`${((Date.now() - from) / 1000).toFixed(1).padStart(6)} s  ${text}`);

async function ask(body) {
    for (const until = Date.now() + START_MS; ;) {
        const { status, body: { server, error } } = await request(url, body);
        if (server === 'ready')
            return;
        if (status !== 200 && status < 500)
            throw new Error(`${status} ${error}`);
        if (Date.now() > until)
            throw new Error(`the server isn't ready after ${START_MS / 60_000} minutes`);
        await sleep(ASK_MS);
        body = { ...body, action: body.hero ? 'rejoin' : 'join' };
    }
}

// CloudFront may still have the address of the last container
async function open() {
    for (let failures = 0; ; failures++)
        try {
            const client = await Client.open(url);
            if (failures)
                log(`connected after ${failures} failures`);
            return client;
        } catch (err) {
            if (Date.now() - from > START_MS)
                throw err;
            await sleep(ASK_MS);
        }
}

try {
    const page = await fetch(url);
    if (!page.ok || !/NetHack/.test(await page.text()))
        throw new Error(`the page can't be loaded: ${page.status}`);
    log('the page is there');
    await ask({ action: 'create', game, players: 1 });
    log('the server is ready');
    const [client] = await begin({
        world: { create() {} }, container: { url }, game, connect: open,
    });
    log('the game has started');
    await playUntil([client], 3);
    if (Number(values.quiet)) {
        await sleep(Number(values.quiet) * 60_000);
        await playUntil([client], turn(client) + 1);
        log(`the connection has survived ${values.quiet} minutes`);
    }
    client.type('Sy');
    const { reason } = await client.closed;
    if (reason !== 'saved')
        throw new Error(`the game wasn't saved: ${reason}`);
    log('the game is saved');
    await ask({ action: 'rejoin', game, hero: 'Alice' });
    const back = await open();
    back.send({ type: 'join', game, hero: 'Alice', client: 'terminal' });
    await settle([back]);
    if (turn(back) < 3)
        throw new Error('the game has gone back');
    log('the game goes on');
    back.type('#quit\n');
    await back.screen(/Really quit/);
    back.type('y');
    const keys = setInterval(() => back.type('q'), 200);
    await back.message('ended');
    clearInterval(keys);
    log('all is well');
    process.exit(0);
} catch (err) {
    console.error(err.message);
    process.exit(1);
}
