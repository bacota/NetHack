// Playing with scripted clients on the server as it runs on AWS, where the
// games are created elsewhere.  A world has create(game, players), and a
// container url and perhaps origin.

import assert from 'node:assert/strict';
import { Client } from './client.mjs';

export const OPTIONS = '!legacy,!tutorial,!tips,!autopickup,pettype:none,time,!safe_wait';
export const HEROES = [{ name: 'Alice', role: 'Valkyrie' }, { name: 'Bob', role: 'Archeologist' }];

export const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export async function eventually(probe, what) {
    for (let i = 0; i < 400; i++) {
        const result = await probe();
        if (result)
            return result;
        await sleep(25);
    }
    return assert.fail(`timeout: ${what}`);
}

const open = ({ url, origin }) => Client.open(url, { origin });

export async function join(container, names, connect = open) {
    const client = await connect(container);
    client.send({ type: 'join', ...names, client: 'terminal' });
    await client.message('hello');
    return client;
}

export const turn = (client) => Number(/T:(\d+)/.exec(client.text())?.[1] ?? 0);

// all are at a command
export async function settle(clients) {
    for (;;) {
        await Promise.all(clients.map((c) => c.until(() => /T:\d+|--More/.test(c.text()), 'the map')));
        await Promise.all(clients.map((c) => c.quiet()));
        const asked = clients.filter((c) => /--More/.test(c.text()));
        if (!asked.length)
            return clients;
        asked.forEach((c) => c.type('\n'));
    }
}

export async function begin({ world, container, game = 'Game', players = 1, connect }) {
    await world.create(game, players);
    const clients = [];
    for (const hero of HEROES.slice(0, players)) {
        const client = await join(container, { game }, connect);
        client.send({ type: 'hero', race: 'human', options: OPTIONS, ...hero });
        clients.push(client);
    }
    return settle(clients);
}

export const rejoin = async (container, { game = 'Game', players = 1 } = {}) => settle(await Promise.all(
    HEROES.slice(0, players).map(({ name }) => join(container, { game, hero: name }))));

export async function playUntil(clients, until) {
    await Promise.all(clients.map((client) => client.until(() => {
        if (turn(client) >= until)
            return true;
        if (/--More/.test(client.text())) {
            client.type('\n');
            return false;
        }
        if (client.latest.waiting?.place === client.place || clients.length === 1)
            client.type('s');
        return false;
    }, `turn ${until}`)));
    await settle(clients);
}
