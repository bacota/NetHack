// terraform/deploy.sh in a small repository of its own, with programs that
// only pretend to be docker, aws, terraform and npm and write down how they
// were called.

import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

const script = fileURLToPath(new URL('../../terraform/deploy.sh', import.meta.url));
const ACCOUNT = '123456789012';

const PROGRAMS = {
    aws: `case "$1 $2" in
"sts get-caller-identity") echo ${ACCOUNT} ;;
"s3api head-bucket") [ -e "$W/bucket" ] ;;
"s3api create-bucket") touch "$W/bucket" ;;
"ecr describe-images") grep -q ":\${6#imageTag=}\$" "$W/images" ;;
"ecr batch-get-image") echo "{the manifest of \$6}" ;;
"ecr put-image") echo "x:\$6" >> "$W/images"; [ "\$8" = "{the manifest of imageTag=\${6#prod-}}" ] ;;
"ecr get-login-password") echo secret ;;
"dynamodb scan") cat "$W/games" ;;
"cloudfront create-invalidation") echo I1 ;;
esac`,
    docker: `case "$1" in
build) tar -t > "$W/context"; grep -q broken "$W/context" && exit 1 ;;
login) cat > /dev/null ;;
push) echo "$2" >> "$W/images" ;;
esac
exit 0`,
    terraform: `case "$2" in
plan) exit "$(cat "$W/plan")" ;;
output) case "$4" in table) echo table1 ;; distribution_id) echo E1 ;; esac ;;
esac`,
    npm: '',
};

const VARS = (env) => `environment     = "${env}"   # comment
aws_region = "eu-west-1"
domain_name="${env}.nethack.test"
certificate_arn = "arn:aws:acm:us-east-1:${ACCOUNT}:certificate/1"
`;

