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

// The client must use `maxAttempts: 1`: an SDK retry would replay a write computed with an old `now`.
export function createSessionStoreClient(): DynamoDBClient {
  return new DynamoDBClient({ region: process.env.AWS_REGION, maxAttempts: 1 });
}

export class DynamoDbSessionStore implements SessionStore {
  constructor(
    private readonly ddbClient: DynamoDBClient,
    private readonly tableName: string,
  ) {}

  async create(record: SessionRecord): Promise<boolean> {
    try {
      await this.ddbClient.send(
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
      const { Item } = await this.ddbClient.send(
        new GetItemCommand({ TableName: this.tableName, Key: { sessionId: { S: sessionId } }, ConsistentRead: true }),
      );
      return Item ? (unmarshall(Item) as SessionRecord) : undefined;
    } catch {
      throw new SessionUnavailableError();
    }
  }

  async extend(claims: SessionClaims, now: number, idleExpiresAt: number): Promise<SessionRecord | undefined> {
    try {
      const { Attributes } = await this.ddbClient.send(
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
      await this.ddbClient.send(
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
