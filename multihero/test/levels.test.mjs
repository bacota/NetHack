// Heroes on different levels, played by script in wizard mode.

import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { buildEngine } from './lib/build.mjs';
import { Scene } from './lib/scene.mjs';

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

const OPTIONS = '!legacy,!tutorial,!tips,!autopickup,time,!splash_screen,!safe_wait';
const LEVEL_TELEPORT = '\x16';
const TELEPORT = '\x14';
const SHOW_MAP = '\x06';

const levelOf = (s, hero) => Number(/Dlvl:(\d+)/.exec(s.screen(hero))[1]);
const turnOf = (s, hero) => Number(/T:(\d+)/.exec(s.screen(hero))[1]);
// only the map, without messages and status
const mapOf = (s, hero) => s.screen(hero).split('\n').slice(1, 22).join('\n');

async function goTo(s, hero, level) {
    await s.play(hero, LEVEL_TELEPORT, [[/To what level/, `${level}\n`]]);
    assert.equal(levelOf(s, hero), level, s.screen(hero));
}

// go to a level by its name in the menu
async function goToNamed(s, hero, name) {
    const choose = (text) => new RegExp(`(\\w) - (?:\\W|\\d)*${name}:`).exec(text)?.[1] ?? '>';
    await s.play(hero, LEVEL_TELEPORT, [
        [/To what level/, '?\n'],
        [/\(\d+ of \d+\)|\(end\)/, (text) => (/ - /.test(text) ? choose(text) : '\n')],
        [/Die\?|teleport to a cursed/, 'n'],
    ]);
}

// teleport to the stairs down
async function toStairs(s, hero) {
    await s.play(hero, SHOW_MAP);
    await s.play(hero, TELEPORT, [[/teleported\?|For instructions/, '>.']]);
    s.forget();
    await s.play(hero, ':');
    assert.match(s.heard(hero), /staircase down/, s.screen(hero));
}

// is a character on the map next to a hero?
async function isNextTo(s, hero, char) {
    const { x, y } = await s.position(hero);
    const rows = s.screen(hero).split('\n').slice(y - 1, y + 2);
    return rows.some((row) => row.slice(x - 1, x + 2).includes(char));
}

