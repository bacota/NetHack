// Who is this connection?  For now, whoever knows the names of a game and of
// a hero in it is that hero's player, and anybody can join a game that hasn't
// started.  Real accounts can replace this file; everything else uses only
// what identify() returns.

import { checkNames } from '../shared/requests.mjs';

// { name, key, hero } for a 'join' message: the game, and the hero if the
// player comes back
export const identify = ({ game, hero }) => checkNames({ game, hero });
