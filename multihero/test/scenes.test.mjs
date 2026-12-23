// What heroes do to each other, played by script in wizard mode.

import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { buildEngine } from './lib/build.mjs';
import { Scene } from './lib/scene.mjs';
import { goNextTo, senseMonsters } from './lib/wizard.mjs';

let build;
before(async () => { build = await buildEngine({ name: 'current' }); });

// one scene, which must not leave an entry in the paniclog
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

const until = async (what, act, isDone, limit = 60) => {
    for (let i = 0; i < limit; i++) {
        await act();
        if (isDone())
            return;
    }
    assert.fail(`never happened: ${what}`);
};

describe('heroes against each other', { concurrency: Math.max(2, os.availableParallelism() - 2) }, () => {
    scene('an attack must be confirmed', async (s) => {
        const key = await s.direction(0, 1);
        const { hp } = s.status(1);
        await s.play(0, key, [[/Really attack Bob\?/, 'n']]);
        await s.pass(0);
        assert.match(s.heard(0), /Really attack Bob\?/);
        assert.equal(s.status(1).hp, hp);
        assert.doesNotMatch(s.heard(1), /Alice/);
    });

    scene('somebody who runs into another hero stops', async (s) => {
        const key = await s.direction(0, 1);
        await s.play(0, key.toUpperCase());
        assert.match(s.heard(0), /You stop\.\s+Bob is in the way!/);
        assert.doesNotMatch(s.heard(0), /Really attack/);
        // also without a player: the others can go on
        await s.play(0, '20s');
        s.setAutomatic(0, true);
        const turn = () => Number(/T:(\d+)/.exec(s.screen(1))[1]);
        const before = turn();
        for (let i = 0; i < 5; i++)
            await s.play(1, 's');
        assert.ok(turn() >= before + 4, `turn ${before}, then ${turn()}`);
    });

    scene('nobody can ride the pony of somebody else', async (s) => {
        const pony = { name: /pony/ };
        await senseMonsters(s, 0);
        await senseMonsters(s, 1);
        const key = await goNextTo(s, 0, pony);
        assert.ok(key, s.screen(0));
        await s.play(0, `#ride\n${key}`, [[/Force the mount/, 'y']]);
        assert.match(s.heard(0), /I think .*pony would mind/);
        const own = await goNextTo(s, 1, pony);
        await s.play(1, `#ride\n${own}`, [[/Force the mount/, 'y']]);
        assert.match(s.screen(1), /[Rr]iding|Ride/);
    }, {
        choices: [{}, {
            name: 'Kay', role: 'Knight', align: 'lawful',
            options: '!legacy,!tutorial,!tips,!autopickup,time,!safe_wait',
        }],
    });

    scene('one hero kills another and gets the experience', async (s) => {
        const key = await s.direction(0, 1);
        await until('Bob dies', () => s.play(0, `F${key}`), () => 1 in s.left);
        assert.equal(s.left[1], 'died');
        assert.match(s.heard(0), /You (hit|smite) Bob/);
        assert.match(s.heard(0), /You kill Bob!/);
        assert.match(s.heard(1), /Alice hits you/);
        assert.match(s.heard(1), /You die\.\.\./);
        const log = await s.log(1);
        assert.match(log, /Bob, neutral male human Archeologist/);
        assert.match(log, /[Kk]illed by Alice the Valkyrie/);
        // what stays behind
        await s.play(0, key);
        await s.play(0, ':');
        assert.match(s.heard(0), /grave|corpse|several objects|many objects/);
        assert.equal(s.result, null, 'Alice plays on');
        assert.match(s.screen(0), /Xp:[^1]|Xp:1\/[1-9]|T:\d+/);
    });

    scene('life saving works against another hero', async (s) => {
        const amulet = await s.wish(1, 'blessed amulet of life saving');
        await s.play(1, `P${amulet}`, [[/right or left/i, 'r']]);
        const key = await s.direction(0, 1);
        await until('Bob is saved', () => s.play(0, `F${key}`), () => /medallion/.test(s.heard(1)));
        assert.ok(!(1 in s.left));
        assert.match(s.heard(0), /Bob is still alive!/);
        assert.doesNotMatch(s.heard(0), /You kill Bob/);
    });

    scene('a ray of death', async (s) => {
        const wand = await s.wish(0, 'wand of death');
        const key = await s.direction(0, 1);
        // it may also bounce back, and kill both
        await until('it hits', () => s.play(0, `z${wand}${key}`), () => 1 in s.left || 0 in s.left || s.result, 8);
        const logs = await Promise.all([0, 1].map((i) => s.log(i).catch(() => '')));
        assert.match(logs.join('\n'), /[Kk]illed by a death ray/);
        assert.match(s.heard(0) + s.heard(1), /The death ray hits you!/);
    });

    scene('death by one\'s own hand', async (s) => {
        const wand = await s.wish(1, 'wand of death');
        await s.play(1, `z${wand}.`, [[/sure|Really/, 'y']]);
        await s.pass(0);
        assert.deepEqual(s.left, { 1: 'died' });
        assert.equal(s.result, null);
    });

    scene('leaving the world by level teleport', async (s) => {
        await s.play(1, '\x16', [[/what level/, '-10\n']]);
        await s.pass(0);
        assert.deepEqual(s.left, { 1: 'died' });
        assert.match(await s.log(1), /heaven|beyond the confines/);
        // they didn't change the level of the others
        assert.match(s.screen(0), /Dlvl:1 /);
        await s.pass(0);
        assert.equal(s.result, null);
    });

    for (const [wand, pattern, role = 'Archeologist'] of [
        ['striking', /The wand hits you!|The wand misses you/],
        ['slow monster', /slow down/, 'Samurai'],
        ['teleportation', /./],
        ['polymorph', /You turn into|You feel (?:like )?a new|new (?:man|woman)|Your new form/i],
        ['cancellation', /./],
        ['make invisible', /see yourself|see right through|invisible|transparent/i],
        ['speed monster', /moving (?:much )?faster/],
        ['sleep', /sleep/i],
        ['cold', /bolt of cold|cold/i],
        ['opening', /./],
        ['undead turning', /./],
    ])
        scene(`a wand of ${wand}`, async (s) => {
            const letter = await s.wish(0, `wand of ${wand}`);
            const key = await s.direction(0, 1);
            s.forget();
            for (let i = 0; i < 3 && !(1 in s.left) && !(0 in s.left); i++) {
                await s.play(0, `z${letter}${key}`);
                if (pattern.test(s.heard(1)))
                    break;
            }
            assert.match(s.heard(1), pattern);
        }, { choices: [{}, { role, align: role === 'Samurai' ? 'lawful' : 'neutral' }] });

    scene('probing shows what another hero has', async (s) => {
        const letter = await s.wish(0, 'wand of probing');
        const key = await s.direction(0, 1);
        s.forget();
        await s.play(0, `z${letter}${key}`);
        assert.match(s.heard(0), /bullwhip/);
        await s.play(1, 'i');
        assert.match(s.heard(1), /bullwhip/, 'they still have it');
    });

    scene('a potion thrown at another hero', async (s) => {
        const key = await s.direction(0, 1);
        const potions = await s.wish(0, '5 potions of sleeping');
        await until('it hits', () => s.play(0, `t${potions}${key}`), () => /crashes on your head/.test(s.heard(1)), 5);
        assert.match(s.heard(0), /crashes on Bob/);
    });

    scene('missiles', async (s) => {
        const key = await s.direction(0, 1);
        const daggers = await s.wish(0, '7 daggers');
        await until('one hits', () => s.play(0, `t${daggers}${key}`), () => /hits you/.test(s.heard(1)), 7);
    });

    scene('an explosion between heroes', async (s) => {
        const key = await s.direction(0, 1);
        const scroll = await s.wish(0, 'scroll of fire');
        assert.ok(key);
        s.forget();
        await s.play(0, `r${scroll}`);
        assert.match(s.heard(1), /You are caught in the tower of flame!/);
    });

    scene('genocide of another hero\'s role', async (s) => {
        const scroll = await s.wish(0, 'blessed scroll of genocide');
        await s.play(0, `r${scroll}`, [[/What class of monsters/, '@\n']]);
        assert.ok(s.result || 1 in s.left || 0 in s.left);
    });

    scene('quitting is for one hero only', async (s) => {
        await s.play(1, '#quit\n', [[/Really quit/, 'y'], [/Dump core|core dump/i, 'n']]);
        await s.pass(0);
        assert.equal(s.left[1], 'quit');
        await s.pass(0);
        assert.equal(s.result, null);
    });

    scene('three heroes: the survivors still take turns', async (s) => {
        await s.play(1, '#quit\n', [[/Really quit/, 'y'], [/Dump core|core dump/i, 'n']]);
        await s.pass(0);
        assert.deepEqual(s.left, { 1: 'quit' });
        for (let i = 0; i < 3; i++) {
            await s.pass(0);
            await s.pass(2);
        }
        assert.match(s.screen(2), /Carol/);
    }, { heroes: 3 });
});
