// A scene: a game in wizard mode with a scripted player for each hero, played
// on the engine itself, without the server.

import fs from 'node:fs/promises';
import path from 'node:path';
import headless from '@xterm/headless';
import { Engine } from '../../server/engine.mjs';
import { makePlayground } from './trace.mjs';

const TIMEOUT_MS = 20_000;
const HEROES = [
    { name: 'Alice', role: 'Valkyrie', race: 'human', gender: 'female', align: 'neutral' },
    { name: 'Bob', role: 'Archeologist', race: 'human', gender: 'male', align: 'neutral' },
    { name: 'Carol', role: 'Samurai', race: 'human', gender: 'female', align: 'lawful' },
    { name: 'Dave', role: 'Tourist', race: 'human', gender: 'male', align: 'neutral' },
    { name: 'Eve', role: 'Rogue', race: 'human', gender: 'female', align: 'chaotic' },
    { name: 'Frank', role: 'Priest', race: 'human', gender: 'male', align: 'neutral' },
];
const OPTIONS = '!legacy,!tutorial,!tips,!autopickup,pettype:none,time,!safe_wait';
// what the players answer when the scene doesn't say anything else
const ANSWERS = [
    [/--More--|\(end\)|\(\d+ of \d+\)/, '\n'],
    [/Really attack/, 'y'],
    [/Die\?/, 'y'],
    // at the end of the last hero's game
    [/Do you want (?:your|to see|an account)/, 'q'],
    [/teleported\?/, '.'],
];
export const KEYS = { '-1,-1': 'y', '0,-1': 'k', '1,-1': 'u', '-1,0': 'h', '1,0': 'l', '-1,1': 'b', '0,1': 'j', '1,1': 'n' };

export class Scene {
    dir;
    left = {};              // how heroes have left, by number
    aside = {};             // by number: true if they are set aside
    saved = null;           // the turn of the last save
    result = null;          // how the engine ended
    #engine;
    #seed;
    #heroes;
    #terminals;
    #heard;                 // for each hero, all text without escape codes
    #waiting = null;        // the last message of this type
    #wakeUp = () => {};

