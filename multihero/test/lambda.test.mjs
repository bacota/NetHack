// The Lambda (lambda/index.mjs) with DynamoDB Local and a stand-in for ECS.
// test/registry.test.mjs has what it decides about games, and which states of
// the container are which.

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Registry } from '../shared/registry.mjs';
import { isDynamoMissing, startDynamo, startServices } from './lib/aws.mjs';

let dynamo;
before(async () => { dynamo = isDynamoMissing ? null : await startDynamo(); });
after(() => dynamo?.stop());

let count = 0;
async function load(t) {
    const services = await startServices();
    t.after(() => services.stop());
    const table = await dynamo.createTable();
    Object.assign(process.env, {
        AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test', AWS_REGION: 'us-east-1',
        AWS_MAX_ATTEMPTS: '1', AWS_ENDPOINT_URL_DYNAMODB: dynamo.settings.endpoint,
        AWS_ENDPOINT_URL_ECS: services.url, TABLE_NAME: table, CLUSTER: 'c', SERVICE: 's',
    });
    // it reads the environment when it is loaded
    const { handler } = await import(`../lambda/index.mjs?${++count}`);
    return {
        services, registry: new Registry({ client: dynamo.client, table }),
        async ask(request) {
            const { statusCode, headers, body } = await handler({ body: JSON.stringify(request) });
            assert.equal(headers['content-type'], 'application/json');
            return [statusCode, JSON.parse(body)];
        },
        handler,
    };
}

const STARTING = [200, { server: 'starting' }];
const START = 'c s 1';
const create = (game, more) => ({ action: 'create', game, players: 2, ...more });

describe('the Lambda', { skip: isDynamoMissing }, () => {
    test('creates games and starts the container once', async (t) => {
        const { ask, services, registry } = await load(t);
        const answers = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((game) => ask(create(game))));
        assert.deepEqual(answers, Array(5).fill(STARTING));
        assert.deepEqual(services.calls, [START]);
        assert.deepEqual(await ask({ action: 'join', game: 'A' }), STARTING);
        const me = { slot: 1, id: 'one' };
        await registry.takeSlot({ ...me, leaseMs: 60_000 });
        assert.deepEqual(await ask({ action: 'join', game: 'A' }), STARTING);
        await registry.setSlotState({ ...me, from: 'starting', to: 'ready' });
        assert.deepEqual(await ask({ action: 'join', game: 'A' }), [200, { server: 'ready' }]);
        await registry.setSlotState({ ...me, from: 'ready', to: 'stopping' });
        assert.deepEqual(await ask({ action: 'join', game: 'A' }), STARTING);
        assert.deepEqual(services.calls, [START]);
        await registry.leaveSlot(me);
        assert.deepEqual(await ask({ action: 'join', game: 'A' }), STARTING);
        assert.deepEqual(services.calls, [START, START]);
    });

    test('refuses without starting anything', async (t) => {
        const { ask, services, handler } = await load(t);
        const status = async (request) => (await ask(request))[0];
        assert.deepEqual(await ask({ action: 'join', game: 'nothing' }),
                         [404, { error: 'There is no game called "nothing".' }]);
        assert.equal(await status(create('a/b')), 400);
        assert.equal(await status(create('a', { players: 7 })), 400);
        assert.equal(await status(create('a', { isDebug: true })), 400);
        assert.equal(await status(null), 400);
        assert.equal(await status(create('x'.repeat(5000))), 413);
        for (const event of [{}, { body: '{' }, { body: '[]' }, { body: '"x"' }])
            assert.equal((await handler(event)).statusCode, 400);
        assert.deepEqual(services.calls, []);
        const body = Buffer.from(JSON.stringify(create('a'))).toString('base64');
        assert.equal((await handler({ body, isBase64Encoded: true })).statusCode, 200);
        assert.equal(await status(create('A')), 409);
    });

    test('ECS doesn\'t answer as it should, and the next request tries again', async (t) => {
        const { ask, services } = await load(t);
        const logged = t.mock.method(console, 'error', () => {});
        services.before = async () => 500;
        assert.equal((await ask(create('a', { requestId: 'r' })))[0], 500);
        assert.equal(logged.mock.callCount(), 1);
        services.before = async () => {};
        // the page didn't get an answer and repeats the same request
        assert.deepEqual(await ask(create('a', { requestId: 'r' })), STARTING);
        assert.deepEqual(services.calls, [START, START]);
    });
});
