// Runs a test engine (build-engine.sh) with the built-in fuzzer and returns
// the trace it writes, one line per turn.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// a playground of its own for one process, so that runs can be parallel
export async function makePlayground(build) {
    const from = path.join(build, 'playground');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nhtest-'));
    for (const name of ['nhdat', 'symbols', 'license', 'nethack'])
        await fs.symlink(path.join(from, name), path.join(dir, name));
    await fs.copyFile(path.join(from, 'sysconf'), path.join(dir, 'sysconf'));
    for (const name of ['perm', 'record', 'logfile', 'xlogfile', 'livelog'])
        await fs.writeFile(path.join(dir, name), '');
    await fs.mkdir(path.join(dir, 'save'));
    return dir;
}

const exists = (file) => fs.access(file).then(() => true, () => false);

// startedFile appears when the game no longer needs keys: until the first
// turn there can be --More-- prompts, which the fuzzer doesn't answer yet
function run({ command, env, cwd, timeout, startedFile }) {
    return new Promise((resolve) => {
        // the tty port wants a terminal; script(1) supplies one
        const child = spawn('script', ['-qec', command, '/dev/null'], {
            cwd, env, stdio: ['pipe', 'pipe', 'pipe'],
        });
        let tail = '';
        const keep = (data) => { tail = (tail + data.toString('latin1')).slice(-4000); };
        child.stdout.on('data', keep);
        child.stderr.on('data', keep);
        child.stdin.on('error', () => {});
        const started = Date.now();
        const keys = setInterval(async () => {
            if (await exists(startedFile))
                clearInterval(keys);
            else if (Date.now() - started > 20000)
                child.kill('SIGTERM');
            else
                child.stdin.write('\x1b');
        }, 50);
        const timer = setTimeout(() => child.kill('SIGTERM'), timeout);
        child.on('close', (code, signal) => {
            clearInterval(keys);
            clearTimeout(timer);
            resolve({ code, signal, tail });
        });
    });
}

export async function fuzzTrace({ build, seed, turns, env = {}, timeout = 120000 }) {
    const dir = await makePlayground(build);
    try {
        const trace = path.join(dir, 'trace');
        const result = await run({
            command: './nethack -D --debug:fuzzer -@ -u fuzz',
            cwd: dir,
            timeout,
            startedFile: trace,
            env: {
                PATH: process.env.PATH, HOME: dir, TERM: 'xterm', TZ: 'UTC',
                NETHACKDIR: dir, NETHACKOPTIONS: '!legacy,!tutorial,!splash_screen',
                NH_TESTSEED: String(seed), NH_TESTTURNS: String(turns),
                NH_TESTTRACE: trace, ...env,
            },
        });
        const lines = (await fs.readFile(trace, 'utf8').catch(() => ''))
            .split('\n').filter(Boolean);
        const panics = await fs.readFile(path.join(dir, 'paniclog'), 'utf8').catch(() => '');
        return { ...result, lines, panics };
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
}

// the first line in which two traces differ, or null
export function firstDifference(a, b) {
    for (let i = 0; i < Math.max(a.length, b.length); i++)
        if (a[i] !== b[i])
            return { line: i + 1, before: a[i], after: b[i] };
    return null;
}
