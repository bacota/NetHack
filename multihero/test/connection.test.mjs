// The host disappears at some moment: the engine must save the game and end.
// Nobody would notice if it didn't, except that it would run for ever.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEngine } from './lib/build.mjs';
import { makePlayground } from './lib/trace.mjs';

const GAMES = Number(process.env.NH_TESTCUTS ?? 300);
const GROUPS = 10;
const LIMIT_MS = 15_000;
const ROLES = ['Valkyrie', 'Wizard', 'Samurai'];
const KEYS = [...'hjklyubnHJKLYUBNsssss..,,iidderwqWTaPRZtfQxzc:;/&?ODSCENp<>_^@$+\\v',
    '\x1b', '\n', ' ', 'y', 'n', 'a', 'b', '*', '?', '10s', '20s', '20h', '_<.', '_>.', '_m.', '_@.',
    '#pray\n', '#chat\n', '#offer\n', '#force\n', '#name\n'];

let build;
before(async () => { build = await buildEngine({ name: 'current' }); });

// numbers from 0 to n - 1 that depend only on the seed
function randomNumbers(seed) {
    let x = (seed * 2654435761) >>> 0;
    const next = (n) => {
        x = (x ^ (x << 13)) >>> 0;
        x ^= x >>> 17;
        x = (x ^ (x << 5)) >>> 0;
        return x % n;
    };
    for (let i = 0; i < 5; i++)
        next(2);
    return next;
}

// play at random, with players who come and go, and then cut all connections
async function playAndCut(seed) {
    const random = randomNumbers(seed);
    const heroes = 1 + seed % 3;
    const cutAfter = random(400);
    const dir = await makePlayground(build);
    try {
        const file = path.join(dir, 'start');
        await fs.writeFile(file, ['control 3', ...ROLES.slice(0, heroes).flatMap((role, i) => [
            `hero ${4 + i}`, `name ${role}`, `role ${role}`, 'option !legacy', 'option !tutorial',
        ])].map((line) => `${line}\n`).join(''));
        const child = spawn(path.join(dir, 'nethack'), [`--server=${file}`], {
            cwd: dir,
            env: {
                PATH: process.env.PATH, HOME: dir, TERM: 'xterm', TZ: 'UTC', NETHACKDIR: dir,
                NH_TESTSEED: String(seed),
            },
            stdio: ['ignore', 'ignore', 'ignore', ...Array(heroes + 1).fill('pipe')],
        });
        const exited = new Promise((resolve) => {
            child.on('exit', (code, signal) => resolve(code ?? signal));
        });
        const [control, ...players] = child.stdio.slice(3);
        for (const stream of [control, ...players])
            stream.on('error', () => {});
        for (const player of players)
            player.resume();
        await new Promise((resolve) => {
            // nobody is asked for anything while all players are away
            const idle = setTimeout(resolve, 3000);
            const cut = () => {
                clearTimeout(idle);
                resolve();
            };
            exited.then(cut);
            let count = 0;
            let rest = '';
            control.on('data', (data) => {
                const lines = (rest + data).split('\n');
                rest = lines.pop();
                for (const message of lines.map((line) => JSON.parse(line))) {
                    if (message.type !== 'waiting' || count > cutAfter)
                        continue;
                    if (count++ === cutAfter) {
                        cut();
                        continue;
                    }
                    if (!random(12)) {
                        const hero = random(heroes);
                        control.write(['away N', 'auto N 1', 'auto N 0'][random(3)].replace('N', hero) + '\n');
                    }
                    players[message.hero].write(KEYS[random(KEYS.length)]);
                    // sometimes in the middle of what the key does
                    if (count === cutAfter && random(2))
                        setTimeout(cut, random(3));
                }
            });
        });
        for (const stream of [control, ...players])
            stream.destroy();
        const timer = setTimeout(() => child.kill('SIGKILL'), LIMIT_MS);
        const code = await exited;
        clearTimeout(timer);
        const saved = await fs.readdir(path.join(dir, 'save'));
        // there is nothing to save when all have died or left; then each has a log
        const logs = (await fs.readdir(dir)).filter((name) => /^hero\d\.txt$/.test(name));
        return { seed, code, hasSaved: saved.length === 1 || logs.length === heroes };
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
}

describe('losing the host', { concurrency: Math.max(2, os.availableParallelism() - 4) }, () => {
    for (let group = 0; group < GROUPS; group++)
        test(`${GAMES / GROUPS} games, group ${group}`, async () => {
            for (let seed = 5001 + group; seed <= 5000 + GAMES; seed += GROUPS) {
                const result = await playAndCut(seed);
                assert.deepEqual(result, { seed, code: 0, hasSaved: true });
            }
        });
});
