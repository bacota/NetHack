// A quest for every role in the game.

import os from 'node:os';
import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEngine } from './lib/build.mjs';
import { Scene } from './lib/scene.mjs';
import {
    SHOW_MAP, TELEPORT, dungeon, goNextTo, goTo, goToNamed, levelOf, sceneTest, senseMonsters, slay,
} from './lib/wizard.mjs';

const GAMES = Number(process.env.NH_TESTGAMES ?? 200);
const PARALLEL = { concurrency: Math.max(2, os.availableParallelism() - 2) };

let build;
before(async () => { build = await buildEngine({ name: 'current' }); });

const scene = (name, run, options) => sceneTest({ name, run, options, build: () => build });

const role = (name, align) => ({ role: name, race: 'human', gender: 'female', align });
const ROLES = [
    role('Archeologist', 'neutral'), role('Barbarian', 'chaotic'), role('Caveman', 'lawful'),
    role('Healer', 'neutral'), role('Knight', 'lawful'), role('Monk', 'chaotic'),
    role('Priest', 'neutral'), role('Rogue', 'chaotic'), role('Ranger', 'neutral'),
    role('Samurai', 'lawful'), role('Tourist', 'neutral'), role('Valkyrie', 'neutral'),
    role('Wizard', 'chaotic'),
];
const SAMURAI = role('Samurai', 'lawful');

const isHome = (s, hero) => /Home \d/.test(s.screen(hero));

// experience level 14 is what a leader asks for
async function makeWorthy(s, hero, level = 14) {
    await s.play(hero, '#levelchange\n', [[/To what experience/, `${level}\n`]]);
}

// talk to somebody until they have given an answer
async function chatWith(s, hero, name, answer) {
    await senseMonsters(s, hero);
    const heard = () => s.heard(hero).replace(/\s+/g, ' ');
    s.forget();
    for (let i = 0; i < 3; i++) {       // they walk about
        const key = await goNextTo(s, hero, { name });
        if (!answer.test(heard()))
            await s.play(hero, '#chat\n', [[/Talk to whom/, key ?? '.'], [/adjust\?/, 'y']]);
        if (answer.test(heard()))
            return;
    }
    throw new Error(`${name} hasn't said ${answer}\n${heard()}\n${s.screen(hero)}`);
}

async function toStairsDown(s, hero) {
    await s.play(hero, SHOW_MAP);
    await s.play(hero, TELEPORT, [[/Override\?/, 'y'], [/teleported\?|For instructions/, '>.']]);
}

