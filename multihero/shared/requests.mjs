// What a player asks for on the landing page: to create a game, to join one
// that hasn't started, or to come back to one.  The Lambda decides early, so
// that nobody waits for a server only to be refused; the server decides
// again, because things may have changed.
//
// The record of a game (kept by a registry: registry.mjs, or
// server/store-local.mjs):
//   key, name    the name, for comparing and for showing
//   id           random; a new game with an old name has another one
//   state        gathering, running, saved or ended (server/game.mjs)
//   places       [{ hero: { name, role, ... } or null, fate }]
//   settings     { restart, actionSeconds }
//   saved        { turn, at, fates } or null
//   engine       id of the engine build it needs, or null
//   created, usedAt, requestId, isDebug

import { randomBytes } from 'node:crypto';
import { refuse } from './errors.mjs';
import { cleanGameName, gameKey, isSameHero, isValidHeroName, MAX_GAME_NAME } from './names.mjs';

// MAXHEROES of the engine
export const MAX_PLAYERS = 6;
export const RESTART_RULES = ['everyone', 'majority', 'anyone'];
export const WEEK_MS = 7 * 24 * 3600 * 1000;

const MAX_SECONDS = 24 * 3600;
const DEFAULT_SETTINGS = { restart: 'majority', actionSeconds: 0 };
export const DEFAULT_LIMITS = { minActionSeconds: 10, canDebug: false };

function checkSettings({ settings, limits }) {
    const { restart, actionSeconds } = { ...DEFAULT_SETTINGS, ...settings };
    if (!RESTART_RULES.includes(restart))
        refuse('There is no such rule for going on with a saved game.');
    if (!Number.isInteger(actionSeconds) || actionSeconds < 0 || actionSeconds > MAX_SECONDS
        || (actionSeconds > 0 && actionSeconds < limits.minActionSeconds))
        refuse(`The time for an action is 0, for no limit, or ${limits.minActionSeconds} to ${MAX_SECONDS} seconds.`);
    return { restart, actionSeconds };
}

// the key of the game and the name of the hero, if any, for { game, hero }
export function checkNames({ game, hero }) {
    const name = cleanGameName(game);
    if (!name)
        refuse(`The name of a game has 1 to ${MAX_GAME_NAME} letters, digits, spaces, "-" or "_".`);
    if (hero !== undefined && !isValidHeroName(hero))
        refuse('The name of a hero has 1 to 31 letters and digits.');
    return { name, key: gameKey(name), hero };
}

function checkRequest({ body, limits }) {
    if (body === null || typeof body !== 'object')
        refuse('The server doesn\'t understand that request.');
    const { action, game, hero, players, settings = {}, requestId, isDebug = false } = body;
    if (!['create', 'join', 'rejoin'].includes(action))
        refuse('The server doesn\'t understand that request.');
    if (action === 'rejoin' && hero === undefined)
        refuse('To come back to a game, give the name of your hero.');
    const request = { action, ...checkNames({ game, hero: action === 'rejoin' ? hero : undefined }) };
    if (action !== 'create')
        return request;
    if (!Number.isInteger(players) || players < 1 || players > MAX_PLAYERS)
        refuse(`A game has 1 to ${MAX_PLAYERS} players.`);
    if (settings === null || typeof settings !== 'object')
        refuse('The server doesn\'t understand that request.');
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[\w-]{1,64}$/.test(requestId)))
        refuse('The server doesn\'t understand that request.');
    if (isDebug && !limits.canDebug)
        refuse('This server has no games in wizard mode.');
    return {
        ...request, players, requestId, isDebug: Boolean(isDebug),
        settings: checkSettings({ settings, limits }),
    };
}

// Can a new game have this name?  Never while there is a saved game with it.
export function isNameFree({ record, now }) {
    return !record || record.state === 'ended'
        || (!record.saved && now - Date.parse(record.usedAt) > WEEK_MS);
}

function newRecord({ request, now }) {
    const at = new Date(now).toISOString();
    return {
        key: request.key, name: request.name, id: randomBytes(8).toString('hex'),
        state: 'gathering', created: at, usedAt: at, isDebug: request.isDebug,
        settings: request.settings, saved: null, engine: null,
        places: Array.from({ length: request.players }, () => ({ hero: null })),
        ...(request.requestId ? { requestId: request.requestId } : {}),
    };
}

function checkExists({ name, record }) {
    if (!record || record.state === 'ended')
        refuse(`There is no game called "${name}".`, { status: 404 });
}

// can another player join this game?
export function checkJoin({ name, record }) {
    checkExists({ name, record });
    if (record.saved || record.state !== 'gathering')
        refuse('That game has started. If one of its heroes is yours, choose "Rejoin".', { status: 409 });
    if (record.places.every(({ hero }) => hero))
        refuse('That game is full.', { status: 409 });
}

// can the player of this hero come back?  Returns the number of the place.
export function checkRejoin({ name, hero, record }) {
    checkExists({ name, record });
    const place = record.places.findIndex((p) => p.hero && isSameHero(p.hero.name, hero));
    if (place < 0)
        refuse(`That game has no hero called ${hero}.`, { status: 404 });
    if (record.places[place].fate)
        refuse(`${record.places[place].hero.name} is no longer in that game.`, { status: 409 });
    return place;
}

// Decides on a request from the landing page, and creates the game if that
// is what it is for.
export async function play({ body, registry, limits = DEFAULT_LIMITS, now = Date.now() }) {
    const request = checkRequest({ body, limits });
    const { action, name, key, hero, requestId } = request;
    const record = await registry.find(key);
    if (action === 'join') {
        checkJoin({ name, record });
    } else if (action === 'rejoin') {
        checkRejoin({ name, hero, record });
    } else if (!requestId || record?.requestId !== requestId) { // else the answer was lost
        if (!isNameFree({ record, now })
            || !await registry.create({ record: newRecord({ request, now }), now }))
            refuse(`There is already a game called "${record?.name ?? name}".`, { status: 409 });
    }
}