    static async start({ build, heroes = 2, seed = 3, choices = [] }) {
        const scene = new Scene();
        scene.dir = await makePlayground(build);
        scene.#terminals = Array.from({ length: heroes }, () => new headless.Terminal({
            rows: 24, cols: 80, scrollback: 0, convertEol: true, allowProposedApi: true,
        }));
        scene.#heard = Array(heroes).fill('');
        scene.#seed = seed;
        scene.#heroes = HEROES.slice(0, heroes).map((hero, i) =>
            ({ ...hero, options: OPTIONS, rows: 24, cols: 80, ...choices[i] }));
        await scene.#run({ isRestored: false });
        await scene.#answer([]);
        return scene;
    }

    async #run({ isRestored, away = [] }) {
        const engine = await Engine.start({
            dir: this.dir,
            isDebug: true,
            isRestored,
            env: { NH_TESTSEED: String(this.#seed), TZ: 'UTC', ...(process.env.ASAN_OPTIONS ? { ASAN_OPTIONS: process.env.ASAN_OPTIONS } : {}) },
            heroes: this.#heroes.map((hero, i) => ({ ...hero, isAway: away.includes(i) })),
            handlers: {
                output: (hero, data) => {
                    this.#terminals[hero].write(data);
                    this.#heard[hero] += data;
                },
                control: (message) => {
                    if (message.type === 'waiting')
                        this.#waiting = message;
                    else if (message.type === 'left')
                        this.left[message.hero] = message.how;
                    else if (message.type === 'aside')
                        this.aside[message.hero] = message.on;
                    else if (message.type === 'saved')
                        this.saved = message.turn;
                    this.#wakeUp();
                },
            },
        });
        this.#engine = engine;
        engine.exited.then((result) => {
            this.result = result;
            this.#wakeUp();
        });
    }

    // save the game, end the engine, and go on with a new one; away: numbers
    // of heroes whose players don't come back at once; choices: as for
    // start(), what is different from now on
    async restart({ away = [], choices = [] } = {}) {
        this.#heroes = this.#heroes.map((hero, i) => ({ ...hero, ...choices[i] }));
        this.#engine.save();
        const { code } = await this.#engine.exited;
        if (code !== 0)
            throw new Error(`the engine ended with ${code} instead of saving`);
        for (const terminal of this.#terminals)
            terminal.reset();
        this.forget();
        this.result = null;
        this.#waiting = null;
        this.aside = {};
        await this.#run({ isRestored: true, away });
        await this.#answer([]);
    }

    // wait until the engine needs a key or has ended
    async #event() {
        const timer = setTimeout(() => this.#wakeUp(new Error('timeout')), TIMEOUT_MS);
        if (!this.#waiting && !this.result) {
            const err = await new Promise((resolve) => { this.#wakeUp = resolve; });
            this.#wakeUp = () => {};
            clearTimeout(timer);
            if (err)
                throw new Error(`the engine is silent\n${this.screen(0)}\n${this.screen(1)}`);
            return this.#event();
        }
        clearTimeout(timer);
        // the streams of the heroes may be behind the control channel
        await new Promise((resolve) => setTimeout(resolve, 15));
        await Promise.all(this.#terminals.map((t) => new Promise((resolve) => t.write('', resolve))));
        const event = this.#waiting;
        this.#waiting = null;
        return event;
    }

    #current = null;        // whose key is needed

    // answer prompts until some hero can give a command
    async #answer(answers) {
        for (let n = 0; n < 400; n++) {
            this.#current = await this.#event();
            if (this.result || this.#current.at === 'command')
                return;
            const { hero } = this.#current;
            const text = this.screen(hero);
            const found = [...answers, ...ANSWERS].find(([pattern]) => pattern.test(text));
            if (!found)
                throw new Error(`nobody has told hero ${hero} what to answer:\n${text}`);
            this.#engine.input(hero, typeof found[1] === 'function' ? found[1](text) : found[1]);
        }
        throw new Error(`endless prompts\n${this.screen(this.#current.hero)}`);
    }

    // One command of a hero.  The others search until it is this hero's turn;
    // answers: [pattern on the screen, keys] for prompts of any hero; instead of
    // the keys, a function that gets the text of the screen.
    async play(hero, keys, answers = []) {
        for (let n = 0; !this.result && !(hero in this.left); n++) {
            if (n > 60)
                throw new Error(`hero ${hero} doesn't get a turn\n${this.screen(hero)}`);
            const isTheirs = this.#current.hero === hero;
            this.#engine.input(this.#current.hero, isTheirs ? keys : 's');
            await this.#answer(answers);
            if (isTheirs)
                return;
        }
    }

    // every other hero has had their turn
    async pass(hero) {
        await this.play(hero, 's');
    }

    async wish(hero, what) {
        await this.play(hero, '\x17', [[/For what do you wish/, `${what}\n`]]);
        const line = /(?:^|\n) ?(\w) - /.exec(this.screen(hero));
        if (!line)
            throw new Error(`no ${what}\n${this.screen(hero)}`);
        return line[1];
    }

    // play a hero automatically
    setAutomatic(hero, on) {
        this.#engine.setAutomatic(hero, on);
    }

    // the hero's player leaves, or is back
    setAway(hero, on) {
        if (on)
            this.#engine.setAway(hero);
        else
            this.#engine.setAutomatic(hero, false);
    }

    // where a hero sees themselves
    async position(hero) {
        while (this.#current.hero !== hero)
            await this.play(this.#current.hero, 's');
        return this.cursor(hero);
    }

    cursor(hero) {
        const { active } = this.#terminals[hero].buffer;
        return { x: active.cursorX, y: active.cursorY };
    }

    // the key for the direction from one hero to another next to them
    async direction(from, to) {
        const a = await this.position(from);
        const b = await this.position(to);
        const key = KEYS[`${b.x - a.x},${b.y - a.y}`];
        if (!key)
            throw new Error(`heroes ${from} and ${to} aren't next to each other\n${this.screen(from)}`);
        return key;
    }

    screen(hero) {
        const { active } = this.#terminals[hero].buffer;
        return Array.from({ length: 24 }, (_, y) =>
            active.getLine(active.viewportY + y).translateToString(true)).join('\n');
    }

    status(hero) {
        const text = this.screen(hero);
        const [, hp, maxHp] = /HP:(\d+)\((\d+)\)/.exec(text) ?? [];
        return { hp: Number(hp), maxHp: Number(maxHp), text };
    }

    // everything a hero has been told since the start, or since forget()
    heard(hero) {
        // eslint-disable-next-line no-control-regex
        return this.#heard[hero].replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b[()][A-Z0-9]|[\x00-\x08\x0e-\x1f]/g, ' ');
    }

    // what has been sent to a hero, as it is
    sent(hero) {
        return this.#heard[hero];
    }

    forget() {
        this.#heard.fill('');
    }

    log(hero) {
        return fs.readFile(path.join(this.dir, `hero${hero}.txt`), 'utf8');
    }

    async panics() {
        return fs.readFile(path.join(this.dir, 'paniclog'), 'utf8').catch(() => '');
    }

    async stop() {
        if (!this.result) {
            process.kill(this.#engine.pid, 'SIGKILL');
            await this.#engine.exited;
        }
        await fs.rm(this.dir, { recursive: true, force: true });
    }
}
