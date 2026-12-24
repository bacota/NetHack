// The files for Terraform, without AWS: they are valid, both sample files of
// variables fit them, and they set what the programs read.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify, stripVTControlCharacters } from 'node:util';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

const top = fileURLToPath(new URL('../..', import.meta.url));
const app = path.join(top, 'terraform', 'app');
const skip = existsSync(path.join(app, '.terraform', 'providers'))
    ? false : 'needs Terraform: run "terraform init -backend=false" in terraform/app';

const terraform = (args) => promisify(execFile)('terraform', args, { cwd: app })
    .catch((err) => assert.fail(stripVTControlCharacters(`${err.stdout}\n${err.stderr}`)));
const read = (file) => fs.readFile(path.join(top, file), 'utf8');
const all = (text, pattern) => [...new Set([...text.matchAll(pattern)].map((match) => match[1]))].sort();

describe('terraform', { skip, concurrency: true }, () => {
    test('is formatted and valid', async () => {
        await terraform(['fmt', '-check', '-recursive', '..']);
        await terraform(['validate']);
    });

    for (const name of ['dev', 'prod'])
        test(`${name}.tfvars.example`, async () => {
            const { stdout } = await terraform([
                'test', '-no-color', `-var-file=../environments/${name}.tfvars.example`]);
            assert.match(stdout, /Success! 6 passed, 0 failed\./);
        });
});

test('the programs get the variables that they read', async () => {
    const container = await read('terraform/app/container.tf');
    const set = all(container.slice(container.indexOf('environment = [')), /^ {6}([A-Z0-9_]+) +=/gm);
    const used = all(await read('multihero/server/container.mjs'), /\benv\.([A-Z0-9_]+)/g);
    // the supervisor, ECS, the image, and tests
    const others = ['CONTAINER_ID', 'ECS_CONTAINER_METADATA_URI_V4', 'ENGINE_DIR', 'GAMES_DIR', 'NH_TESTSEED'];
    assert.deepEqual(set.filter((name) => name !== 'AWS_REGION'), used.filter((name) => !others.includes(name)));

    const api = await read('terraform/app/api.tf');
    const [, names] = /const \{ ([^}]*) \} = process\.env/.exec(await read('multihero/lambda/index.mjs'));
    assert.deepEqual(all(api.slice(api.indexOf('variables = {')), /^ {6}([A-Z0-9_]+) +=/gm), names.split(', ').sort());
});

test('the page has all files that it loads', async () => {
    const { files } = JSON.parse(await read('multihero/client/files.json'));
    const urls = files.map((file) => file.path);
    for (const { file } of files.filter(({ file: name }) => name.startsWith('client/')))
        for (const url of all(await read(`multihero/${file}`), /(?:from |import\(|src=|href=)["']\.?\/?([\w-]+\.(?:mjs|css))["']/g))
            assert.ok(urls.includes(`/${url}`), `${file} loads ${url}`);
    // the Lambda's zip has only these
    for (const name of ['lambda/index.mjs', ...(await fs.readdir(path.join(top, 'multihero/shared'))).map((f) => `shared/${f}`)])
        for (const from of all(await read(`multihero/${name}`), /from '([^']+)'/g))
            assert.match(from, /^(\.\.\/shared\/|\.\/|node:|@aws-sdk\/)/, name);
});
