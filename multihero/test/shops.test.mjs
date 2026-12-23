// Shops with several customers.

import fs from 'node:fs/promises';
import path from 'node:path';
import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEngine } from './lib/build.mjs';
import { TELEPORT, goTo, sceneTest, senseMonsters, slay } from './lib/wizard.mjs';

let build;
before(async () => { build = await buildEngine({ name: 'current' }); });

const scene = (name, run, options) => sceneTest({ name, run, options, build: () => build });

const LEVEL = 3;
// nothing but a shop, with the shopkeeper's square in front of the door
const SHOP = `
des.level_init({ style = "solidfill", fg = " " });
des.level_flags("mazelevel");
des.map([[
----------------
|.......|......|
|.......+......|
|.......|......|
----------------
]]);
des.region(selection.area(00,00,15,04), "lit");
des.region({ region = {01,01,07,03}, type = "scroll shop", filled = 1 });
des.door("open", 08, 02);
des.stair("up", 13, 01);
des.stair("down", 13, 03);
`;
const DOOR = [8, 2];
const SHOPKEEPER = /peaceful (?!Alice|Bob|Carol)/;

// the heroes meet on a level with a shop
async function makeShop(s, heroes) {
    await fs.writeFile(path.join(s.dir, 'shop.lua'), SHOP);
    await goTo(s, 0, LEVEL);
    await s.play(0, '#wizloaddes\n', [[/Load which/, 'shop.lua\n']]);
    for (const hero of heroes) {
        if (hero)
            await goTo(s, hero, LEVEL);
        await s.play(hero, '\x17', [[/For what do you wish/, '2000 gold pieces\n']]);
    }
}

// the top left corner of the map on the screen
function corner(s, hero) {
    const rows = s.screen(hero).split('\n');
    const y = rows.findIndex((row) => row.includes('----------------'));
    return { x: rows[y].indexOf('-'), y };
}

// teleport to a place on the map of the shop
async function moveTo(s, hero, [x, y]) {
    await s.play(hero, '\x06');
    const at = corner(s, hero);
    let isThere = false;
    await s.play(hero, TELEPORT, [
        [/--More--/, '\n'],
        [/teleported\?|./s, () => {
            const cursor = s.cursor(hero);
            const dx = at.x + x - cursor.x;
            const dy = at.y + y - cursor.y;
            isThere = !dx && !dy;
            return isThere ? '.' : (dx > 0 ? 'l' : dx < 0 ? 'h' : '').repeat(Math.abs(dx))
                + (dy > 0 ? 'j' : dy < 0 ? 'k' : '').repeat(Math.abs(dy)) + '.';
        }],
    ]);
    const now = await s.position(hero);
    assert.deepEqual({ x: now.x - at.x, y: now.y - at.y }, { x, y }, s.screen(hero));
}

