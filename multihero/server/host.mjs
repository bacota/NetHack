#!/usr/bin/env node
// The server for games with several players: the client's files and the
// requests of its landing page over HTTP, and a WebSocket per player.
// README.md says how to run it.
//
// Text messages are JSON and the same for every kind of client; binary
// messages are the kind's own (clients/).

import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { WebSocketServer } from 'ws';
import { LostError, PlayerError, refuse } from '../shared/errors.mjs';
import { MAX_PLAYERS, play } from '../shared/requests.mjs';
import { removeUnusedBuilds, storeBuild } from './builds.mjs';
import { Games } from './games.mjs';
import { identify } from './identity.mjs';
import { IdleTimer } from './idle.mjs';
import { loadRoles } from './roles.mjs';
import { LocalStore } from './store-local.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const xterm = path.join(root, 'node_modules', '@xterm', 'xterm');

const HTML = 'text/html; charset=utf-8';
const SCRIPT = 'text/javascript; charset=utf-8';
const CSS = 'text/css; charset=utf-8';
const FILES = new Map([
    ['/', { file: path.join(root, 'client', 'index.html'), type: HTML }],
    ['/app.mjs', { file: path.join(root, 'client', 'app.mjs'), type: SCRIPT }],
    ['/term.mjs', { file: path.join(root, 'client', 'term.mjs'), type: SCRIPT }],
    ['/style.css', { file: path.join(root, 'client', 'style.css'), type: CSS }],
    ['/xterm.mjs', { file: path.join(xterm, 'lib', 'xterm.mjs'), type: SCRIPT }],
    ['/xterm.css', { file: path.join(xterm, 'css', 'xterm.css'), type: CSS }],
]);
const HEADERS = {
    // xterm.js makes style elements
    'content-security-policy': "default-src 'none'; script-src 'self'; "
        + "style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; "
        + "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-cache',
};

const MAX_MESSAGE_BYTES = 16 * 1024;
const MAX_REQUEST_BYTES = 4096;
const MESSAGES_PER_SECOND = 100;
const JOIN_MS = 30_000;
const PING_MS = 30_000;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 3600 * 1000;
const BUILDS = '.engines';      // in the directory of the games

async function serveFile(req, res) {
    const entry = FILES.get(new URL(req.url, 'http://localhost').pathname);
    if (!['GET', 'HEAD'].includes(req.method)) {
        res.writeHead(405, { ...HEADERS, allow: 'GET, HEAD' }).end();
    } else if (!entry) {
        res.writeHead(404, { ...HEADERS, 'content-type': 'text/plain' }).end('Not found\n');
    } else {
        const body = await fs.readFile(entry.file);
        res.writeHead(200, {
            ...HEADERS, 'content-type': entry.type, 'content-length': body.length,
        }).end(req.method === 'HEAD' ? undefined : body);
    }
}

// the body of a request from the landing page
async function readRequest(req) {
    // a page of another site can't send this without being asked first
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? ''))
        refuse('The server doesn\'t understand that request.');
    let text = '';
    for await (const data of req) {
        text += data;
        if (text.length > MAX_REQUEST_BYTES)
            refuse('That request is too long.', { status: 413 });
    }
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function sendJson({ res, status, body }) {
    res.writeHead(status, { ...HEADERS, 'content-type': 'application/json' })
        .end(JSON.stringify(body));
}

