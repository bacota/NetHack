// Compares two saved games by the logs that a test engine writes with
// NH_TESTSAVELOG: a line for each value, with its name and its bytes.

import fs from 'node:fs/promises';

// These differ for good reasons: what is written to one file per process,
// what the interface says, what the heroes see when the game goes on, and what
// restoring a level has always done to it.
const IGNORED = /^(gamestate-hackpid|msghistory-|svl\.level_info|region|engraving-remembered_text|memory-(?!ledger|count)|count-critical|critical)/;
const IGNORED_BYTES = {
    'location-rm': [[0, 4], [5, 6]],        // glyph, and what has been seen
    // last level, rooms and shops just entered, and what a blind hero feels of
    // a ball and chain (feel_location() finds that out again)
    'gamestate-you': [[28, 32], [68, 103], [1800, 1804]],
    'gamestate-context': [[78, 79]],        // whether time has passed
    engraving: [[48, 56]],                  // when it was read
    lightsource: [[8, 12], [14, 16]],       // place of one that is carried, and whether it's seen
    monst: [[22, 24]],                      // whether it changes shape, which a hero can prevent
    'waterlevel-bubble': [[4, 6]],          // at the edge they turn round
};
const HIDING = 0x40;                        // in byte 84 of a monster
const EVER_SEEN = 0x80;                     // in byte 90
const WAS_LIT = 0x80;                       // in byte 6 of a square: seen while lit
// the order of lists changes, but not that of these parts
const PARTS = /^(gamestate-(active_hero|you|level_number)|hero-is_gone|memory-ledger)$/;

const SQUARES = /^(location-rm|lastseentyp)$/;
// A hero looks round when the game goes on, and may see something new: a few
// squares, or many if a cloud of gas is gone.  Restoring removes a cloud whose
// time has just come; in a game that goes on it may only get thinner.
const NEWLY_SEEN = / lastseentyp #/;
const MAX_NEWLY_SEEN = 40;
const EXPIRED_CLOUD = /^region-ttl 0{16}$/;

// addresses mean nothing in another process
function withoutAddresses(bytes) {
    for (let i = 0; i + 8 <= bytes.length; i++) {
        const value = bytes.readBigUInt64LE(i);
        if (value >= 0x500000000000n && value < 0x800000000000n)
            bytes.fill(0, i, i + 8);
    }
    return bytes;
}

async function lastSave(file) {
    const lines = (await fs.readFile(file, 'latin1')).split('\n').filter(Boolean);
    const values = new Map();
    let hasExpiredCloud = false;
    let part = 0;
    const indexes = {};
    for (const line of lines.slice(lines.findLastIndex((l) => l.startsWith('indicate-format')))) {
        const [name, hex] = line.split(' ');
        hasExpiredCloud ||= EXPIRED_CLOUD.test(line);
        if (IGNORED.test(name))
            continue;
        if (PARTS.test(name))
            part++;
        const bytes = Buffer.from(hex ?? '', 'hex');
        for (const [from, to] of IGNORED_BYTES[name] ?? [])
            bytes.fill(0, from, to);
        if (name === 'location-rm')
            bytes[6] &= ~WAS_LIT;
        if (name === 'monst') {
            bytes[84] &= ~HIDING;
            bytes[90] &= ~EVER_SEEN;
        }
        // squares stay where they are
        const where = SQUARES.test(name) ? ` #${indexes[name] = (indexes[name] ?? -1) + 1}` : '';
        const key = `${part} ${name}${where} ${withoutAddresses(bytes).toString('hex')}`;
        values.set(key, (values.get(key) ?? 0) + 1);
    }
    return { values, hasExpiredCloud };
}

// what is in only one of them, as lines with '<' or '>'; or, for a value that
// has only changed, the places of the bytes
export async function compareSaves(first, second) {
    const [{ values: a, hasExpiredCloud }, { values: b }]
        = await Promise.all([first, second].map(lastSave));
    const only = (x, y, sign) => [...x].filter(([key, n]) => n > (y.get(key) ?? 0))
        .map(([key]) => `${sign} ${key}`);
    if (!a.size)
        throw new Error('there is no saved game in the log');
    let [removed, added] = [only(a, b, '<'), only(b, a, '>')];
    if (hasExpiredCloud || added.filter((line) => NEWLY_SEEN.test(line)).length <= MAX_NEWLY_SEEN)
        [removed, added] = [removed, added].map((lines) =>
            lines.filter((line) => !NEWLY_SEEN.test(line)));
    if (removed.length !== 1 || removed[0].length !== added[0]?.length)
        return [...removed, ...added];
    const [[before, name], [after]] = [removed[0], added[0]].map((line) => {
        const at = line.lastIndexOf(' ');
        return [Buffer.from(line.slice(at + 1), 'hex'), line.slice(2, at)];
    });
    return [...before.keys()].filter((i) => before[i] !== after[i])
        .map((i) => `${name}, byte ${i}: ${before[i]} ${after[i]}`);
}
