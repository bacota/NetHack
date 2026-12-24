// Answers the landing page on AWS: whether the player may create, join or
// rejoin that game, and whether the server is there to do it.  If it isn't,
// this starts its container; the page asks again until it is ready.
//
// Besides ../shared it uses only the packages that Lambda has already.

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { ECSClient, UpdateServiceCommand } from '@aws-sdk/client-ecs';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { PlayerError, refuse } from '../shared/errors.mjs';
import { Registry } from '../shared/registry.mjs';
import { play } from '../shared/requests.mjs';

const MAX_REQUEST_BYTES = 4096;
const SLOT = 1;         // there is only one now

const { TABLE_NAME, CLUSTER, SERVICE } = process.env;
const registry = new Registry({
    client: DynamoDBDocumentClient.from(new DynamoDBClient()), table: TABLE_NAME,
});
const ecs = new ECSClient();

const answer = (statusCode, body) => ({
    statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    body: JSON.stringify(body),
});

function parse({ body = '', isBase64Encoded }) {
    const text = isBase64Encoded ? Buffer.from(body, 'base64').toString() : body;
    if (text.length > MAX_REQUEST_BYTES)
        refuse('That request is too long.', { status: 413 });
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

const start = () => ecs.send(new UpdateServiceCommand({
    cluster: CLUSTER, service: SERVICE, desiredCount: 1,
}));

export async function handler(event) {
    try {
        await play({ body: parse(event), registry });
        return answer(200, { server: await registry.findServer({ slot: SLOT, start }) });
    } catch (err) {
        if (err instanceof PlayerError)
            return answer(err.status, { error: err.message });
        console.error(err.stack);
        return answer(500, { error: 'Something went wrong on the server.' });
    }
}
