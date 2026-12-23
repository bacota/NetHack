// Test engines, built by build-engine.sh and kept in the cache directory.

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const top = fileURLToPath(new URL('../../..', import.meta.url));
export const cacheDir = process.env.NH_TESTCACHE
    ?? fileURLToPath(new URL('../.cache', import.meta.url));

// builds the working tree, or a commit; a commit is built only once
export async function buildEngine({ name, revision, sanitize = false, production = false }) {
    const out = path.join(cacheDir, name);
    const done = path.join(out, 'build-done');
    if (revision && await fs.access(done).then(() => true, () => false))
        return out;
    await fs.mkdir(out, { recursive: true });
    await promisify(execFile)(path.join(top, 'multihero/test/build-engine.sh'), [
        ...(revision ? ['-r', revision] : []),
        ...(sanitize ? ['-s'] : []),
        ...(production ? ['-p'] : []),
        out,
    ], { maxBuffer: 1 << 24 });
    await fs.writeFile(done, '');
    return out;
}
