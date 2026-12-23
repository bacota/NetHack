// The terminal client: an xterm.js Terminal that shows the bytes the engine's
// tty interface writes, and sends the keys typed.  Adapted from
// nhweb/site/term.mjs on the branch "bruce".

import { Terminal } from './xterm.mjs';

const COLS = 80;
const ROWS = 24;

// the 16 colours of a classic terminal
const THEME = {
    background: '#000000', foreground: '#c0c0c0', cursor: '#c0c0c0',
    black: '#000000', red: '#c00000', green: '#00c000', yellow: '#c0c000',
    blue: '#0000c0', magenta: '#c000c0', cyan: '#00c0c0', white: '#c0c0c0',
    brightBlack: '#808080', brightRed: '#ff0000', brightGreen: '#00ff00',
    brightYellow: '#ffff00', brightBlue: '#4040ff',
    brightMagenta: '#ff00ff', brightCyan: '#00ffff', brightWhite: '#ffffff',
};

// a font size that fits 80x24 in the element
function fitFontSize(element) {
    const byWidth = element.clientWidth / (COLS * 0.62);
    const byHeight = element.clientHeight / (ROWS * 1.2);
    return Math.max(8, Math.min(32, Math.floor(Math.min(byWidth, byHeight))));
}

// send(bytes) gets what is typed; an arrow key is a message of its own,
// which the server turns into the hero's key for that direction
export function createTerminal(element, send) {
    const term = new Terminal({
        cols: COLS,
        rows: ROWS,
        scrollback: 0,
        cursorBlink: false,
        fontFamily: 'ui-monospace, "DejaVu Sans Mono", Menlo, Consolas, monospace',
        fontSize: fitFontSize(element),
        theme: THEME,
        macOptionIsMeta: true,   // Alt/Option+key sends ESC key: altmeta
        convertEol: true,        // see EMULATION in server/clients/terminal.mjs
    });
    term.open(element);
    // also when a line above the terminal appears or goes
    new ResizeObserver(() => {
        term.options.fontSize = fitFontSize(element);
    }).observe(element);
    term.onData((data) => {
        // the game reads single bytes
        const bytes = Array.from(data, (ch) => ch.codePointAt(0)).filter((code) => code <= 0xff);
        if (bytes.length)
            send(Uint8Array.from(bytes));
    });
    return {
        write: (data) => term.write(data),
        reset: () => term.reset(),
        focus: () => term.focus(),
        // the visible screen as text, for tests
        text: () => Array.from({ length: ROWS }, (_, y) =>
            term.buffer.active.getLine(term.buffer.active.viewportY + y)
                ?.translateToString(true) ?? ''),
    };
}
