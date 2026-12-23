// Every variable that can change must be classified in hero.c as belonging to
// the hero, the level or the game, or as scratch.  One that is forgotten
// would leak from one hero to another, and no game with one hero can show
// it.  This looks at the variables of the compiled program and at the
// fields of the structures in decl.h, so it also notices new ones that come
// from upstream.

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { buildEngine, top } from './lib/build.mjs';

const read = (name) => fs.readFile(path.join(top, name), 'utf8');

// parts of the program that know nothing of heroes; herosrv.c has a slot for
// each of them
const OTHER_FILES = /^(sf|report|mail|nhmd4|isaac|date|dlb|version|unix|ioctl|recover|strutil|cppregex|posixregex|herosrv|alloc|hacklib|mdlib|calendar|earlyarg|decl|files|cfgfiles|nhlua|nhlsel|nhlobj|rnd|rumors|symbols|sp_lev|topten|sys|coloratt)/;

// names in hero.c, with 'x*' for all that start with x
async function classified() {
    const text = await read('src/hero.c');
    const exact = new Set(text.match(/\w+\*?/g));
    for (const dir of ['src', 'win/tty'])
        for (const name of (await fs.readdir(path.join(top, dir))).filter((n) => n.endsWith('.c')))
            for (const [, v] of (await read(`${dir}/${name}`)).matchAll(/HERO_STATE\(([\w.]+)\)/g))
                exact.add(v.split('.').pop());
    const prefixes = [...exact].filter((n) => n.endsWith('*')).map((n) => n.slice(0, -1));
    return (name) => exact.has(name) || prefixes.some((p) => name.startsWith(p));
}

test('the fields of the structures in decl.h', async () => {
    const isClassified = await classified();
    const missing = [];
    const decl = (await read('include/decl.h')).replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '');
    for (const [, name, body] of decl.matchAll(/struct instance_globals_(\w+) \{([\s\S]*?)\n\};/g))
        for (const statement of body.replace(/^#.*$/gm, '').split(';')) {
            const text = statement.trim().replace(/\[[^\]]*\]/g, '');
            // the pointer to a function or an array, or the names in 'int a, *b'
            const pointer = text.match(/\(\*(\w+)\)/);
            const names = pointer ? [pointer[1]]
                : text.split(',').map((part) => part.match(/(\w+)\s*$/)?.[1]);
            for (const field of names)
                if (field && !isClassified(field))
                    missing.push(`${name}.${field}`);
        }
    assert.equal(missing.join(' '), '');
});

test('the variables of the core sources', async () => {
    const isClassified = await classified();
    const constant = new Set((await fs.readFile(
        new URL('constant-variables.txt', import.meta.url), 'utf8'))
        .split('\n').filter((line) => line && !line.startsWith('#')));
    const src = path.join(await buildEngine({ name: 'current' }), 'src');
    const missing = [];
    for (const name of (await fs.readdir(src)).filter((n) => n.endsWith('.o')).sort()) {
        const file = name.slice(0, -2);
        if (OTHER_FILES.test(file))
            continue;
        const { stdout } = await promisify(execFile)('nm', ['--defined-only', path.join(src, name)]);
        for (const [, symbol] of stdout.matchAll(/^\w+ [bBdDC] (\w+)(\.\d+)?$/gm))
            if (!isClassified(symbol) && !constant.has(`${file}.${symbol}`))
                missing.push(`${file}.${symbol}`);
    }
    assert.equal([...new Set(missing)].join(' '), '',
        `classify these in hero.c, or if they never change add them to constant-variables.txt: ${[...new Set(missing)].join(' ')}`);
});
