// The names of games and heroes, which are all that a player needs to come
// back to a game.

export const MAX_GAME_NAME = 30;

// a game's name as it is shown, or null if it can't be one
export function cleanGameName(text) {
    if (typeof text !== 'string')
        return null;
    const name = text.trim().replace(/ +/g, ' ');
    return name.length <= MAX_GAME_NAME && /^[A-Za-z0-9_-]+( [A-Za-z0-9_-]+)*$/.test(name)
        ? name : null;
}

// names with the same key are the same
export const gameKey = (name) => name.toLowerCase();

// nothing that NetHack would take for a role ("name-Wiz")
export const isValidHeroName = (text) =>
    typeof text === 'string' && /^[A-Za-z0-9]{1,31}$/.test(text);

export const isSameHero = (a, b) => a.toLowerCase() === b.toLowerCase();