// Options:
//   engineDir  playground of an installed engine: nethack, nhdat, sysconf...
//   gamesDir   where the games are kept
//   origins    origins of pages that may connect, besides the server's own
//   graceMs    how long a game waits for a player who has gone
//   idleMs     how long a game goes on without a move; 0 for ever
//   idleWarningMs  how long before the end the players are told
//   pingMs     how often to check that a client is still there
//   lingerMs   how long after the last game has stopped onQuiet() is called;
//              null for never
//   maxGames, maxMemoryMb  limits for all games and for each engine; 0 for none
//   store      what keeps the games, if not this computer (store-aws.mjs).
//              Then the landing page and its requests are elsewhere too.
//   minActionSeconds  the shortest time limit for an action
//   canDebug   allow games in wizard mode, for tests
//   engineEnv  more environment variables for the engine, for tests
//   log        a function that takes a line
export async function startServer({
    port = 8080, host = '127.0.0.1', engineDir, gamesDir, origins = [],
    graceMs = 120_000, idleMs = 15 * MINUTE_MS, idleWarningMs = 5 * MINUTE_MS, pingMs = PING_MS, minActionSeconds = 10, canDebug = false, engineEnv = {},
    lingerMs = null, onQuiet = () => {}, maxGames = 0, maxMemoryMb = 0, store: remoteStore = null,
    log = console.error,
}) {
    const buildsDir = path.join(gamesDir, BUILDS);
    await fs.mkdir(buildsDir, { recursive: true });
    const { engineId, dir: storedDir } = await storeBuild({ engineDir, buildsDir });
    const store = remoteStore ?? await LocalStore.open({ gamesDir, log });
    await store.keepBuild({ id: engineId, dir: storedDir });
    // what every game needs
    const context = {
        rules: await loadRoles(storedDir), engineDir: storedDir, engineId, buildsDir, store,
        engineEnv, graceMs, idleMs, idleWarningMs, maxGames, maxMemoryMb, log,
        changed: (game) => games.changed(game),
    };
    // nobody plays, and nobody waits for others
    const linger = new IdleTimer({
        idleMs: lingerMs === null ? 0 : Math.max(1, lingerMs), warningMs: 0,
        handlers: { warn() {}, calm() {}, end: () => onQuiet() },
    });
    const games = new Games({
        gamesDir, server: context,
        onChange: () => (games.hasActive ? linger.stop() : linger.start()),
    });
    if (context.rules.maxHeroes !== MAX_PLAYERS)
        throw new Error(`the engine is for ${context.rules.maxHeroes} heroes, not ${MAX_PLAYERS}`);
    const limits = { minActionSeconds, canDebug };

    await games.recover();
    const needed = store.neededBuilds();
    if (needed)
        await removeUnusedBuilds({ buildsDir, needed: new Set([engineId, ...needed]) });
    const cleanUp = () => store.cleanUp({ isInUse: (key) => games.isInUse(key) });
    await cleanUp();
    const cleaner = setInterval(() => {
        cleanUp().catch((err) => log(err.stack));
    }, DAY_MS);

    // a request from the landing page; on AWS the Lambda answers it
    async function answer(req, res) {
        try {
            await play({ body: await readRequest(req), registry: store, limits });
            sendJson({ res, status: 200, body: { server: 'ready' } });
        } catch (err) {
            if (!(err instanceof PlayerError))
                throw err;
            sendJson({ res, status: err.status, body: { error: err.message } });
        }
    }

    let isRefusing = false;
    const server = http.createServer((req, res) => {
        if (req.url === '/health') {
            sendJson({ res, status: 200, body: {} });
            return;
        }
        if (remoteStore) {              // the page is elsewhere too
            res.writeHead(404, HEADERS).end();
            return;
        }
        const isRequest = req.method === 'POST' && req.url === '/api/play';
        (isRequest ? answer : serveFile)(req, res).catch((err) => {
            log(`${req.url}: ${err.message}`);
            if (!res.headersSent)
                res.writeHead(500, HEADERS);
            res.end();
        });
    });
    const sockets = new WebSocketServer({
        noServer: true, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false,
    });

    const isAllowedOrigin = (req) => {
        const { origin } = req.headers;
        return origin !== undefined
            && (origins.includes(origin) || URL.parse(origin)?.host === req.headers.host);
    };
    server.on('upgrade', (req, socket, head) => {
        socket.on('error', () => {});
        if (new URL(req.url, 'http://localhost').pathname !== '/play' || !isAllowedOrigin(req)) {
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            return;
        }
        if (isRefusing) {
            socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
            return;
        }
        sockets.handleUpgrade(req, socket, head, (ws) => serve(ws));
    });

    function serve(ws) {
        let game = null;            // after 'join'
        let budget = MESSAGES_PER_SECOND;
        let work = Promise.resolve();
        const connection = {
            send: (message) => ws.send(JSON.stringify(message)),
            sendBinary: (data, onSent) => ws.send(data, () => onSent()),
            close: (reason) => ws.close(1000, reason),
        };
        const refill = setInterval(() => { budget = MESSAGES_PER_SECOND; }, 1000);
        // a computer that has lost its network doesn't say goodbye; browsers
        // answer a ping by themselves
        let isAnswered = true;
        ws.on('pong', () => { isAnswered = true; });
        const pinger = setInterval(() => {
            if (!isAnswered) {
                ws.terminate();
                return;
            }
            isAnswered = false;
            ws.ping();
        }, pingMs);
        const joinTimer = setTimeout(() => { if (!game) ws.close(1008, 'too slow'); }, JOIN_MS);

        async function text(message) {
            if (message.type === 'join' && !game) {
                const who = identify(message);
                await games.visit({ ...who, async visit(found) {
                    if (ws.readyState !== ws.OPEN)
                        return;
                    game = found;
                    try {
                        await found.join({ hero: who.hero, kind: message.client, connection });
                    } catch (err) {
                        if (found.placeOf(connection) < 0)
                            game = null;        // refused
                        throw err;
                    }
                } });
                return;
            }
            // places are numbered again when empty ones are dropped
            const place = game?.placeOf(connection) ?? -1;
            if (game && place < 0)
                return;         // another connection has replaced this one
            game?.move();
            if (message.type === 'hero' && game) {
                await game.chooseHero({ place, choice: message });
            } else if (message.type === 'start' && game) {
                await game.startEarly({ place });
            } else if (message.type === 'vote' && game) {
                await game.vote({ place, on: message.on, yes: message.yes });
            } else if (message.type === 'chat' && game) {
                game.chat({ place, text: message.text });
            } else if (message.type === 'stay' && game) {
                // the player is waiting for somebody else
            } else {
                throw new PlayerError('The server doesn\'t understand that message.');
            }
        }

        // the message in a text, or an empty one
        function parse(data) {
            try {
                const message = JSON.parse(data);
                return message !== null && typeof message === 'object' ? message : {};
            } catch {
                return {};
            }
        }

        async function handle(message, isBinary) {
            try {
                if (isBinary) {
                    game?.move();
                    game?.binary({ place: game.placeOf(connection), data: message });
                } else {
                    await text(message);
                }
            } catch (err) {
                if (err instanceof LostError)
                    return;         // the connection is being closed
                if (!(err instanceof PlayerError))
                    log(err.stack);
                connection.send({
                    type: 'error', canRetry: Boolean(err.canRetry),
                    text: err instanceof PlayerError ? err.message : 'Something went wrong on the server.',
                });
            }
        }

        ws.on('message', (data, isBinary) => {
            if (--budget < 0) {
                ws.close(1008, 'too many messages');
                return;
            }
            const message = isBinary ? data : parse(data);
            if (!isBinary && message.type === 'ping')
                connection.send({ type: 'pong' });  // at once, whatever is being done
            else    // one after the other, in order
                work = work.then(() => handle(message, isBinary));
        });
        ws.on('error', () => {});   // 'close' follows
        ws.on('close', () => {
            clearInterval(refill);
            clearInterval(pinger);
            clearTimeout(joinTimer);
            work = work.then(() => game?.disconnect({ connection }));
        });
    }

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
    });
    if (!games.hasActive)
        linger.start();
    return {
        url: `http://${host.includes(':') ? `[${host}]` : host}:${server.address().port}`,
        // no new connections from now on
        refuse() {
            isRefusing = true;
        },
        // another server may have the game, or all games: stop without saving
        abandon(id) {
            if (id)
                games.byId(id)?.abandon();
            else
                games.abandon();
        },
        setTrouble: (id, isTrouble) => games.byId(id)?.setTrouble(isTrouble),
        // saves all games
        async close() {
            clearInterval(cleaner);
            linger.stop();
            server.close();
            await games.close();
            for (const ws of sockets.clients)
                ws.close(1001);
            server.closeAllConnections();
        },
    };
}

