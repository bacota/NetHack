// What happens to the whole game, and what everybody has for themselves.

import { before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildEngine } from './lib/build.mjs';
import { canFind, goTo, sceneTest, senseMonsters, slay } from './lib/wizard.mjs';

let build;
before(async () => { build = await buildEngine({ name: 'current' }); });

const scene = (name, run, options) => sceneTest({ name, run, options, build: () => build });
const said = (s, hero) => s.heard(hero).replace(/\s+/g, ' ');

async function ask(s, hero, command) {
    s.forget();
    await s.play(hero, `${command}\n`, [[/Do you want|sort/i, 'y'], [/--More--|\(end\)/, '\n']]);
    return said(s, hero);
}

describe('shared things', { concurrency: 8 }, () => {
    scene('genocide reaches every hero', async (s) => {
        await goTo(s, 1, 4);
        await s.play(1, '\x07', [[/Create what kind/, 'peaceful killer bee\n']]);
        await senseMonsters(s, 1);
        assert.ok(await canFind(s, 1, /killer bee/), s.screen(1));
        const scroll = await s.wish(0, 'uncursed scroll of genocide');
        await s.play(0, `r${scroll}`, [[/What (?:monster|type)/, 'killer bee\n']]);
        assert.match(said(s, 0), /Wiped out all killer bees/);
        await s.pass(1);
        await senseMonsters(s, 1);
        assert.ok(!await canFind(s, 1, /killer bee/), s.screen(1));
        assert.match(await ask(s, 0, '#chronicle'), /genocide/);
        assert.doesNotMatch(await ask(s, 1, '#chronicle'), /genocide/);
        await s.restart();
        assert.match(await ask(s, 0, '#chronicle'), /genocide/);
        assert.doesNotMatch(await ask(s, 1, '#chronicle'), /genocide/);
    });

    scene('everybody counts their own kills', async (s) => {
        await goTo(s, 1, 4);
        for (const [hero, monster] of [[0, 'newt'], [1, 'jackal']]) {
            await s.play(hero, '\x07', [[/Create what kind/, `sleeping ${monster}\n`]]);
            await senseMonsters(s, hero);
            await slay(s, hero, new RegExp(monster));
        }
        const check = async () => {
            const alice = await ask(s, 0, '#vanquished');
            assert.match(alice, /newt/);
            assert.doesNotMatch(alice, /jackal/);
            const bob = await ask(s, 1, '#vanquished');
            assert.match(bob, /jackal/);
            assert.doesNotMatch(bob, /newt/);
        };
        await check();
        await s.restart();
        await check();
    });
});
