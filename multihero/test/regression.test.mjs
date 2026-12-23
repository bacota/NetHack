// A game with one hero must play exactly as it did before this work: the
// same random numbers, turn by turn.  The fuzzer plays it, and is itself
// driven by the game's random numbers, so any stray one shows at once.
//
// The reference is the commit that added reference.txt, whose game code is
// that of upstream.  Its engine and traces are kept in the cache.
//
// Every game is played twice: as it is, and with the hero parked and brought
// back each turn (hero_swap_test() in hero.c), which must not show either.
//
//   NH_TESTTURNS  turns per game (50000)
//   NH_TESTSEEDS  number of games (10)

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { firstDifference, fuzzTrace } from './lib/trace.mjs';
import { buildEngine, cacheDir, top } from './lib/build.mjs';

const turns = Number(process.env.NH_TESTTURNS ?? 50000);
const seeds = Number(process.env.NH_TESTSEEDS ?? 10);

async function referenceCommit() {
    const { stdout } = await promisify(execFile)('git', ['-C', top, 'log',
        '--diff-filter=A', '--format=%H', '--', 'multihero/test/reference.txt']);
    // before the first commit of all this, the working tree is the reference
    return stdout.trim().split('\n').pop() || null;
}

async function referenceTrace({ commit, build, seed }) {
    const file = path.join(cacheDir, `trace-${commit}-${seed}-${turns}.gz`);
    const saved = await fs.readFile(file).catch(() => null);
    if (saved)
        return gunzipSync(saved).toString().split('\n');
    const { lines } = await fuzzTrace({ build, seed, turns });
    assert.equal(lines.length, turns, 'the reference game stopped early');
    await fs.writeFile(file, gzipSync(lines.join('\n')));
    return lines;
}

describe('one-hero regression', { concurrency: 10 }, () => {
    let commit, reference, current;

    before(async () => {
        commit = await referenceCommit();
        [reference, current] = await Promise.all([
            commit && buildEngine({ name: `reference-${commit}`, revision: commit }),
            buildEngine({ name: 'current' }),
        ]);
    });

    for (let seed = 1; seed <= seeds; seed++) {
        test(`seed ${seed}, ${turns} turns`, async () => {
            const expected = await referenceTrace({
                commit: commit ?? 'uncommitted', build: reference ?? current, seed,
            });
            const runs = await Promise.all([{}, { NH_TESTSWAP: '1' }].map((env) =>
                fuzzTrace({ build: current, seed, turns, env })));
            for (const [i, { lines, panics }] of runs.entries()) {
                const what = i ? 'with the hero parked every turn' : 'as it is';
                assert.equal(firstDifference(expected, lines), null,
                    `${what}: ${JSON.stringify(firstDifference(expected, lines))}\n${panics}`);
                assert.equal(lines.length, turns, what);
            }
        });
    }
});
