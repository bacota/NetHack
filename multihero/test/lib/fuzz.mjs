// Runs the engine with several heroes who are all played by the built-in
// fuzzer, which panics at the first impossible().

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const ROLES = ['Valkyrie', 'Wizard', 'Samurai', 'Priest', 'Tourist', 'Knight'];
const LIMIT_MS = 240_000;

// dir: from makePlayground(); recorders: numbers of the heroes who have the
// recording interface; returns the exit code or signal, what the
// engine has complained about, and how many heroes have left
export async function runFuzzer({ dir, heroes, seed, isRestored = false, recorders = [], env = {} }) {
    const file = path.join(dir, 'start');
    await fs.writeFile(file, ['control 3', 'debug', ...(isRestored ? ['restore'] : []),
        ...ROLES.slice(0, heroes).flatMap((role, i) => [
            `hero ${4 + i}`, `name ${role}`, `role ${role}`, 'option !legacy', 'option !tutorial',
            ...(recorders.includes(i) ? ['interface recorder'] : []),
        ])].map((line) => `${line}\n`).join(''));
    const child = spawn(path.join(dir, 'nethack'), [`--server=${file}`, '-D', '--debug:fuzzer'], {
        cwd: dir,
        env: {
            PATH: process.env.PATH, HOME: dir, TERM: 'xterm', TZ: 'UTC', NETHACKDIR: dir,
            NH_TESTSEED: String(seed), ...env,
        },
        stdio: ['ignore', 'ignore', 'pipe', ...Array(heroes + 1).fill('pipe')],
    });
    let left = 0;
    let log = '';
    child.stderr.on('data', (data) => { log += data; });
    for (const stream of child.stdio.slice(3))
        stream.on('error', () => {});
    for (let i = 0; i < heroes; i++)
        child.stdio[4 + i].resume();
    // --More-- before the first turn; later the fuzzer answers everything
    let rest = '';
    child.stdio[3].on('data', (data) => {
        const lines = (rest + data).split('\n');
        rest = lines.pop();
        for (const message of lines.map((line) => JSON.parse(line)))
            if (message.type === 'waiting')
                child.stdio[4 + message.hero].write('\x1b');
            else if (message.type === 'left')
                left++;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), LIMIT_MS);
    const code = await new Promise((resolve) => {
        child.on('close', (exit, signal) => resolve(exit ?? signal));
    });
    clearTimeout(timer);
    const panics = await fs.readFile(path.join(dir, 'paniclog'), 'utf8').catch(() => '');
    // the original has this fault too: a counted move into a locked door
    // takes the kick that was just agreed to for an answer
    const problems = (panics + log).replace(/^.* yn debug Kick it\?.*\n.*yn_function\(\) returned.*\n?/gm, '');
    return { code, problems: problems.trim(), left };
}