// the letter of something unpaid in the inventory
async function letterOfUnpaid(s, hero) {
    s.forget();
    await s.play(hero, 'i');
    return /(\w) - [^-]*?\(unpaid/.exec(said(s, hero))?.[1];
}

const said = (s, hero) => s.heard(hero).replace(/\s+/g, ' ');

// take what is for sale on a square of the shop; returns its price
async function take(s, hero, place) {
    await moveTo(s, hero, place);
    s.forget();
    await s.play(hero, ',', [[/Pick up what/, ',\n']]);
    const price = Number(/(?:only|scum;|cost you|for) (\d+) zorkmid/.exec(said(s, hero))?.[1]
        ?? /(\d+) zorkmid/.exec(said(s, hero))?.[1]);
    assert.ok(price > 0, `no price\n${said(s, hero)}\n${s.screen(hero)}`);
    return price;
}

async function debt(s, hero) {
    s.forget();
    await s.play(hero, '$');
    const owed = /You owe .*? (\d+) zorkmid/.exec(said(s, hero));
    assert.ok(owed || /don't owe|have no credit or debt|wallet contains/.test(said(s, hero)), said(s, hero) + s.screen(hero));
    return Number(owed?.[1] ?? 0);
}

describe('shops', { concurrency: 8 }, () => {
    scene('everybody has their own bill', async (s) => {
        await makeShop(s, [0, 1]);
        const alice = await take(s, 0, [2, 1]);
        const bob = await take(s, 1, [4, 3]) + await take(s, 1, [2, 3]);
        assert.equal(await debt(s, 0), alice);
        assert.equal(await debt(s, 1), bob);
        await s.restart();
        assert.equal(await debt(s, 1), bob);
        assert.equal(await debt(s, 0), alice);
        await s.play(0, 'p', [[/Pay\?|Itemized billing\?/, 'y'], [/Pay for which/, ',\n']]);
        assert.equal(await debt(s, 0), 0);
        assert.equal(await debt(s, 1), bob);
    });

    scene('what one hero takes from another stays on the bill', async (s) => {
        await makeShop(s, [0, 1]);
        const alice = await take(s, 0, [2, 1]);
        // the doorway isn't part of the shop, but she hasn't left it yet
        await moveTo(s, 0, DOOR);
        await s.play(0, 'd', [[/What do you want to drop/, await letterOfUnpaid(s, 0)]]);
        await moveTo(s, 0, [2, 1]);
        assert.equal(await debt(s, 0), alice);
        await moveTo(s, 1, DOOR);
        s.forget();
        await s.play(1, ':');
        assert.match(said(s, 1), /unpaid/);
        s.forget();
        await s.play(1, ',');
        assert.match(said(s, 0), /still on your bill/);
        assert.equal(await debt(s, 0), alice);
        assert.equal(await debt(s, 1), 0);
        await moveTo(s, 1, [11, 1]);
        assert.doesNotMatch(said(s, 1), /stole|without paying/);
        await s.play(0, 'p', [[/Pay\?|Itemized billing\?/, 'y'], [/Pay for which/, ',\n']]);
        assert.equal(await debt(s, 0), 0);
    });

    scene('a thief and an honest customer', async (s) => {
        await makeShop(s, [0, 1]);
        await take(s, 0, [2, 1]);
        const bob = await take(s, 1, [4, 3]);
        s.forget();
        await moveTo(s, 0, [11, 1]);
        assert.match(said(s, 0), /You stole \d+ zorkmids? worth/);
        assert.doesNotMatch(said(s, 1), /You stole/);
        assert.equal(await debt(s, 0), 0);
        // an angry shopkeeper asks for a third more, of everybody
        assert.equal(await debt(s, 1), bob + Math.floor((bob + 2) / 3));
    });

    scene('the shopkeeper dies', async (s) => {
        await makeShop(s, [0, 1, 2]);
        for (const [hero, place] of [[0, [2, 1]], [1, [4, 3]], [2, [6, 1]]])
            await take(s, hero, place);
        // one of them is set aside
        await s.restart({ away: [2] });
        assert.deepEqual(s.aside, { 2: true });
        await senseMonsters(s, 0);
        await slay(s, 0, SHOPKEEPER);
        for (const hero of [0, 1])
            assert.ok(!await letterOfUnpaid(s, hero), s.screen(hero));
        s.setAway(2, false);
        await s.pass(0);
        await s.pass(2);
        assert.ok(!await letterOfUnpaid(s, 2), s.screen(2));
        assert.match(said(s, 2), /Coins|Weapons/);
    }, { heroes: 3 });

    scene('used up things', async (s) => {
        await makeShop(s, [0, 1]);
        const alice = await take(s, 0, [2, 1]);
        const bob = await take(s, 1, [4, 3]);
        for (const hero of [0, 1])
            await s.play(hero, 'r', [
                [/What do you want to read/, await letterOfUnpaid(s, hero)],
                [/--More--/, '\n'], [/./s, '\x1b'],
            ]);
        assert.ok(await debt(s, 0) >= alice);
        assert.ok(await debt(s, 1) >= bob);
        await s.restart();
        // when one has paid, the other's things are still there
        await s.play(0, 'p', [[/Pay\?|Itemized billing\?/, 'y'], [/Pay for which/, ',\n']]);
        assert.equal(await debt(s, 0), 0);
        assert.ok(await debt(s, 1) >= bob);
        s.forget();
        await s.play(1, 'Ix\n');
        assert.match(said(s, 1), /Total/);
    });
});
