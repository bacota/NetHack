// Saving a game with several heroes and going on with it, on the engine
// itself.  several.test.mjs shows what the server does with this.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEngine } from './lib/build.mjs';
import { runFuzzer } from './lib/fuzz.mjs';
import { compareSaves } from './lib/saves.mjs';
import { Scene } from './lib/scene.mjs';
import { makePlayground } from './lib/trace.mjs';

const TURNS = Math.min(Number(process.env.NH_TESTTURNS ?? 5000), 3000);
const SEEDS = Number(process.env.NH_TESTSEEDS ?? 4);
const PARALLEL = { concurrency: Math.max(2, os.availableParallelism() - 2) };

let build;
before(async () => { build = await buildEngine({ name: 'current' }); });

function scene(name, run, options = {}) {
    test(name, async () => {
        const s = await Scene.start({ build, ...options });
        try {
            await run(s);
            assert.equal(await s.panics(), '');
            assert.ok(!s.result || s.result.code === 0, `the engine crashed: ${JSON.stringify(s.result)}`);
        } finally {
            await s.stop();
        }
    });
}

// Play a game in several runs of the engine.  Between them, a run that only
// restores the game and saves it again must write the same.
async function fuzzWithRestarts({ heroes, seed, env, what }) {
    const dir = await makePlayground(build);
    try {
        const save = path.join(dir, 'save', 'game');
        const logs = [path.join(dir, 'log1'), path.join(dir, 'log2')];
        const stops = [0.1, 0.4, 1].map((part) => Math.round(part * TURNS));
        for (const [i, stop] of stops.entries()) {
            const { code, problems } = await runFuzzer({
                dir, heroes, seed: seed * 100 + i, isRestored: i > 0,
                recorders: [[1, 3], [0, 2], []][i], // a save must not depend on it
                env: { ...env, NH_TESTSAVE: String(stop), NH_TESTSAVELOG: logs[0] },
            });
            assert.deepEqual({ code, problems }, { code: 0, problems: '' }, `${what}, until turn ${stop}`);
            await fs.copyFile(save, `${save}1`);
            const again = await runFuzzer({
                dir, heroes, seed, isRestored: true,
                env: { NH_TESTSAVE: '1', NH_TESTSAVELOG: logs[1] },
            });
            assert.deepEqual([again.code, again.problems], [0, '']);
            assert.deepEqual((await compareSaves(...logs)).slice(0, 10), [], `${what}, saved in turn ${stop}`);
            await fs.rename(`${save}1`, save);
        }
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
}

describe('fuzzing with restarts', PARALLEL, () => {
    for (const [what, env] of [
        ['on one level', {}],
        ['who travel, die, come and go', { NH_TESTLEVELS: 'dungeon', NH_TESTDEATHS: '1', NH_TESTAWAY: '1' }],
        ['in shops', { NH_TESTLEVELS: 'shops', NH_TESTDEATHS: '1', NH_TESTAWAY: '1' }],
        ['on the planes', { NH_TESTLEVELS: 'planes', NH_TESTAWAY: '1' }],
    ])
        for (const heroes of [1, 2, 6])
            for (let seed = 301; seed <= 300 + SEEDS; seed++)
                test(`${heroes} heroes ${what}, seed ${seed}`, () =>
                    fuzzWithRestarts({ heroes, seed, env, what }));
});

const LEVEL_TELEPORT = '\x16';
const levelOf = (s, hero) => Number(/Dlvl:(\d+)/.exec(s.screen(hero))[1]);
const turnOf = (s, hero) => Number(/T:(\d+)/.exec(s.screen(hero))[1]);
const goTo = (s, hero, level) => s.play(hero, LEVEL_TELEPORT, [[/To what level/, `${level}\n`]]);
// without the line for messages
const view = (s, hero) => s.screen(hero).split('\n').slice(1).join('\n').replace(/T:\d+/, '');

async function shown(s, hero, command) {
    s.forget();
    await s.play(hero, command, [
        [/\(\d+ of \d+\)/, (text) => (/\((\d+) of \1\)/.test(text) ? '\n' : '>')],
    ]);
    return s.heard(hero).replace(/\s+/g, ' ');
}
const inventory = async (s, hero) => /(?:Weapons|Armor) .*/.exec(await shown(s, hero, 'i'))[0];
const attributes = (s, hero) => shown(s, hero, '\x18');

describe('scenes', PARALLEL, () => {
    scene('heroes on two levels', async (s) => {
        await goTo(s, 0, 3);
        const apples = await s.wish(0, '3 uncursed apples');
        await s.pass(1);
        await s.pass(0);
        const [views, turn] = [[0, 1].map((hero) => view(s, hero)), turnOf(s, 0)];
        await s.restart();
        assert.deepEqual([0, 1].map((hero) => view(s, hero)), views);
        assert.ok(Math.abs(turnOf(s, 0) - turn) <= 1);
        assert.match(s.heard(1), /welcome back to NetHack/);
        assert.doesNotMatch(s.heard(1), /apple/);
        assert.doesNotMatch(view(s, 0), /%/);
        await s.play(0, `d${apples}`);
        // the level that Alice leaves is remembered, and the other one is there
        await goTo(s, 0, 1);
        await s.pass(1);
        assert.equal(levelOf(s, 0), 1);
        await goTo(s, 0, 3);
        assert.match(view(s, 0), /%/);
    });

    scene('what each hero knows', async (s) => {
        const wand = await s.wish(0, 'wand of digging');
        await s.play(0, '#name\n', [[/What do you want to name/, 'n'], [/What do you want to call/, wand],
                                    [/Call|What do you want to name|name/, 'xyzzy\n']]);
        await s.pass(1);
        const before = [await inventory(s, 0), await inventory(s, 1)];
        await s.restart();
        assert.deepEqual([await inventory(s, 0), await inventory(s, 1)], before);
    });

    scene('a hero who is praying', async (s) => {
        await s.play(0, '#pray\n', [[/want to pray|gods to be pleased/, 'y']]);
        // Alice can't act now, and Bob's turn has come
        await s.restart();
        s.forget();
        for (let i = 0; i < 5 && !s.left[0]; i++)
            await s.play(1, 's');
        assert.match(s.heard(0), /You feel that Tyr is|You feel a hopeful|You feel much better|You finish/i, s.heard(0));
        await s.play(0, 's');
    });

    scene('two kinds of interface', async (s) => {
        const RECORD = /^(text|message|map|menu|status|question|history): .*$/;
        // the recorder's lines are all it gets, and the terminal gets none
        const check = ({ recorder, terminal }) => {
            const lines = s.sent(recorder).split('\n').slice(0, -1);
            assert.ok(lines.some((line) => /^map: /.test(line)));
            assert.deepEqual(lines.filter((line) => !RECORD.test(line)), []);
            assert.doesNotMatch(s.sent(terminal), /(message|map|menu|status|question|history): /);
        };
        s.setAutomatic(1, true);
        const wand = await s.wish(0, 'wand of digging');
        await s.play(0, `E-xyzzy\n`, [[/Do you want to add|write in the dust|write with|What do you want to/, 'xyzzy\n'],
                                      [/--More--/, '\n']]);
        for (let i = 0; i < 5; i++)
            await s.pass(0);
        check({ recorder: 1, terminal: 0 });
        assert.match(s.screen(0), /T:\d/);
        assert.doesNotMatch(s.sent(1), /digging|xyzzy|wand/);

        await s.restart({ choices: [{ isRecorder: true }, { isRecorder: false }] });
        s.setAutomatic(0, true);
        await s.pass(1);
        check({ recorder: 0, terminal: 1 });
        // the messages that Alice's terminal remembered are now with her recorder
        assert.match(s.sent(0), /^history: .*wand/m);
        assert.doesNotMatch(s.sent(1), /digging|xyzzy|wand/);
        assert.match(s.screen(1), /Bob the .*\n.*T:\d/);
        assert.ok(wand);

        await s.restart({ choices: [{ isRecorder: false }, { isRecorder: false }] });
        await s.pass(0);
        await s.pass(1);
        assert.match(await inventory(s, 0), /wand/);
    }, { choices: [{}, { isRecorder: true }] });

    scene('a ball and chain', async (s) => {
        const scroll = await s.wish(0, 'uncursed scroll of punishment');
        await s.play(0, `r${scroll}`);
        assert.match(s.heard(0), /punished/);
        const bob = await inventory(s, 1);
        await s.restart();
        assert.match(await attributes(s, 0), /punished|chained/);
        assert.equal(await inventory(s, 1), bob);
        await goTo(s, 0, 2);
        await goTo(s, 0, 1);
        await s.pass(1);
        await s.restart({ away: [0] });
        assert.deepEqual(s.aside, { 0: true });
        await s.pass(1);
        s.setAway(0, false);
        await s.pass(1);
        await s.pass(0);
        assert.match(await attributes(s, 0), /punished|chained/);
    });

    scene('a rider', async (s) => {
        await s.play(0, '#ride\n', [[/In what direction/, (text) => ridingDirection(text)], [/mount to succeed/, 'y']]);
        assert.match(await attributes(s, 0), /riding/);
        await s.restart();
        assert.match(await attributes(s, 0), /riding/);
        s.setAway(0, true);
        for (let i = 0; i < 40 && !s.aside[0]; i++)
            await s.pass(1);
        assert.equal(s.aside[0], true);
        await s.restart({ away: [0] });
        await s.pass(1);
        s.setAway(0, false);
        await s.pass(1);
        assert.match(await attributes(s, 0), /riding/);
    }, { choices: [{ role: 'Knight', align: 'lawful', options: '!legacy,!tutorial,!tips,!autopickup,time,!safe_wait' }] });

    scene('no time passes for a hero who is set aside', async (s) => {
        await goTo(s, 0, 6);
        const candle = await s.wish(0, 'uncursed tallow candle');
        await s.play(0, `a${candle}`);
        await s.play(1, '#levelchange\n', [[/To what experience level/, '30\n']]);
        s.setAway(0, true);
        for (let i = 0; i < 40 && !s.aside[0]; i++)
            await s.pass(1);
        assert.equal(s.aside[0], true);
        const from = turnOf(s, 1);
        // the candle burns for 200 turns
        for (let i = 0; i < 600 && turnOf(s, 1) < from + 220; i++)
            await s.play(1, 'n20s');
        assert.ok(turnOf(s, 1) >= from + 220, `${from} ${turnOf(s, 1)}`);
        s.setAway(0, false);
        await s.pass(1);
        await s.pass(0);
        assert.equal(levelOf(s, 0), 6);
        assert.ok(Math.abs(turnOf(s, 0) - turnOf(s, 1)) <= 1);
        assert.match(await shown(s, 0, 'i'), /candle \(lit\)/);
    }, { choices: [{}, { options: '!legacy,!tutorial,!tips,!autopickup,pettype:none,time,!safe_wait,number_pad:1' }] });

    scene('the others hear when somebody comes back to where they are', async (s) => {
        s.setAway(1, true);
        for (let i = 0; i < 40 && !s.aside[1]; i++)
            await s.pass(0);
        const alone = view(s, 0);
        s.setAway(1, false);
        await s.pass(0);
        await s.pass(1);
        assert.equal(s.aside[1], false);
        assert.notEqual(view(s, 0), alone, 'Bob is on Alice\'s screen again');
        assert.match(s.heard(1), /You are back/);
    });

});

// where the pony is
function ridingDirection(text) {
    const rows = text.split('\n').slice(1, 22);
    const y = rows.findIndex((row) => row.includes('@'));
    const x = rows[y].indexOf('@');
    for (const [key, dx, dy] of [['y', -1, -1], ['k', 0, -1], ['u', 1, -1], ['h', -1, 0], ['l', 1, 0], ['b', -1, 1], ['j', 0, 1], ['n', 1, 1]])
        if (rows[y + dy]?.[x + dx] === 'u')
            return key;
    return '.';
}
