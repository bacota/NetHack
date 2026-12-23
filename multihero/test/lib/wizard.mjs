// What scripted heroes in wizard mode do in several tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEYS, Scene } from './scene.mjs';

// a test with one scene, which must not leave an entry in the paniclog;
// build: returns the engine to use, once it is known
export function sceneTest({ name, run, options = {}, build }) {
    test(name, async () => {
        const s = await Scene.start({ build: build(), ...options });
        try {
            await run(s).catch((err) => {
                // a crash explains whatever has gone wrong after it
                throw s.result?.code === 0 || !s.result ? err
                    : new Error(`the engine crashed: ${s.result.signal}\n${s.result.log}`, { cause: err });
            });
            assert.equal(await s.panics(), '');
            assert.ok(!s.result || s.result.code === 0, `the engine crashed: ${JSON.stringify(s.result)}`);
        } finally {
            await s.stop();
        }
    });
}

export const OPTIONS = '!legacy,!tutorial,!tips,!autopickup,time,!safe_wait';
export const LEVEL_TELEPORT = '\x16';
export const TELEPORT = '\x14';
export const SHOW_MAP = '\x06';

export const levelOf = (s, hero) => Number(/(?:Dlvl|Home|Fort Ludios|End Game)[: ]?(\d+)?/.exec(s.screen(hero))?.[1]);
export const turnOf = (s, hero) => Number(/T:(\d+)/.exec(s.screen(hero))[1]);
// only the map, without messages and status
export const mapOf = (s, hero) => s.screen(hero).split('\n').slice(1, 22).join('\n');

export async function goTo(s, hero, level) {
    await s.play(hero, LEVEL_TELEPORT, [[/To what level/, `${level}\n`]]);
    assert.equal(levelOf(s, hero), level, s.screen(hero));
}

// go to a level by its name in the menu
export async function goToNamed(s, hero, name) {
    const choose = (text) => new RegExp(`(\\w) - (?:\\W|\\d)*${name}:`).exec(text)?.[1] ?? '>';
    await s.play(hero, LEVEL_TELEPORT, [
        [/To what level/, '?\n'],
        [/\(\d+ of \d+\)|\(end\)/, (text) => (/ - /.test(text) ? choose(text) : '\n')],
        [/Die\?|teleport to a cursed/, 'n'],
    ]);
}

// teleport to the stairs down
export async function toStairs(s, hero) {
    await s.play(hero, SHOW_MAP);
    await s.play(hero, TELEPORT, [[/teleported\?|For instructions/, '>.']]);
    s.forget();
    await s.play(hero, ':');
    assert.match(s.heard(hero), /staircase down/, s.screen(hero));
}

// from the overview of the dungeon: levels of the portals to the quests, by
// the names of the quests
export async function dungeon(s) {
    s.forget();
    await s.play(0, '#wizwhere\n');
    const text = s.heard(0).replace(/--More--/g, ' ').replace(/\s+/g, ' ');
    return {
        text,
        quests: Object.fromEntries([...text.matchAll(/Portal to (The (?:\w+ )?Quest): (\d+)/g)]
            .map(([, name, level]) => [name, Number(level)])),
    };
}

// see all monsters from now on
export async function senseMonsters(s, hero) {
    await s.play(hero, '#wizintrinsic\n', [
        [/\(\d+ of \d+\)|\(end\)/, (text) => {
            const letter = /(\w) - (?:\W|\d)*monster detection/.exec(text)?.[1];
            return letter ? `${letter}\n` : '>';
        }],
    ]);
}

// the key for the direction to a monster (or anything else that getpos can
// describe), if it is beside the hero; takes no time
async function directionTo(s, hero, { name, select }) {
    let n = 0;
    let target;
    await s.play(hero, ';', [
        [/--More--/, '\n'],
        [/./s, (text) => {
            if (name.test(text.split('\n')[0])) {
                target = s.cursor(hero);
                return '\x1b';
            }
            return ++n > 300 ? '\x1b' : select;
        }],
    ]);
    const { x, y } = await s.position(hero);
    return target && KEYS[`${target.x - x},${target.y - y}`];
}

// teleport next to somebody or something; returns the key for the direction
// to it, or undefined if there is no room
export async function goNextTo(s, hero, { name, select = 'm' }) {
    for (const side of 'hlkjyubn') {
        let n = 0;
        let isFound = false;
        await s.play(hero, TELEPORT, [
            [/--More--/, '\n'],
            [/Override\?|prevents you|Do you want to/, 'y'],
            [/./s, (text) => {
                if (isFound)
                    return '.';
                if (name.test(text.split('\n')[0])) {
                    isFound = true;
                    return side;
                }
                if (++n > 300)
                    throw new Error(`no ${name}\n${text}`);
                return select;
            }],
        ]);
        const key = await directionTo(s, hero, { name, select });
        if (key)
            return key;
    }
}

// slay a monster by its name, from afar
export async function slay(s, hero, name) {
    let n = 0;
    await s.play(hero, '#wizkill\n', [
        [/--More--/, '\n'],
        [/Next monster/, '\x1b'],
        [/Pick first monster|./s, (text) => {
            if (name.test(text.split('\n')[0]))
                return '.';
            if (++n > 300)
                throw new Error(`no ${name}\n${text}`);
            return 'm';
        }],
    ]);
}

// can a hero who senses monsters find one by its name?
export async function canFind(s, hero, name) {
    let n = 0;
    let isFound = false;
    await s.play(hero, '#wizkill\n', [[/./s, (text) => {
        isFound ||= name.test(text.split('\n')[0]);
        return isFound || ++n > 60 ? '\x1b' : 'm';
    }]]);
    return isFound;
}