async function newRepository(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nhdeploy-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const top = path.join(dir, 'repository');
    const write = async (name, text, mode = 0o644) => {
        const file = path.join(name.startsWith('/') ? name : path.join(top, name));
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, text, { mode });
    };
    for (const [name, text] of Object.entries(PROGRAMS))
        await write(`${dir}/bin/${name}`, `#!/bin/bash\necho "${name} $*" >> "$W/calls"\n${text}\n`, 0o755);
    for (const [name, text] of [['images', ''], ['games', '0\n'], ['plan', '2'], ['calls', '']])
        await write(`${dir}/${name}`, text);
    for (const name of ['dat', 'doc', 'include', 'nhlua', 'src', 'sys', 'util', 'win'])
        await write(`${name}/file`, name);
    await write('multihero/server/a.mjs', '');
    await write('multihero/test/check.mjs', 'console.log(`checked ${process.argv[2]}`);');
    await write('multihero/.gitignore', 'node_modules/\n');
    await write('multihero/node_modules/x', '');
    await write('terraform/.gitignore', 'environments/*.tfvars\n');
    await fs.copyFile(script, path.join(top, 'terraform/deploy.sh'));
    await write('terraform/app/main.tf', '');
    await write('terraform/shared/main.tf', '');
    await write('terraform/environments/dev.tfvars', VARS('dev'));
    await write('terraform/environments/prod.tfvars', VARS('prod'));
    const git = (...args) => execFileSync('git', ['-C', top, '-c', 'user.name=t', '-c', 'user.email=t@localhost',
        '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'one');
    return {
        dir, write, git, set: (name, text) => fs.writeFile(path.join(dir, name), text),
        read: (name) => fs.readFile(path.join(dir, name), 'utf8'),
        // the calls that change something, or [] and the message of a failure
        async run(args, input = '') {
            await fs.writeFile(path.join(dir, 'calls'), '');
            const result = await new Promise((resolve) => {
                const child = execFile(path.join(top, 'terraform/deploy.sh'), args, {
                    env: { PATH: `${dir}/bin:${process.env.PATH}`, HOME: dir, W: dir, TMPDIR: dir },
                }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr }));
                child.stdin.end(input);
            });
            const calls = (await fs.readFile(path.join(dir, 'calls'), 'utf8')).trim().split('\n')
                .map((call) => call.replace(/-chdir=\S*\/terraform\//, '').replace(/\S+\.tfplan/, 'PLAN'));
            const changing = calls.filter((call) =>
                /^(docker (build|push)|terraform \S+ apply|aws (s3api (create|put)|cloudfront create))/.test(call))
                .map((call) => call.split(' ').slice(0, 3).join(' '));
            return { ...result, calls, changing };
        },
    };
}

const DEPLOYED = ['terraform app apply', 'aws cloudfront create-invalidation'];
const BUILT = ['docker build --platform', 'docker push'];
const kinds = (changing) => changing.map((call) => (call.startsWith('docker push') ? 'docker push' : call));

describe('deploy.sh', { concurrency: true }, () => {
    test('setup, development, production', async (t) => {
        const repo = await newRepository(t);
        const commit = repo.git('rev-parse', '--short=12', 'HEAD');
        let result = await repo.run(['--yes', 'dev']);
        assert.deepEqual([result.code, result.changing], [1, []]);
        assert.match(result.stderr, /setup/);

        result = await repo.run(['--yes', 'setup']);
        assert.equal(result.code, 0, result.stderr);
        assert.deepEqual(result.changing, ['aws s3api create-bucket', 'aws s3api put-public-access-block',
            'aws s3api put-bucket-versioning', 'terraform shared apply']);
        assert.match(result.calls.join('\n'), /create-bucket .*LocationConstraint=eu-west-1/);
        result = await repo.run(['--yes', 'setup']);
        assert.ok(!result.changing.includes('aws s3api create-bucket'), 'only once');

        result = await repo.run(['--yes', 'prod']);
        assert.deepEqual([result.code, result.changing], [1, []]);
        assert.match(result.stderr, /no image of commit/);

        result = await repo.run(['--yes', 'dev']);
        assert.equal(result.code, 0, result.stderr);
        assert.deepEqual(kinds(result.changing), [...BUILT, ...DEPLOYED]);
        assert.match(result.stdout, /checked https:\/\/dev\.nethack\.test/);
        const calls = result.calls.join('\n');
        assert.match(calls, /init .*key=dev\.tfstate .*region=eu-west-1/);
        assert.match(calls, new RegExp(`plan .*dev\\.tfvars -var=image_tag=${commit}$`, 'm'));
        assert.deepEqual((await repo.read('context')).trim().split('\n'), [
            'dat/file', 'doc/file', 'include/file', 'multihero/.gitignore', 'multihero/server/a.mjs',
            'multihero/test/check.mjs', 'nhlua/file', 'src/file', 'sys/file', 'util/file', 'win/file']);

        result = await repo.run(['--yes', 'prod']);
        assert.equal(result.code, 0, result.stderr);
        assert.deepEqual(result.changing, DEPLOYED, 'the same image');
        assert.match(result.calls.join('\n'), /init .*key=prod\.tfstate /);
        assert.match(result.calls.join('\n'), new RegExp(`prod\\.tfvars -var=image_tag=prod-${commit}$`, 'm'));
        assert.match(await repo.read('images'), new RegExp(`:${commit}\nx:prod-${commit}\n$`));
        result = await repo.run(['--yes', 'prod']);
        assert.equal(result.code, 0, result.stderr);
        assert.doesNotMatch(result.calls.join('\n'), /put-image/, 'once is enough');
        assert.deepEqual((await fs.readdir(repo.dir)).filter((name) => /tfplan/.test(name)), []);
    });

    test('files that aren\'t committed', async (t) => {
        const repo = await newRepository(t);
        await repo.set('bucket', '');
        const commit = repo.git('rev-parse', '--short=12', 'HEAD');
        const tagOf = ({ calls }) => /image_tag=(\S+)/.exec(calls.join('\n'))[1];
        // something of the user's that has nothing to do with this
        await repo.write('util/notes', '');
        assert.equal(tagOf(await repo.run(['--yes', 'dev'])), commit);
        assert.doesNotMatch(await repo.read('context'), /notes/);
        const tags = [];
        for (const text of ['1', '2', '2']) {
            await repo.write('multihero/server/b.mjs', text);
            tags.push(tagOf(await repo.run(['--yes', 'dev'])));
            assert.match(await repo.read('context'), /b\.mjs/);
        }
        assert.match(tags[0], new RegExp(`^${commit}-changed-`));
        assert.notEqual(tags[0], tags[1]);
        assert.equal(tags[1], tags[2]);
        const result = await repo.run(['--yes', 'prod']);
        assert.deepEqual([result.code, result.changing], [1, []]);
        assert.match(result.stderr, /only what is committed(.|\n)*b\.mjs/);
    });

    test('asks first', async (t) => {
        const repo = await newRepository(t);
        await repo.set('bucket', '');
        await repo.set('games', '3\n');
        let result = await repo.run(['dev'], 'n\n');
        assert.deepEqual([result.code, kinds(result.changing)], [1, BUILT]);
        assert.equal((await repo.run(['dev'], '')).code, 1);
        result = await repo.run(['dev'], 'y\n');
        assert.deepEqual([result.code, result.changing], [0, DEPLOYED]);
        await repo.set('plan', '0');
        result = await repo.run(['dev']);
        assert.deepEqual([result.code, result.changing], [0, DEPLOYED.slice(1)], 'nothing to change');
        await repo.set('plan', '1');
        result = await repo.run(['--yes', 'dev']);
        assert.deepEqual([result.code, result.changing], [1, []]);
        // a build that fails isn't deployed
        await repo.write('multihero/broken', '');
        result = await repo.run(['--yes', 'dev']);
        assert.deepEqual([result.code, kinds(result.changing)], [1, BUILT.slice(0, 1)]);
    });

    test('variables that are wrong', async (t) => {
        const repo = await newRepository(t);
        await repo.set('bucket', '');
        const file = 'terraform/environments/dev.tfvars';
        for (const [text, problem] of [
            [VARS('prod'), /for another environment/],
            [VARS('dev').replace(ACCOUNT, '999999999999'), /certificate isn't in account/],
            [VARS('dev').replace('nethack.test', 'example.com'), /values of the example/],
            [VARS('dev').replace(/aws_region.*/, ''), /no aws_region/],
        ]) {
            await repo.write(file, text);
            const { code, stderr, changing } = await repo.run(['--yes', 'dev']);
            assert.deepEqual([code, changing], [1, []]);
            assert.match(stderr, problem);
        }
        await fs.rm(path.join(repo.dir, 'repository', file));
        assert.match((await repo.run(['dev'])).stderr, /is missing/);
        for (const args of [[], ['test'], ['dev', 'prod'], ['check']])
            assert.equal((await repo.run(args)).code, 2);
    });
});