async function main() {
    const { values } = parseArgs({
        options: {
            engine: { type: 'string' },
            games: { type: 'string', default: path.join(root, 'games') },
            port: { type: 'string', default: '8080' },
            host: { type: 'string', default: '127.0.0.1' },
            origin: { type: 'string', multiple: true, default: [] },
            'idle-minutes': { type: 'string', default: '15' },
            debug: { type: 'boolean', default: false },
        },
    });
    if (!values.engine) {
        console.error('usage: node server/host.mjs --engine PLAYGROUND'
            + ' [--games DIR] [--port 8080] [--host 127.0.0.1] [--origin URL]...'
            + ' [--idle-minutes 15] [--debug]');
        process.exit(2);
    }
    const server = await startServer({
        engineDir: path.resolve(values.engine), gamesDir: path.resolve(values.games),
        port: Number(values.port), host: values.host, origins: values.origin,
        idleMs: Number(values['idle-minutes']) * MINUTE_MS, canDebug: values.debug,
    });
    console.log(`NetHack for several players: ${server.url}/`);
    let isStopping = false;
    for (const signal of ['SIGINT', 'SIGTERM'])
        process.on(signal, () => {
            if (isStopping)
                return;
            isStopping = true;
            console.log('saving the games');
            server.close().then(() => process.exit(0));
        });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
    main().catch((err) => {
        console.error(err.message);
        process.exit(1);
    });
