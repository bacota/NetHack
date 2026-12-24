#!/usr/bin/env node
// The server for games with several players: the client's files over HTTP,
// and a WebSocket per player.  README.md says how to run it.
//
// Text messages are JSON and the same for every kind of client; binary
// messages are the kind's own (clients/).

import { timingSafeEqual, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { WebSocketServer } from 'ws';
import { removeUnusedBuilds, storeBuild } from './builds.mjs';
import { Game, PlayerError } from './game.mjs';
import { identify } from './identity.mjs';
import { loadRoles } from './roles.mjs';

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
const MESSAGES_PER_SECOND = 100;
const WRONG_PASSWORD_MS = 1000;
const JOIN_MS = 30_000;
const PING_MS = 30_000;
const DAY_MS = 24 * 3600 * 1000;
const BUILDS = '.engines';      // in the directory of the games

const isSamePassword = (a, b) => timingSafeEqual(
    ...[a, b].map((text) => createHash('sha256').update(text).digest()));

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

// Options:
//   engineDir  playground of an installed engine: nethack, nhdat, sysconf...
//   gamesDir   where the games are kept
//   password   needed to create a game; without one nobody can
//   origins    origins of pages that may connect, besides the server's own
//   graceMs    how long a game waits for a player who has gone
//   pingMs     how often to check that a client is still there
//   minActionSeconds  the shortest time limit for an action
//   canDebug   allow games in wizard mode, for tests
//   engineEnv  more environment variables for the engine, for tests
//   log        a function that takes a line
export async function startServer({
    port = 8080, host = '127.0.0.1', engineDir, gamesDir, password = '', origins = [],
    graceMs = 120_000, pingMs = PING_MS, minActionSeconds = 10, canDebug = false, engineEnv = {},
    log = console.error,
}) {
    const buildsDir = path.join(gamesDir, BUILDS);
    await fs.mkdir(buildsDir, { recursive: true });
    const { engineId, dir: storedDir } = await storeBuild({ engineDir, buildsDir });
    const context = {
        rules: await loadRoles(storedDir), engineDir: storedDir, engineId, engineEnv, graceMs,
        minActionSeconds, log,
    };
    const players = new Map();      // player id -> game
    const games = new Set();
    const add = (game) => {
        games.add(game);
        for (const id of game.playerIds)
            players.set(id, game);
    };

    const names = (await fs.readdir(gamesDir)).filter((name) => name !== BUILDS);
    let canAllBeRead = true;
    await Promise.all(names.map(async (name) => {
        try {
            add(await Game.load({ dir: path.join(gamesDir, name), server: context }));
        } catch (err) {
            log(`game ${name} can't be loaded: ${err.message}`);
            canAllBeRead = false;
        }
    }));
    if (canAllBeRead)
        await removeUnusedBuilds({
            buildsDir, needed: new Set([engineId, ...[...games].map((game) => game.engineId)]),
        });

    // games that were never started
    async function removeAbandoned() {
        for (const game of [...games].filter((g) => g.isAbandoned)) {
            games.delete(game);
            for (const id of game.playerIds)
                players.delete(id);
            await game.remove();
        }
    }
    await removeAbandoned();
    const cleaner = setInterval(() => {
        removeAbandoned().catch((err) => log(err.stack));
    }, DAY_MS);

    const server = http.createServer((req, res) => {
        serveFile(req, res).catch((err) => {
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
        sockets.handleUpgrade(req, socket, head, (ws) => serve(ws));
    });

    async function create({ message, connection }) {
        if (!password || typeof message.password !== 'string'
            || !isSamePassword(message.password, password)) {
            await new Promise((resolve) => setTimeout(resolve, WRONG_PASSWORD_MS));
            throw new PlayerError(password ? 'That password is wrong.'
                : 'Nobody can create games here: the server has no password for it.');
        }
        const most = context.rules.maxHeroes;
        const { places = 1, isDebug = false, restart, actionSeconds } = message;
        if (!Number.isInteger(places) || places < 1 || places > most)
            throw new PlayerError(`A game has 1 to ${most} places.`);
        if (isDebug && !canDebug)
            throw new PlayerError('This server has no games in wizard mode.');
        const { game, tokens } = await Game.create({
            gamesDir, server: context, places, isDebug: Boolean(isDebug),
            settings: {
                ...(restart === undefined ? {} : { restart }),
                ...(actionSeconds === undefined ? {} : { actionSeconds }),
            },
        });
        add(game);
        connection.send({ type: 'created', game: game.id, tokens });
    }

    function serve(ws) {
        let game = null;            // after 'join'
        let playerId = null;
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
            // places are numbered again when empty ones are dropped
            const place = game?.placeOf(playerId);
            if (message.type === 'create' && !game) {
                await create({ message, connection });
            } else if (message.type === 'join' && !game) {
                const id = identify(message);
                const found = players.get(id);
                if (!found || found.placeOf(id) < 0)
                    throw new PlayerError('That link belongs to no game on this server.');
                if (ws.readyState !== ws.OPEN)
                    return;
                game = found;
                playerId = id;
                await game.connect({
                    place: game.placeOf(id), kind: message.client, connection,
                });
            } else if (message.type === 'hero' && game) {
                await game.chooseHero({ place, choice: message });
            } else if (message.type === 'start' && game) {
                await game.startEarly({ place });
            } else if (message.type === 'vote' && game) {
                await game.vote({ place, on: message.on, yes: message.yes });
            } else if (message.type === 'chat' && game) {
                game.chat({ place, text: message.text });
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
                if (isBinary)
                    game?.binary({ place: game.placeOf(playerId), data: message });
                else
                    await text(message);
            } catch (err) {
                if (!(err instanceof PlayerError))
                    log(err.stack);
                connection.send({
                    type: 'error',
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
    return {
        url: `http://${host.includes(':') ? `[${host}]` : host}:${server.address().port}`,
        // saves all games
        async close() {
            clearInterval(cleaner);
            server.close();
            await Promise.all([...games].map((game) => game.close()));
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
            debug: { type: 'boolean', default: false },
        },
    });
    if (!values.engine) {
        console.error('usage: MULTIHERO_PASSWORD=... node server/host.mjs --engine PLAYGROUND'
            + ' [--games DIR] [--port 8080] [--host 127.0.0.1] [--origin URL]... [--debug]');
        process.exit(2);
    }
    const server = await startServer({
        engineDir: path.resolve(values.engine), gamesDir: path.resolve(values.games),
        port: Number(values.port), host: values.host, origins: values.origin,
        password: process.env.MULTIHERO_PASSWORD, canDebug: values.debug,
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
