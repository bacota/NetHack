// Who is this connection?  For now, whoever has the link of a place in a
// game is its player.  Real accounts can replace this file; everything else
// uses only the player ids that identify() returns.

import { createHash, randomBytes } from 'node:crypto';

const hash = (token) => createHash('sha256').update(token).digest('hex');

// a new player: the token goes to the player, only the id is kept
export function newPlayer() {
    const token = randomBytes(16).toString('hex');
    return { token, playerId: hash(token) };
}

// the player id for what a client sent, or null
export function identify({ token }) {
    if (typeof token !== 'string' || !/^[0-9a-f]{32}$/.test(token))
        return null;
    return hash(token);
}