describe('heroes on different levels', { concurrency: Math.max(2, os.availableParallelism() - 2) }, () => {
    scene('each sees their own level, in the same turn', async (s) => {
        const before = mapOf(s, 1);
        await goTo(s, 0, 2);
        await s.pass(0);
        await s.pass(1);
        assert.equal(levelOf(s, 1), 1);
        assert.notEqual(mapOf(s, 1), before, 'Alice is gone from Bob\'s screen');
        s.forget();
        for (let i = 0; i < 30; i++)
            await s.pass(i % 2);
        assert.doesNotMatch(s.heard(1), /Alice/);
        assert.doesNotMatch(s.heard(0), /Bob/);
        assert.ok(Math.abs(turnOf(s, 0) - turnOf(s, 1)) <= 1, `${turnOf(s, 0)} ${turnOf(s, 1)}`);
    });

    scene('they meet again', async (s) => {
        await toStairs(s, 0);
        await s.play(0, '>');
        assert.equal(levelOf(s, 0), 2);
        await toStairs(s, 1);
        await s.play(1, '>');
        assert.equal(levelOf(s, 1), 2);
        // Bob had to make way for Alice, who is on the stairs
        const key = await s.direction(1, 0);
        await s.play(1, key, [[/Really attack Alice\?/, 'n']]);
        assert.match(s.heard(1), /Really attack Alice\?/);
    });

    scene('each remembers only what they have seen', async (s) => {
        await goTo(s, 0, 4);
        await s.play(0, SHOW_MAP);
        const known = mapOf(s, 0).replace(/[^|.#-]/g, '').length;
        await goTo(s, 1, 4);
        const seen = mapOf(s, 1).replace(/[^|.#-]/g, '').length;
        assert.ok(seen < known, `${seen} of ${known}`);
        await goTo(s, 0, 2);
        await goTo(s, 0, 4);
        assert.ok(mapOf(s, 0).replace(/[^|.#-]/g, '').length >= known - 20, 'Alice still knows it');
    });

    scene('what one drops down the stairs reaches the other', async (s) => {
        const daggers = await s.wish(0, '9 daggers');
        await toStairs(s, 1);
        await s.play(1, '>');
        assert.equal(levelOf(s, 1), 2);
        await toStairs(s, 0);
        // each has one chance in three
        for (let i = 0; !/fall/.test(s.heard(0)); i++) {
            assert.ok(i < 9, `no dagger falls\n${s.screen(0)}`);
            s.forget();
            await s.play(0, `t${daggers}>`, [[/throw/, '1']]);
        }
        await s.pass(1);
        await s.pass(1);
        s.forget();
        await s.play(1, ':');
        assert.match(s.heard(1), /dagger/, s.screen(1));
    });

    scene('a pet follows its owner only', async (s) => {
        for (let i = 0; !await isNextTo(s, 1, 'd'); i++) {
            assert.ok(i < 200, 'the dog never comes to Bob');
            await s.pass(1);
        }
        await goTo(s, 1, 3);
        assert.ok(!await isNextTo(s, 1, 'd'), s.screen(1));
        for (let i = 0; !await isNextTo(s, 0, 'd'); i++) {
            assert.ok(i < 200, 'the dog never comes to Alice');
            await s.pass(0);
        }
        await goTo(s, 0, 4);
        assert.ok(await isNextTo(s, 0, 'd'), s.screen(0));
    }, { choices: [{ options: `${OPTIONS},pettype:dog` }] });

    scene('one leaves the game while the other is elsewhere', async (s) => {
        await goTo(s, 0, 3);
        await s.play(0, '#quit\n', [[/Really quit/, 'y'], [/Dump core|core dump/i, 'n']]);
        assert.equal(s.left[0], 'quit');
        for (let i = 0; i < 5; i++)
            await s.pass(1);
        assert.equal(levelOf(s, 1), 1);
        await goTo(s, 1, 3); // the level is still there
        assert.equal(s.result, null);
    });

    scene('a trap door takes one of them', async (s) => {
        await s.play(1, '\x17', [[/For what do you wish/, 'trap door\n']]);
        // it is only noticed by stepping on it, and may be escaped then
        for (let i = 0; levelOf(s, 1) === 1; i++) {
            assert.ok(i < 10, s.screen(1));
            await s.play(1, i % 2 ? 'h' : 'l');
        }
        assert.ok(levelOf(s, 1) > 1);
        await s.pass(0);
        assert.equal(levelOf(s, 0), 1);
        await s.play(0, SHOW_MAP);
        await s.pass(1);
    });

    scene('both know the map of Sokoban', async (s) => {
        for (const hero of [0, 1]) {
            await goToNamed(s, hero, 'soko4');
            assert.ok(mapOf(s, hero).split('0').length > 5, s.screen(hero));
        }
    }, { choices: [0, 1].map(() => ({ options: `${OPTIONS},pettype:none,boulder:0` })) });

    scene('one after the other on the Planes', async (s) => {
        for (const hero of [0, 1]) {
            // whoever gets it is granted another wish
            const wishes = ['Amulet of Yendor\n', 'blessed +3 gray dragon scale mail\n'];
            await s.play(hero, '\x17', [[/For what do you wish/, () => wishes.shift()]]);
            await s.pass(hero);
        }
        await goToNamed(s, 0, 'water');
        assert.match(s.screen(0), /Water|Plane/i);
        for (let i = 0; i < 10; i++)
            await s.pass(i % 2);
        // the dungeon is still there for Bob
        assert.equal(levelOf(s, 1), 1);
        await goTo(s, 1, 3);
        await goTo(s, 1, 1);
        // now it isn't needed any more
        await goToNamed(s, 1, 'water');
        assert.match(s.screen(1), /Water|Plane/i);
        for (let i = 0; i < 40 && !s.result; i++)
            await s.play(i % 2, 's');
    });

    scene('one hero on the Rogue level', async (s) => {
        await s.play(0, '#wizwhere\n');
        const [, depth] = /rogue\W+(?:level )?(\d+)/i.exec(s.heard(0)) ?? [];
        assert.ok(depth, s.heard(0));
        await s.pass(1);
        const before = mapOf(s, 1).split('\n').filter((row) => /[|-]/.test(row)).length;
        await goTo(s, 0, Number(depth));
        assert.match(s.heard(0), /older, more primitive world/);
        await s.pass(1);
        assert.doesNotMatch(s.heard(1), /primitive/);
        assert.equal(mapOf(s, 1).split('\n').filter((row) => /[|-]/.test(row)).length, before);
        // the stairs are a % there, and only there
        await s.play(0, SHOW_MAP);
        await s.play(1, SHOW_MAP);
        assert.match(mapOf(s, 0), /%/);
        assert.doesNotMatch(mapOf(s, 0), /[<>]/);
        assert.match(mapOf(s, 1), />/);
        // the second one gets the same message
        await goTo(s, 1, Number(depth));
        assert.match(s.heard(1), /older, more primitive world/);
    });
});
