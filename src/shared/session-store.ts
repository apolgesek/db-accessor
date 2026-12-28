import { DynamoDBClient, GetItemCommand, PutItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { RevokedSessionRecord, SessionClaims, SessionRecord } from './session-policy';

// Thrown when the sessions table cannot be read or written; callers map it to 503 SESSION_UNAVAILABLE.
export class SessionUnavailableError extends Error {
  constructor() {
    super('Session store unavailable');
    this.name = 'SessionUnavailableError';
  }
}

export interface SessionStore {
  // Writes the record only if no row exists for its session ID; returns false when one does.
  create(record: SessionRecord): Promise<boolean>;
  // Strongly consistent read.
  get(sessionId: string): Promise<SessionRecord | undefined>;
  // Moves the idle deadline to `idleExpiresAt` and increments the revision, only while the row is bound to these
  // claims, not invalidated, active at `now`, and its deadline is earlier. Returns the updated row, or undefined
  // when the condition fails.
  extend(claims: SessionClaims, now: number, idleExpiresAt: number): Promise<SessionRecord | undefined>;
  // Marks the row as invalidated and increments its revision, keeping everything it already holds, including an
  // earlier invalidation. Writes the given record when there is no row; leaves a row of another owner alone.
  invalidate(revoked: RevokedSessionRecord): Promise<void>;
}

type SessionStoreClients = { reads: DynamoDBClient; writes: DynamoDBClient };

const REQUEST_TIMEOUT_MS = 2_000;

// Lambda drops connections that idled while it was frozen, and the next request on one fails. A read is sent again.
// A write is not, as a replay would carry the old `now` it was computed with, so it never uses a kept connection.
// Reads and writes together must fit the Lambda timeout: a table that hangs is then reported as unavailable.
function createSessionStoreClients(): SessionStoreClients {
  const region = process.env.AWS_REGION;
  const timeouts = { requestTimeout: REQUEST_TIMEOUT_MS, throwOnRequestTimeout: true };
  const newConnections = { httpAgent: { keepAlive: false }, httpsAgent: { keepAlive: false } };
  return {
    reads: new DynamoDBClient({ region, maxAttempts: 2, requestHandler: timeouts }),
    writes: new DynamoDBClient({ region, maxAttempts: 1, requestHandler: { ...timeouts, ...newConnections } }),
  };
}

// The store the Lambdas use.
export function createDynamoDbSessionStore(): DynamoDbSessionStore {
  return new DynamoDbSessionStore(createSessionStoreClients(), process.env.SESSIONS_TABLE_NAME ?? '');
}

export class DynamoDbSessionStore implements SessionStore {
  constructor(
    private readonly clients: SessionStoreClients,
    private readonly tableName: string,
  ) {}

  async create(record: SessionRecord): Promise<boolean> {
    try {
      await this.clients.writes.send(
        new PutItemCommand({
          TableName: this.tableName,
          Item: marshall(record, { removeUndefinedValues: true }),
          ConditionExpression: 'attribute_not_exists(sessionId)',
        }),
      );
      return true;
    } catch (err) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
      throw new SessionUnavailableError();
    }
  }

  async get(sessionId: string): Promise<SessionRecord | undefined> {
    try {
      const { Item } = await this.clients.reads.send(
        new GetItemCommand({ TableName: this.tableName, Key: { sessionId: { S: sessionId } }, ConsistentRead: true }),
      );
      return Item ? (unmarshall(Item) as SessionRecord) : undefined;
    } catch {
      throw new SessionUnavailableError();
    }
  }

  async extend(claims: SessionClaims, now: number, idleExpiresAt: number): Promise<SessionRecord | undefined> {
    try {
      const { Attributes } = await this.clients.writes.send(
        new UpdateItemCommand({
          TableName: this.tableName,
          Key: { sessionId: { S: claims.sessionId } },
          UpdateExpression: 'SET idleExpiresAt = :idleExpiresAt ADD revision :one',
          ConditionExpression:
            'ownerSub = :ownerSub AND clientId = :clientId AND attribute_not_exists(invalidatedAt) ' +
            'AND idleExpiresAt > :now AND idleExpiresAt < :idleExpiresAt',
          ExpressionAttributeValues: marshall({
            ':idleExpiresAt': idleExpiresAt,
            ':one': 1,
            ':ownerSub': claims.ownerSub,
            ':clientId': claims.clientId,
            ':now': now,
          }),
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes ? (unmarshall(Attributes) as SessionRecord) : undefined;
    } catch (err) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return undefined;
      throw new SessionUnavailableError();
    }
  }

  async invalidate(revoked: RevokedSessionRecord): Promise<void> {
    try {
      await this.clients.writes.send(
        new UpdateItemCommand({
          TableName: this.tableName,
          Key: { sessionId: { S: revoked.sessionId } },
          UpdateExpression:
            'SET invalidatedAt = if_not_exists(invalidatedAt, :invalidatedAt), ' +
            'ownerSub = if_not_exists(ownerSub, :ownerSub), ' +
            'clientId = if_not_exists(clientId, :clientId), ' +
            'userId = if_not_exists(userId, :userId), ' +
            'createdAt = if_not_exists(createdAt, :createdAt), ' +
            'idleExpiresAt = if_not_exists(idleExpiresAt, :idleExpiresAt), ' +
            '#ttl = if_not_exists(#ttl, :ttl) ' +
            'ADD revision :one',
          ConditionExpression: 'attribute_not_exists(sessionId) OR ownerSub = :ownerSub',
          ExpressionAttributeNames: { '#ttl': 'ttl' }, // reserved word
          ExpressionAttributeValues: marshall({
            ':invalidatedAt': revoked.invalidatedAt,
            ':ownerSub': revoked.ownerSub,
            ':clientId': revoked.clientId,
            ':userId': revoked.userId,
            ':createdAt': revoked.createdAt,
            ':idleExpiresAt': revoked.idleExpiresAt,
            ':ttl': revoked.ttl,
            ':one': 1,
          }),
        }),
      );
    } catch (err) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return;
      throw new SessionUnavailableError();
    }
  }
}
