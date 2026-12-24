// One running engine (nethack --server=FILE): the process, a stream for each
// hero, and the control channel.  sys/unix/herosrv.c describes both the file
// and the messages.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const FIRST_HERO_FD = 4;
const SHUTDOWN_MS = 20_000;
const MAX_LOG = 4000;

// NetHack takes one option at a time, and reads the file in short lines
export function optionLines(text) {
    return text.split(/[\n,]/).map((o) => o.trim()).filter(Boolean);
}

// isAway: the hero's player isn't there; isRecorder: only for tests
function startFile({ heroes, isDebug, isRestored }) {
    const lines = ['control 3'];
    if (isDebug)
        lines.push('debug');
    if (isRestored)
        lines.push('restore');
    heroes.forEach((hero, i) => {
        lines.push(`hero ${FIRST_HERO_FD + i}`, `name ${hero.name}`, `role ${hero.role}`,
                   `race ${hero.race}`, `gender ${hero.gender}`, `align ${hero.align}`,
                   `size ${hero.rows} ${hero.cols}`,
                   ...optionLines(hero.options).map((o) => `option ${o}`),
                   ...(hero.isAway ? ['away'] : []),
                   ...(hero.isRecorder ? ['interface recorder'] : []));
    });
    return `${lines.join('\n')}\n`;
}

export class Engine {
    #child;
    #killer = null;
    #log = '';
    #control = '';
    #handlers;
    exited;         // resolves to { code, signal, log }

    // handlers: output(hero, data), control(message)
    // maxMemoryMb: more than that ends the engine; 0 for no limit
    static async start({ dir, heroes, isDebug, isRestored, env, maxMemoryMb = 0, handlers }) {
        const file = path.join(dir, 'start');
        await fs.writeFile(file, startFile({ heroes, isDebug, isRestored }));
        return new Engine({ dir, file, heroCount: heroes.length, env, maxMemoryMb, handlers });
    }

    constructor({ dir, file, heroCount, env, maxMemoryMb, handlers }) {
        this.#handlers = handlers;
        // a session of its own, so that ^C on the server's terminal doesn't
        // reach it: the server asks it to save instead
        const program = [path.join(dir, 'nethack'), `--server=${file}`];
        if (maxMemoryMb)                // it becomes the engine, with the same pid
            program.unshift('prlimit', `--as=${maxMemoryMb * 1024 * 1024}`);
        this.#child = spawn(program[0], program.slice(1), {
            cwd: dir,
            detached: true,
            env: { TERM: 'xterm-256color', NETHACKDIR: dir, HOME: dir, PATH: process.env.PATH, ...env },
            stdio: ['ignore', 'pipe', 'pipe', ...Array(1 + heroCount).fill('pipe')],
        });
        const log = (data) => { this.#log = (this.#log + data).slice(-MAX_LOG); };
        this.#child.stdout.on('data', log);
        this.#child.stderr.on('data', log);
        this.#child.stdio[3].on('data', (data) => this.#readControl(data));
        for (let i = 0; i < heroCount; i++)
            this.#child.stdio[FIRST_HERO_FD + i].on('data', (data) => handlers.output(i, data));
        // writing to an engine that has just exited
        for (const stream of this.#child.stdio)
            stream?.on('error', () => {});
        this.exited = new Promise((resolve) => {
            this.#child.on('error', (err) => resolve({ code: null, signal: null, log: err.message }));
            this.#child.on('close', (code, signal) => {
                clearTimeout(this.#killer);
                resolve({ code, signal, log: this.#log });
            });
        });
    }

    get pid() {
        return this.#child.pid;
    }

    #readControl(data) {
        const lines = (this.#control + data).split('\n');
        this.#control = lines.pop();
        for (const line of lines)
            this.#handlers.control(JSON.parse(line));
    }

    #command(text) {
        this.#child.stdio[3].write(`${text}\n`);
    }

    input(hero, data) {
        this.#child.stdio[FIRST_HERO_FD + hero].write(data);
    }

    setAutomatic(hero, on) {
        this.#command(`auto ${hero} ${on ? 1 : 0}`);
    }

    // the hero's player has gone: play the hero automatically, and take them
    // off the map as soon as nothing threatens them; setAutomatic(hero, false)
    // ends this
    setAway(hero) {
        this.#command(`away ${hero}`);
    }

    // without saving
    kill() {
        this.#child.kill('SIGKILL');
    }

    // save the game and exit
    save() {
        if (this.#killer)
            return;
        this.#command('save');
        this.#killer = setTimeout(() => this.kill(), SHUTDOWN_MS);
    }
}
