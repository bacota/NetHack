#!/usr/bin/env node
// The server in its container on AWS.  DEVEL/multihero-aws-plan.md describes
// it; terraform/app/container.tf sets the environment.
//
// It ends with 0 when it has stopped as it should.  After anything else,
// container/supervisor.sh starts it again with the same CONTAINER_ID, and it
// goes on with the games that it had.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './host.mjs';
import { Slot } from './slot.mjs';
import { AwsStore } from './store-aws.mjs';

const MINUTE_MS = 60_000;
const MAX_TRIES = 6;

// owner: { id, slot }.  cloud: see cloud.mjs.  onLost() is called when this
// container has lost its slot and has stopped its games, and onIdle() when
// it has stopped because nobody plays.  The rest is for startServer().
export async function startContainer({
    registry, s3, bucket, cloud, owner, onLost, onIdle, slotTimes, storeTimes, retryMs = 1000,
    log = console.error, ...options
}) {
    let server = null;
    let stopped = null;
    let isLost = false;
    const slot = new Slot({
        registry, owner, log, ...slotTimes, onLost() {
            log('the slot is lost: stopping all games without saving them');
            isLost = true;
            server?.abandon();
            onLost();
        },
    });
    await slot.take();
    const store = new AwsStore({
        registry, s3, bucket, gamesDir: options.gamesDir, owner, log, ...storeTimes,
        onLost(id) {
            log(`game ${id} belongs to another server now`);
            server?.abandon(id);
        },
        onTrouble: (id, isTrouble) => server?.setTrouble(id, isTrouble),
    });

    // Without this, ECS would start another container.
    async function endService() {
        for (let i = 1; ; i++)
            try {
                await cloud.setDesiredCount(0);
                return;
            } catch (err) {
                log(`the service can't be stopped: ${err.message}`);
                if (i === MAX_TRIES)
                    return;
                await new Promise((resolve) => { setTimeout(resolve, retryMs * 2 ** i); });
            }
    }

    // isIdle: nobody plays; otherwise somebody else wants this container to
    // stop, and another one may follow
    function stop({ isIdle = false } = {}) {
        stopped ??= (async () => {
            // the games are closed whatever happens to the slot: its lease
            // runs out by itself
            const report = (err) => log(`the slot: ${err.message}`);
            if (!isLost)
                await slot.stopping().catch(report);
            server?.refuse();
            if (isIdle)
                await endService();
            await server?.close();
            // the very last: from now on the Lambda may start another one
            if (!isLost)
                await slot.leave().catch(report);
        })();
        return stopped;
    }

    server = await startServer({
        ...options, store, log,
        onQuiet: () => stop({ isIdle: true }).then(onIdle, (err) => log(err.stack)),
    });
    await cloud.publish();
    if (!stopped)
        await slot.ready();
    return { url: server.url, stop };
}

async function main() {
    const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
    const { DynamoDBDocumentClient } = await import('@aws-sdk/lib-dynamodb');
    const { S3Client } = await import('@aws-sdk/client-s3');
    const { Cloud } = await import('./cloud.mjs');
    const { Registry } = await import('../shared/registry.mjs');
    const { env } = process;
    let container = null;
    // before anything else, because this may come while it starts
    let isStopping = false;
    process.on('SIGTERM', async () => {
        if (isStopping)
            return;
        isStopping = true;
        console.log('stopping');
        await (await container)?.stop();
        process.exit(0);
    });
    container = startContainer({
        registry: new Registry({
            client: DynamoDBDocumentClient.from(new DynamoDBClient(), {
                marshallOptions: { removeUndefinedValues: true },
            }),
            table: env.TABLE_NAME,
        }),
        s3: new S3Client(), bucket: env.SAVES_BUCKET,
        cloud: new Cloud({ settings: {
            cluster: env.CLUSTER, service: env.SERVICE, zoneId: env.ZONE_ID,
            originName: env.ORIGIN_NAME, metadataUri: env.ECS_CONTAINER_METADATA_URI_V4,
        } }),
        owner: { id: env.CONTAINER_ID, slot: Number(env.SLOT) },
        // nothing is saved: the games go on elsewhere from their last save
        onLost: () => process.exit(1),
        onIdle: () => process.exit(0),
        host: '0.0.0.0', port: Number(env.PORT), engineDir: env.ENGINE_DIR, gamesDir: env.GAMES_DIR,
        origins: [`https://${env.DOMAIN_NAME}`],
        idleMs: Number(env.IDLE_MINUTES) * MINUTE_MS,
        idleWarningMs: Number(env.IDLE_WARNING_MINUTES) * MINUTE_MS,
        lingerMs: Number(env.LINGER_MINUTES) * MINUTE_MS,
        maxGames: Number(env.MAX_RUNNING_GAMES), maxMemoryMb: Number(env.MAX_ENGINE_MB),
    });
    await container;
    console.log('ready');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
    main().catch((err) => {
        console.error(err.stack);
        process.exit(1);
    });
