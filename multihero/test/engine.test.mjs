// The engine's side of server mode (sys/unix/herosrv.c), without a server.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../server/engine.mjs';
import { checkChoice, completeChoice, loadRoles } from '../server/roles.mjs';
import { buildEngine } from './lib/build.mjs';
import { makePlayground } from './lib/trace.mjs';

let build;
let dir;

before(async () => {
    build = await buildEngine({ name: 'current' });
    dir = await makePlayground(build);
});
after(() => fs.rm(dir, { recursive: true, force: true }));

test('questions to a hero played automatically are cancelled', async () => {
    let onWaiting = () => {};
    const engine = await Engine.start({
        dir,
        heroes: [{
            name: 'Alice', role: 'Valkyrie', race: 'human', gender: 'female', align: 'neutral',
            options: '!legacy,!tutorial,pettype:none', rows: 24, cols: 80,
        }],
        env: { NH_TESTSEED: '3' },
        handlers: { output() {}, control(message) { onWaiting(message); } },
    });
    // do something, and get the message when the engine waits again
    const waitsAfter = (act) => new Promise((resolve) => {
        onWaiting = resolve;
        act();
    });
    let message = await waitsAfter(() => {});
    while (message.at !== 'command')    // --More--
        message = await waitsAfter(() => engine.input(0, '\n'));
    message = await waitsAfter(() => engine.input(0, 'd'));
    assert.equal(message.at, 'prompt');
    // it cancels the question; then the game waits, because without anybody
    // to wait for the hero would starve in a second
    const now = await waitsAfter(() => engine.setAutomatic(0, true));
    assert.equal(now.at, 'command');
    assert.equal(now.turn, message.turn);
    engine.save();
    assert.equal((await engine.exited).code, 0);
    assert.equal((await fs.readdir(path.join(dir, 'save'))).length, 1);
});

test('a faulty start file is refused', async () => {
    const hero = 'hero 4\nname Alice\n';
    for (const [text, problem] of [
        ['', /no control channel/],
        ['control 3\n', /no heroes/],
        ['control 9\n', /not an open descriptor/],
        ['control 0\n', /not an open descriptor/],
        ['name Alice\n', /not about a hero/],
        ['control 3\nhero 4\n', /bad name/],
        [`control 3\n${hero}name a-Wiz\n`, /bad name/],
        [`control 3\n${hero}name ${'a'.repeat(40)}\n`, /too long/],
        [`control 3\n${hero}role Jester\n`, /unknown role/],
        [`control 3\n${hero}role Samurai\nrace elf\n`, /impossible combination/],
        [`control 3\n${hero}role Valkyrie\ngender male\n`, /impossible combination/],
        [`control 3\n${hero}size 10 10\n`, /bad size/],
        [`control 3\n${hero}shell /bin/sh\n`, /unknown setting/],
        [`control 3\n${hero}option time`, /too long or incomplete/],
        [`control 3\n${hero}option ${'x'.repeat(300)}\n`, /too long or incomplete/],
        [`control 3\n${hero.repeat(7)}`, /too many heroes/],
    ]) {
        const file = path.join(dir, 'faulty');
        await fs.writeFile(file, text);
        const { status, stderr } = spawnSync(path.join(dir, 'nethack'), [`--server=${file}`], {
            cwd: dir, env: { TERM: 'xterm', NETHACKDIR: dir }, encoding: 'utf8', timeout: 5000,
            stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
        });
        assert.match(stderr, problem, text);
        assert.equal(status, 1);
    }
});

test('the list of possible heroes', async () => {
    const rules = await loadRoles(path.join(build, 'playground'));
    assert.equal(rules.maxHeroes, 6);
    assert.equal(rules.roles.length, 13);
    assert.equal(rules.combinations.length, 73);
    assert.throws(() => checkChoice(rules, { role: 'Valkyrie', gender: 'male' }), /impossible/);
    for (let i = 0; i < 200; i++) {
        const hero = completeChoice(rules, { align: 'chaotic' });
        assert.equal(hero.align, 'chaotic');
        checkChoice(rules, hero);
    }
});

test('the settings are those of the game\'s directory, not of the build\'s', async () => {
    const own = await makePlayground(build);
    try {
        await fs.rm(path.join(own, 'sysconf'));
        const file = path.join(own, 'start');
        await fs.writeFile(file, 'control 3\nhero 4\nname Alice\nrole Valkyrie\nrace human\ngender female\n'
            + 'align neutral\nsize 24 80\n');
        const { status, stdout, stderr } = spawnSync(path.join(own, 'nethack'), [`--server=${file}`], {
            cwd: own, env: { NETHACKDIR: own, HOME: own, TERM: 'xterm-256color', PATH: process.env.PATH },
            stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'], encoding: 'utf8',
        });
        assert.equal(status, 1);
        assert.match(stdout + stderr, /Unable to open SYSCF_FILE/);
    } finally {
        await fs.rm(own, { recursive: true, force: true });
    }
});
