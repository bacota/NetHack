// The table on DynamoDB, used by the Lambda and by the server's container:
// the records of the games (requests.mjs) and of the containers.  Whatever
// two of them might do at once is a conditional write, so that only one of
// them succeeds.
//
// Keys (pk): "game#NAME" and "server#SLOT".  A game has besides its record
//   owner      { id, slot } of the container that has it open
//   expiresAt  when DynamoDB may delete it, once it has ended
// A container has a slot, of which there is one for now:
//   id           random
//   state        starting, ready, stopping or stopped
//   leaseUntil   unless it is renewed, the container is dead after this
//   requestedAt  when the Lambda asked for a container
// Times in records of containers are milliseconds.

import {
    GetCommand, PutCommand, TransactWriteCommand, UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { LostError } from './errors.mjs';
import { WEEK_MS } from './requests.mjs';

const KEEP_ENDED_MS = 30 * 24 * 3600 * 1000;
// a container that has been asked for and hasn't come by then won't
const START_MS = 2 * 60_000;

const gameKey = (key) => ({ pk: `game#${key}` });
const serverKey = (slot) => ({ pk: `server#${slot}` });

// whether the write was refused because its condition isn't fulfilled, or
// because somebody else is just writing the same
const isRefused = (err) => err.name === 'ConditionalCheckFailedException'
    || (err.name === 'TransactionCanceledException' && err.CancellationReasons?.some(
        ({ Code }) => Code === 'ConditionalCheckFailed' || Code === 'TransactionConflict'));

// { state: 'x' } as "#state" and ":state"; many plain names are reserved
const names = (...list) => Object.fromEntries(list.map((name) => [`#${name}`, name]));

export class Registry {
    #client;
    #table;

    // client: a DynamoDBDocumentClient
    constructor({ client, table }) {
        this.#client = client;
        this.#table = table;
    }

    async #get(key) {
        const { Item } = await this.#client.send(new GetCommand({
            TableName: this.#table, Key: key, ConsistentRead: true,
        }));
        return Item ?? null;
    }

    // false if the condition isn't fulfilled
    async #tryTo(command) {
        try {
            await this.#client.send(command);
            return true;
        } catch (err) {
            if (isRefused(err))
                return false;
            throw err;
        }
    }

    // --- games

    async #getGame(key) {
        const item = await this.#get(gameKey(key));
        if (!item)
            return null;
        const { pk, ...record } = item;
        return record;
    }

    find(key) {
        return this.#getGame(key);
    }

    // false if there is a game with that name after all; the condition is
    // isNameFree()
    create({ record, now }) {
        return this.#tryTo(new PutCommand({
            TableName: this.#table, Item: { ...gameKey(record.key), ...record },
            ConditionExpression: 'attribute_not_exists(pk) OR #state = :ended'
                + ' OR (attribute_type(#saved, :null) AND #usedAt < :weekAgo)',
            ExpressionAttributeNames: names('state', 'saved', 'usedAt'),
            ExpressionAttributeValues: {
                ':ended': 'ended', ':null': 'NULL', ':weekAgo': new Date(now - WEEK_MS).toISOString(),
            },
        }));
    }

    // Makes a container the owner of a game, if it still has its slot, and
    // if the game has no other owner that is alive.  Returns the record with
    // its last owner, or null if there is no such game.
    async claim({ key, owner, now = Date.now() }) {
        const before = await this.#getGame(key);
        if (!before || before.state === 'ended')
            return null;
        const old = before.owner;
        const isMine = old?.id === owner.id;
        const items = [{
            Update: {
                TableName: this.#table, Key: gameKey(key),
                UpdateExpression: 'SET #owner = :owner',
                ConditionExpression: `#id = :game AND ${old ? '#owner.#id = :old' : 'attribute_not_exists(#owner)'}`,
                ExpressionAttributeNames: names('id', 'owner'),
                ExpressionAttributeValues: {
                    ':owner': owner, ':game': before.id, ...(old ? { ':old': old.id } : {}),
                },
            },
        }, {
            ConditionCheck: {
                TableName: this.#table, Key: serverKey(owner.slot),
                ConditionExpression: '#id = :me AND #leaseUntil > :now',
                ExpressionAttributeNames: names('id', 'leaseUntil'),
                ExpressionAttributeValues: { ':me': owner.id, ':now': now },
            },
        }];
        // whoever had our slot before us is gone
        if (old && !isMine && old.slot !== owner.slot)
            items.push({
                ConditionCheck: {
                    TableName: this.#table, Key: serverKey(old.slot),
                    ConditionExpression: 'attribute_not_exists(pk) OR #id <> :old'
                        + ' OR #leaseUntil < :now OR #state = :stopped',
                    ExpressionAttributeNames: names('id', 'leaseUntil', 'state'),
                    ExpressionAttributeValues: { ':old': old.id, ':now': now, ':stopped': 'stopped' },
                },
            });
        if (!await this.#tryTo(new TransactWriteCommand({ TransactItems: items })))
            throw new LostError(`another server has the game "${before.name}"`);
        // the old owner may have written it after we had read it
        return { ...await this.#getGame(key), owner: old };
    }

    // hasOwner: false to give it up
    async update({ record, owner, hasOwner = true, now = Date.now() }) {
        const isWritten = await this.#tryTo(new PutCommand({
            TableName: this.#table,
            Item: {
                ...gameKey(record.key), ...record,
                ...(hasOwner ? { owner } : {}),
                ...(record.state === 'ended'
                    ? { expiresAt: Math.ceil((now + KEEP_ENDED_MS) / 1000) } : {}),
            },
            ConditionExpression: '#id = :game AND #owner.#id = :me',
            ExpressionAttributeNames: names('id', 'owner'),
            ExpressionAttributeValues: { ':game': record.id, ':me': owner.id },
        }));
        if (!isWritten)
            throw new LostError(`the game "${record.name}" belongs to another server now`);
    }

    // --- containers

    // For the Lambda: ready, or starting.  start() is called if nobody else
    // has just done so.
    async findServer({ slot, start, now = Date.now() }) {
        const server = await this.#get(serverKey(slot));
        const isAlive = server?.leaseUntil > now;
        if (isAlive)            // else it is starting, or about to be gone
            return server.state === 'ready' ? 'ready' : 'starting';
        if (await this.#tryTo(new UpdateCommand({
            TableName: this.#table, Key: serverKey(slot),
            UpdateExpression: 'SET #state = :starting, #requestedAt = :now REMOVE #leaseUntil',
            // that it is still as we have read it, and nobody has asked lately
            ConditionExpression: `(${server?.leaseUntil ? '#id = :id AND #leaseUntil = :until'
                : 'attribute_not_exists(#leaseUntil)'})`
                + ' AND (attribute_not_exists(#requestedAt) OR #requestedAt < :before OR #state <> :starting)',
            ExpressionAttributeNames: names('state', 'requestedAt', 'leaseUntil',
                                            ...(server?.leaseUntil ? ['id'] : [])),
            ExpressionAttributeValues: {
                ':starting': 'starting', ':now': now, ':before': now - START_MS,
                ...(server?.leaseUntil ? { ':id': server.id, ':until': server.leaseUntil } : {}),
            },
        }))) {
            try {
                await start();
            } catch (err) {
                // the next request shouldn't have to wait
                await this.#tryTo(new UpdateCommand({
                    TableName: this.#table, Key: serverKey(slot),
                    UpdateExpression: 'REMOVE #requestedAt',
                    ConditionExpression: '#requestedAt = :now',
                    ExpressionAttributeNames: names('requestedAt'),
                    ExpressionAttributeValues: { ':now': now },
                }));
                throw err;
            }
        }
        return 'starting';
    }

    // for a container; false if another one has the slot
    takeSlot({ slot, id, leaseMs, now = Date.now() }) {
        return this.#tryTo(new UpdateCommand({
            TableName: this.#table, Key: serverKey(slot),
            UpdateExpression: 'SET #id = :id, #state = :starting, #leaseUntil = :until',
            ConditionExpression: 'attribute_not_exists(#leaseUntil) OR #id = :id OR #leaseUntil < :now',
            ExpressionAttributeNames: names('id', 'state', 'leaseUntil'),
            ExpressionAttributeValues: {
                ':id': id, ':starting': 'starting', ':until': now + leaseMs, ':now': now,
            },
        }));
    }

    // for the container that has the slot; false if it has lost it
    renewSlot({ slot, id, leaseMs, now = Date.now() }) {
        return this.#tryTo(new UpdateCommand({
            TableName: this.#table, Key: serverKey(slot),
            UpdateExpression: 'SET #leaseUntil = :until',
            ConditionExpression: '#id = :id AND attribute_exists(#leaseUntil)',
            ExpressionAttributeNames: names('id', 'leaseUntil'),
            ExpressionAttributeValues: { ':id': id, ':until': now + leaseMs },
        }));
    }

    // to ready, or from there to stopping
    setSlotState({ slot, id, from, to }) {
        return this.#tryTo(new UpdateCommand({
            TableName: this.#table, Key: serverKey(slot),
            UpdateExpression: 'SET #state = :to',
            ConditionExpression: '#id = :id AND #state = :from AND attribute_exists(#leaseUntil)',
            ExpressionAttributeNames: names('id', 'state', 'leaseUntil'),
            ExpressionAttributeValues: { ':id': id, ':from': from, ':to': to },
        }));
    }

    // stopped: another container may start
    leaveSlot({ slot, id }) {
        return this.#tryTo(new UpdateCommand({
            TableName: this.#table, Key: serverKey(slot),
            UpdateExpression: 'SET #state = :stopped REMOVE #leaseUntil',
            ConditionExpression: '#id = :id',
            ExpressionAttributeNames: names('id', 'state', 'leaseUntil'),
            ExpressionAttributeValues: { ':id': id, ':stopped': 'stopped' },
        }));
    }
}
