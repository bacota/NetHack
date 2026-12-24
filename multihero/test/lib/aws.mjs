// What the tests use instead of AWS: DynamoDB Local (get-dynamodb-local.sh),
// and a server that knows as much of S3 as store-aws.mjs needs.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { createServer } from 'node:net';
import path from 'node:path';
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { cacheDir } from './build.mjs';

const CREDENTIALS = { accessKeyId: 'test', secretAccessKey: 'test' };
const REGION = 'us-east-1';
const directory = process.env.DYNAMODB_LOCAL ?? path.join(cacheDir, 'dynamodb-local');

// a reason for skipping the tests that need it, or false
export const isDynamoMissing = existsSync(path.join(directory, 'DynamoDBLocal.jar'))
    ? false : 'needs DynamoDB Local: run test/get-dynamodb-local.sh';

const freePort = () => new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        server.close(() => resolve(port));
    });
});

export async function startDynamo() {
    const port = await freePort();
    const child = spawn('java', [
        '--enable-native-access=ALL-UNNAMED', `-Djava.library.path=${directory}/DynamoDBLocal_lib`,
        '-jar', path.join(directory, 'DynamoDBLocal.jar'),
        '-inMemory', '-port', String(port), '-disableTelemetry',
    ], { stdio: 'ignore' });
    const settings = { endpoint: `http://127.0.0.1:${port}`, region: REGION, credentials: CREDENTIALS };
    const raw = new DynamoDBClient(settings);
    const client = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
    let tables = 0;
    const dynamo = {
        client, settings,
        async createTable() {
            const table = `games${++tables}`;
            await raw.send(new CreateTableCommand({
                TableName: table, BillingMode: 'PAY_PER_REQUEST',
                AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
                KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
            }));
            return table;
        },
        scan: async (table) => (await client.send(new ScanCommand({ TableName: table }))).Items,
        stop() {
            raw.destroy();
            child.kill();
        },
    };
    for (let i = 0; ; i++)
        try {
            await dynamo.createTable();
            return dynamo;
        } catch (err) {
            if (i > 50)
                throw err;
            await new Promise((resolve) => { setTimeout(resolve, 200); });
        }
}

// S3 with one bucket, in memory.  before({ method, key }) may wait, or
// return a status to fail with.
export async function startS3() {
    const objects = new Map();
    const s3 = { objects, before: async () => {}, requests: [] };
    const server = http.createServer(async (req, res) => {
        const key = decodeURIComponent(new URL(req.url, 'http://x').pathname).split('/').slice(2).join('/');
        const chunks = [];
        for await (const chunk of req)
            chunks.push(chunk);
        const { method } = req;
        s3.requests.push(`${method} ${key}`);
        const status = await s3.before({ method, key });
        if (status) {
            res.writeHead(status).end();
        } else if (method === 'PUT') {
            objects.set(key, Buffer.concat(chunks));
            res.writeHead(200, { etag: '"x"' }).end();
        } else if (method === 'DELETE') {
            objects.delete(key);
            res.writeHead(204).end();
        } else if (objects.has(key)) {
            const body = objects.get(key);
            res.writeHead(200, { 'content-length': body.length }).end(method === 'HEAD' ? undefined : body);
        } else {
            res.writeHead(404, { 'content-type': 'application/xml' })
                .end(method === 'HEAD' ? undefined : '<Error><Code>NoSuchKey</Code></Error>');
        }
    });
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    s3.settings = {
        endpoint: `http://127.0.0.1:${server.address().port}`, region: REGION, credentials: CREDENTIALS,
        forcePathStyle: true, maxAttempts: 1,
    };
    s3.client = new S3Client(s3.settings);
    s3.stop = () => {
        s3.client.destroy();
        server.closeAllConnections();
        server.close();
    };
    return s3;
}
