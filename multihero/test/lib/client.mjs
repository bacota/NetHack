// A scripted client: it speaks the server's protocol and keeps the screen in
// a headless terminal, as the browser does.

import headless from '@xterm/headless';
import WebSocket from 'ws';

const TIMEOUT_MS = 10_000;

// a request from the landing page: { status, body }
export async function request(url, body) {
    const response = await fetch(`${url}/api/play`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
}

let games = 0;

// creates a game with a name of its own, and returns the name
export async function createGame({ url, players = 1, game = `game ${++games}`, ...more }) {
    const { status, body } = await request(url, { action: 'create', game, players, ...more });
    if (status !== 200)
        throw new Error(`${status} ${JSON.stringify(body)}`);
    return game;
}

export class Client {
    static #open = new Set();

    messages = [];
    latest = {};            // the last message of each type
    received = [];          // every byte of the terminal, for secrecy tests
    closed;
    #ws;
    #term = new headless.Terminal({
        rows: 24, cols: 80, scrollback: 0, convertEol: true, allowProposedApi: true,
    });
    #checks = new Set();

    static async open(url, { origin = url, ...more } = {}) {
        const ws = new WebSocket(`${url.replace('http', 'ws')}/play`, { origin, ...more });
        const client = new Client(ws);
        await new Promise((resolve, reject) => {
            ws.once('open', resolve);
            ws.once('error', reject);
        });
        return client;
    }

    constructor(ws) {
        this.#ws = ws;
        ws.on('error', () => {});
        ws.on('message', (data, isBinary) => {
            if (isBinary) {
                this.received.push(data);
                this.#term.write(data, () => this.#check());
            } else {
                const message = JSON.parse(data);
                this.messages.push(message);
                this.latest[message.type] = message;
                this.#check();
            }
        });
        this.closed = new Promise((resolve) => {
            ws.on('close', (code, reason) => resolve({ code, reason: String(reason) }));
        });
        Client.#open.add(this);
        this.closed.then(() => Client.#open.delete(this));
    }

    // what a failed test has left behind
    static closeAll() {
        return Promise.all([...Client.#open].map((client) => client.close()));
    }

    #check() {
        for (const check of this.#checks)
            check();
    }

    // wait until probe() returns something
    until(probe, what) {
        return new Promise((resolve, reject) => {
            const check = () => {
                const result = probe();
                if (!result)
                    return;
                clearTimeout(timer);
                this.#checks.delete(check);
                resolve(result);
            };
            const timer = setTimeout(() => {
                this.#checks.delete(check);
                reject(new Error(`timeout: ${what}\n${JSON.stringify(this.messages.slice(-5))}\n${this.text()}`));
            }, TIMEOUT_MS);
            this.#checks.add(check);
            check();
        });
    }

    send(message) {
        this.#ws.send(typeof message === 'string' ? message : JSON.stringify(message));
    }

    type(keys) {
        this.#ws.send(Buffer.from(keys, 'latin1'), { binary: true });
    }

    // the next message of a type, among those not seen by an earlier call
    async message(type) {
        const found = await this.until(() => this.messages.find((m) => m.type === type), type);
        this.messages.splice(0, this.messages.indexOf(found) + 1);
        return found;
    }

    // send something and return the text of the error it causes
    async refused(message) {
        this.send(message);
        return (await this.message('error')).text;
    }

    text() {
        const { active } = this.#term.buffer;
        return Array.from({ length: 24 }, (_, y) =>
            active.getLine(active.viewportY + y).translateToString(true)).join('\n');
    }

    cursor() {
        const { active } = this.#term.buffer;
        return { x: active.cursorX, y: active.cursorY };
    }

    // wait until the server has nothing more to say
    async quiet(ms = 60) {
        let count;
        do {
            count = this.received.length;
            await new Promise((resolve) => setTimeout(resolve, ms));
        } while (count !== this.received.length);
    }

    screen(pattern) {
        return this.until(() => pattern.exec(this.text()), String(pattern));
    }

    close() {
        this.#ws.close();
        return this.closed;
    }
}
