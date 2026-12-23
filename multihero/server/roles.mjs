// Which heroes are possible.  The rules are the engine's (nethack
// --dumproles); this checks a player's choice against them and fills in what
// was left to chance.

import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';

const ASPECTS = [
    { key: 'role', list: 'roles' },
    { key: 'race', list: 'races' },
    { key: 'gender', list: 'genders' },
    { key: 'align', list: 'alignments' },
];

export async function loadRoles(engineDir) {
    const { stdout } = await promisify(execFile)(
        path.join(engineDir, 'nethack'), ['--dumproles'],
        { cwd: engineDir, env: { NETHACKDIR: engineDir } });
    return JSON.parse(stdout);
}

// NetHack would read a '-' as the start of a role
export const isValidName = (name) =>
    typeof name === 'string' && /^[A-Za-z0-9]{1,31}$/.test(name);

// the combinations that fit a choice; '' or a missing aspect fits all
function fitting(rules, choice) {
    const wanted = ASPECTS.map(({ key, list }) => {
        if (!choice[key])
            return null;
        const index = rules[list].indexOf(choice[key]);
        if (index < 0)
            throw new Error(`There is no ${key} "${String(choice[key]).slice(0, 40)}".`);
        return index;
    });
    return rules.combinations.filter(
        (combination) => combination.every((v, i) => wanted[i] === null || wanted[i] === v));
}

export function checkChoice(rules, choice) {
    if (!fitting(rules, choice).length)
        throw new Error('That combination of role, race, gender and alignment is impossible.');
}

// a choice with everything decided
export function completeChoice(rules, choice) {
    const possible = fitting(rules, choice);
    // each role is equally likely, however many combinations it has
    const roles = [...new Set(possible.map((c) => c[0]))];
    const role = roles[randomInt(roles.length)];
    const candidates = possible.filter((c) => c[0] === role);
    const combination = candidates[randomInt(candidates.length)];
    return Object.fromEntries(
        ASPECTS.map(({ key, list }, i) => [key, rules[list][combination[i]]]));
}