describe('quests', PARALLEL, () => {
    test(`six roles in ${GAMES} games`, async () => {
        const seeds = Array.from({ length: GAMES }, (_, i) => 2000 + i);
        const check = async (seed) => {
            const choices = Array.from({ length: 6 }, (_, i) => ROLES[(seed * 5 + i * (1 + seed % 2)) % ROLES.length]);
            const s = await Scene.start({ build, heroes: 6, seed, choices });
            try {
                const { text, quests } = await dungeon(s);
                const what = `seed ${seed}: ${text}`;
                assert.equal(new Set(Object.values(quests)).size, 6, what);
                assert.deepEqual(Object.keys(quests).sort(), choices.map((choice, i) =>
                    (i ? `The ${choice.role} Quest` : 'The Quest')).sort(), what);
                const medusa = Number(/medusa: (\d+)/.exec(text)[1]);
                assert.ok(Object.values(quests).every((level) => level > 10 && level < medusa), what);
                const files = [...text.matchAll(/(\w{3})-(strt|loca|goal): \d+/g)].map(([name]) => name);
                assert.equal(new Set(files).size, 18, what);
                assert.equal(await s.panics(), '', what);
                assert.equal(s.result, null, what);
                // they are all in one place
                await s.play(0, SHOW_MAP);
                assert.ok(areConnected(s.screen(0)), `seed ${seed}\n${s.screen(0)}`);
            } finally {
                await s.stop();
            }
        };
        await Promise.all(Array.from({ length: os.availableParallelism() }, async () => {
            while (seeds.length)
                await check(seeds.pop());
        }));
    });

    scene('everybody is called to their own', async (s) => {
        const { quests } = await dungeon(s);
        const samurai = quests['The Samurai Quest'];
        await goTo(s, 0, samurai);
        await s.pass(1);
        assert.doesNotMatch(s.heard(0), /telepathic/);
        await makeWorthy(s, 2);
        await goTo(s, 2, samurai);
        assert.match(s.heard(2), /telepathic message from Lord Sato/);
        await s.pass(0);
        assert.doesNotMatch(s.heard(0), /telepathic/);
        await s.play(2, SHOW_MAP);
        s.forget();
        await s.play(2, await goNextTo(s, 2, { name: /magic portal/, select: '^' }), [[/Really step/, 'y']]);
        assert.match(s.heard(2), /Castle of the Taro Clan/);
        s.forget();
        await s.play(2, '#overview\n');
        assert.match(s.heard(2), /Samurai Quest/);
        assert.doesNotMatch(s.heard(2), /The Quest:/);
    }, { heroes: 3 });

    scene('a visitor', async (s) => {
        await makeWorthy(s, 0);
        await goToNamed(s, 0, 'Sam-strt');
        assert.match(s.heard(0), /somebody else is expected here/);
        assert.doesNotMatch(s.heard(0), /Taro Clan/);
        await chatWith(s, 0, /Lord Sato/, /It is a Samurai that I am waiting for/);
        assert.ok(isHome(s, 0));
        // the way down is closed to them
        await toStairsDown(s, 0);
        s.forget();
        await s.play(0, '>');
        assert.match(s.heard(0), /mysterious force prevents you from descending/);
        assert.equal(levelOf(s, 0), 1);
    }, { heroes: 3 });

    scene('two heroes of one role', async (s) => {
        await makeWorthy(s, 0);
        await makeWorthy(s, 1, 13);
        await makeWorthy(s, 2);
        for (const hero of [0, 1])
            await goToNamed(s, hero, 'Sam-strt');
        await chatWith(s, 1, /Lord Sato/, /Go and seek out teachers/);
        // only the one who isn't ready is sent away
        await s.pass(0);
        assert.ok(!isHome(s, 1), s.screen(1));
        assert.ok(isHome(s, 0), s.screen(0));
        await chatWith(s, 0, /Lord Sato/, /indeed you are ready/);

        // the leader knows them apart after a restart as well
        await s.restart();
        await toStairsDown(s, 0);
        await s.play(0, '>');
        assert.equal(levelOf(s, 0), 2, s.screen(0));
        await goToNamed(s, 1, 'Sam-strt');
        await toStairsDown(s, 1);
        await s.play(1, '>');
        assert.equal(levelOf(s, 1), 1, s.screen(1));

        // the nemesis is everybody's, but not the visitor's
        await goToNamed(s, 1, 'oracle'); // Bob can't get there from Home 1
        for (const hero of [0, 1, 2]) {
            await goToNamed(s, hero, 'Sam-goal');
            assert.match(s.screen(hero), /Home 6/);
        }
        await senseMonsters(s, 0);
        s.forget();
        await slay(s, 0, /Ashikaga Takauji/);
        await s.pass(0);
        assert.match(s.heard(0), /wounds are mortal/);
        assert.match(s.heard(1), /wounds are mortal/);
        assert.doesNotMatch(s.heard(2), /wounds are mortal/);
    }, { heroes: 3, choices: [SAMURAI, SAMURAI, role('Healer', 'neutral')] });

    scene('a leader who is killed', async (s) => {
        for (const hero of [0, 1])
            await makeWorthy(s, hero, 13);
        await goToNamed(s, 0, 'Sam-strt');
        await senseMonsters(s, 0);
        s.forget();
        await slay(s, 0, /Lord Sato/);
        assert.match(s.heard(0), /murderer|hear the shrieks|You (?:feel|have a)/i);
        // the way is open to both now
        await goToNamed(s, 1, 'Sam-strt');
        for (const hero of [0, 1]) {
            await toStairsDown(s, hero);
            await s.play(hero, '>');
            assert.equal(levelOf(s, hero), 2, s.screen(hero));
        }
    }, { heroes: 2, choices: [SAMURAI, SAMURAI] });

    // he leads the Rogues, and is the nemesis of the Tourists
    scene('the Master of Thieves', async (s) => {
        const THIEF = /Master of Thieves/;
        for (const hero of [0, 1])
            await makeWorthy(s, hero);
        await goToNamed(s, 0, 'Tou-goal');
        await senseMonsters(s, 0);
        await goToNamed(s, 1, 'Rog-strt');
        await chatWith(s, 1, THIEF, /look who it is boys/);
        await s.restart();
        await chatWith(s, 1, THIEF, /./);
        s.forget();
        await slay(s, 0, THIEF);
        assert.match(s.heard(0), /My guys will come after you/);
        await s.pass(1);
        assert.doesNotMatch(s.heard(1), /murderer/);
        // the leader is alive, and still a leader
        await chatWith(s, 1, THIEF, /./);
        assert.match(s.screen(1), /Home 1/);
    }, { heroes: 2, choices: [role('Tourist', 'neutral'), role('Rogue', 'chaotic')] });
});

// are all heroes on the map in one part of it?
function areConnected(screen) {
    const rows = screen.split('\n').slice(1, 22);
    const isOpen = (x, y) => /[^ |-]/.test(rows[y]?.[x] ?? ' ');
    const heroes = rows.flatMap((row, y) => [...row.matchAll(/@/g)].map(({ index }) => [index, y]));
    const found = new Set([String(heroes[0])]);
    const queue = [heroes[0]];
    for (const [x, y] of queue)
        for (let dx = -1; dx <= 1; dx++)
            for (let dy = -1; dy <= 1; dy++) {
                const next = [x + dx, y + dy];
                if (!found.has(String(next)) && isOpen(...next)) {
                    found.add(String(next));
                    queue.push(next);
                }
            }
    return heroes.every((hero) => found.has(String(hero)));
}
