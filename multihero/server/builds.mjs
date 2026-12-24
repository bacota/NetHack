// The engines that saved games need.  A saved game can only be read by the
// build that wrote it, so the server keeps a copy of each build it has used,
// under its id, until no game needs it.

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const FILES = ['nethack', 'nhdat', 'symbols', 'license', 'sysconf'];

export async function buildId(engineDir) {
    const hash = createHash('sha256');
    for (const name of ['nethack', 'nhdat'])
        hash.update(await fs.readFile(path.join(engineDir, name)));
    return hash.digest('hex').slice(0, 16);
}

// returns the id of the build in engineDir and the directory of its copy
export async function storeBuild({ engineDir, buildsDir }) {
    const engineId = await buildId(engineDir);
    const dir = path.join(buildsDir, engineId);
    if (!await fs.stat(dir).catch(() => null)) {
        const unfinished = `${dir}.${process.pid}`;
        await fs.mkdir(unfinished, { recursive: true });
        for (const name of FILES)
            await fs.copyFile(path.join(engineDir, name), path.join(unfinished, name));
        await fs.rename(unfinished, dir);
    } else {
        // the settings aren't part of the build
        await fs.copyFile(path.join(engineDir, 'sysconf'), path.join(dir, 'sysconf'));
    }
    return { engineId, dir };
}

// needed: a set of ids
export async function removeUnusedBuilds({ buildsDir, needed }) {
    for (const name of await fs.readdir(buildsDir))
        if (!needed.has(name))
            await fs.rm(path.join(buildsDir, name), { recursive: true });
}
