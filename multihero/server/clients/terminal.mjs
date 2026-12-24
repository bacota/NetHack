// The part of the server that knows about terminal clients: their binary
// messages are what a terminal sends and receives.  A module for another
// kind of client needs the same functions: create one screen per hero with
// output(), message(), waiting(), attach() and close().

import headless from '@xterm/headless';
import serialize from '@xterm/addon-serialize';

export const kind = 'terminal';
export const engineInterface = 'tty';

// the engine leaves it to the terminal driver to begin a line after a
// newline, and here there is none
const EMULATION = { scrollback: 0, convertEol: true, allowProposedApi: true };
const MAX_TYPED_AHEAD = 256;
const ARROWS = ['\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D'];

// up, down, right or left, in either of the forms that terminals use
const arrowIndex = (text) => ARROWS.indexOf(text.replace('\x1bO', '\x1b['));

export class Screen {
    #term;
    #serializer = new serialize.SerializeAddon();
    #toEngine;
    #clients = new Set();
    #typed = [];            // bytes, or { arrow } for an arrow key
    #waiting = null;        // the engine's message, if it needs a key now

    // toEngine(buffer) passes input on
    constructor({ rows, cols, toEngine }) {
        this.#term = new headless.Terminal({ rows, cols, ...EMULATION });
        this.#term.loadAddon(this.#serializer);
        this.#toEngine = toEngine;
    }

    // from the engine
    output(data) {
        this.#term.write(data);
        for (const client of this.#clients)
            if (client.held)
                client.held.push(data);
            else
                client.send(data);
    }

    // The engine needs a key.  It gets one per message, so that the rest can
    // still be dropped if the hero is attacked.
    waiting(message) {
        if (message.attacked)
            this.#typed = [];
        this.#waiting = message;
        this.#deliver();
    }

    // binary message from the client
    message(data) {
        const text = data.toString('latin1');
        const arrow = arrowIndex(text);
        if (arrow >= 0)
            this.#typed.push({ arrow });
        else
            this.#typed.push(...data);
        // more is only held down keys
        this.#typed.length = Math.min(this.#typed.length, MAX_TYPED_AHEAD);
        this.#deliver();
    }

    #deliver() {
        if (!this.#waiting || !this.#typed.length)
            return;
        const key = this.#typed.shift();
        const byte = typeof key === 'number'
            ? key : this.#waiting.arrows.charCodeAt(key.arrow);
        this.#waiting = null;
        this.#toEngine(Buffer.from([byte]));
    }

    // Show the screen to a client that has just connected; send(data) passes
    // bytes to it.  Returns a function that ends this.
    attach(send) {
        const client = { send, held: [] };
        this.#clients.add(client);
        // the terminal takes in its output later; what comes after this
        // point is held until the client has the screen as it was
        this.#term.write('', () => {
            if (!this.#clients.has(client))
                return;         // it has gone, or the screen is closed
            send(Buffer.from(`${this.#serializer.serialize()}\x1b[?25h`));
            for (const data of client.held)
                send(data);
            client.held = null;
        });
        return () => this.#clients.delete(client);
    }

    // a new engine starts with an empty screen and nothing typed
    reset() {
        this.#term.reset();
        this.#typed = [];
        this.#waiting = null;
    }

    close() {
        this.#clients.clear();
        this.#term.dispose();
    }
}
