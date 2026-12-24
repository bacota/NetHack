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

export const freePort = () => new Promise((resolve) => {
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

// The services that cloud.mjs talks to, as far as it does.  pending: how
// often Route 53 still says that a change isn't done.  calls: what was asked.
// before(call) may wait, or return a status to fail with.
export async function startServices() {
    const services = { calls: [], pending: 1, before: async () => {} };
    const send = (res, type, text) => res.writeHead(200, { 'content-type': type }).end(text);
    const xml = (body) => `<?xml version="1.0"?>${body}`;
    const change = (status) => `<ChangeInfo><Id>/change/C1</Id><Status>${status}</Status>`
        + '<SubmittedAt>2026-12-24T00:00:00Z</SubmittedAt></ChangeInfo>';
    const server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req)
            chunks.push(chunk);
        const body = Buffer.concat(chunks).toString();
        const { pathname } = new URL(req.url, 'http://x');
        const call = (name) => {
            services.calls.push(name);
            return services.before(name);
        };
        let status;
        if (pathname === '/metadata/task') {
            send(res, 'application/json', JSON.stringify({ Containers: [{ Networks: [{
                IPv4Addresses: ['10.0.1.7'], MACAddress: '0a:00:00:00:00:07',
            }] }] }));
        } else if (/Action=DescribeNetworkInterfaces/.test(body)) {
            const isAsked = /10\.0\.1\.7/.test(body) && /0a%3A00%3A00%3A00%3A00%3A07/.test(body);
            send(res, 'text/xml', xml(`<DescribeNetworkInterfacesResponse><networkInterfaceSet>${isAsked
                ? '<item><association><publicIp>203.0.113.7</publicIp></association></item>' : ''
            }</networkInterfaceSet></DescribeNetworkInterfacesResponse>`));
        } else if (pathname.endsWith('/rrset') || pathname.endsWith('/rrset/')) {
            const value = (name) => new RegExp(`<${name}>([^<]*)`).exec(body)?.[1];
            status = await call(`${value('Action')} ${value('Name')} ${value('TTL')} ${value('Value')}`);
            if (status)
                res.writeHead(status, { 'content-type': 'text/xml' }).end(xml(
                    '<ErrorResponse><Error><Code>AccessDenied</Code><Message>not allowed</Message></Error></ErrorResponse>'));
            else
                send(res, 'text/xml', xml(`<ChangeResourceRecordSetsResponse>${change('PENDING')
                }</ChangeResourceRecordSetsResponse>`));
        } else if (pathname.includes('/change/')) {
            const isDone = services.pending-- <= 0;
            send(res, 'text/xml', xml(`<GetChangeResponse>${change(isDone ? 'INSYNC' : 'PENDING')}</GetChangeResponse>`));
        } else if (/UpdateService$/.test(req.headers['x-amz-target'])) {
            const { cluster, service, desiredCount } = JSON.parse(body);
            status = await call(`${cluster} ${service} ${desiredCount}`);
            if (status)
                res.writeHead(status, { 'content-type': 'application/x-amz-json-1.1' })
                    .end('{"__type":"ServerException"}');
            else
                send(res, 'application/x-amz-json-1.1', '{}');
        } else {
            services.calls.push(`unknown: ${req.method} ${req.url} ${body}`);
            res.writeHead(400).end();
        }
    });
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    services.url = `http://127.0.0.1:${server.address().port}`;
    services.stop = () => {
        server.closeAllConnections();
        server.close();
    };
    return services;
}
