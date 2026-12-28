import http from 'http';
import { AddressInfo } from 'net';
import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { SessionClaims, SessionRecord } from './session-policy';
import { createDynamoDbSessionStore, DynamoDbSessionStore, SessionUnavailableError } from './session-store';

const record: SessionRecord = {
  sessionId: 'lineage-1',
  ownerSub: 'sub-1',
  clientId: 'web-client',
  userId: 'user-1',
  createdAt: 1_800_000_000_000,
  idleExpiresAt: 1_800_000_900_000,
  revision: 1,
  ttl: 1_800_130_500,
};

const claims: SessionClaims = { sessionId: 'lineage-1', ownerSub: 'sub-1', clientId: 'web-client', userId: 'user-1' };

const revoked = { ...record, invalidatedAt: 1_800_000_060_000 };

describe('DynamoDB session store', () => {
  let send: jest.Mock;
  let store: DynamoDbSessionStore;

  beforeEach(() => {
    send = jest.fn();
    const client = { send } as unknown as DynamoDBClient;
    store = new DynamoDbSessionStore({ reads: client, writes: client }, 'sessions');
  });

  test('creates a row only when its session ID has none', async () => {
    send.mockResolvedValue({});

    await expect(store.create(record)).resolves.toBe(true);

    const command = send.mock.calls[0][0];
    expect(command).toBeInstanceOf(PutItemCommand);
    expect(command.input).toMatchObject({
      TableName: 'sessions',
      ConditionExpression: 'attribute_not_exists(sessionId)',
      Item: { sessionId: { S: 'lineage-1' }, idleExpiresAt: { N: '1800000900000' }, ttl: { N: '1800130500' } },
    });
  });

  test('reports an existing row as not created', async () => {
    send.mockRejectedValue(new ConditionalCheckFailedException({ message: 'exists', $metadata: {} }));

    await expect(store.create(record)).resolves.toBe(false);
  });

  test('reads with strong consistency', async () => {
    send.mockResolvedValue({
      Item: {
        sessionId: { S: 'lineage-1' },
        ownerSub: { S: 'sub-1' },
        clientId: { S: 'web-client' },
        userId: { S: 'user-1' },
        createdAt: { N: '1800000000000' },
        idleExpiresAt: { N: '1800000900000' },
        revision: { N: '1' },
        ttl: { N: '1800130500' },
      },
    });

    await expect(store.get('lineage-1')).resolves.toEqual(record);

    const command = send.mock.calls[0][0];
    expect(command).toBeInstanceOf(GetItemCommand);
    expect(command.input).toEqual({
      TableName: 'sessions',
      Key: { sessionId: { S: 'lineage-1' } },
      ConsistentRead: true,
    });
  });

  test('returns nothing for a lineage without a row', async () => {
    send.mockResolvedValue({});

    await expect(store.get('lineage-1')).resolves.toBeUndefined();
  });

  test('extends only an active, bound session whose deadline is earlier, in one conditional write', async () => {
    send.mockResolvedValue({
      Attributes: {
        sessionId: { S: 'lineage-1' },
        ownerSub: { S: 'sub-1' },
        clientId: { S: 'web-client' },
        userId: { S: 'user-1' },
        createdAt: { N: '1800000000000' },
        idleExpiresAt: { N: '1800000960000' },
        revision: { N: '2' },
        ttl: { N: '1800130500' },
      },
    });

    await expect(store.extend(claims, 1_800_000_060_000, 1_800_000_960_000)).resolves.toEqual({
      ...record,
      idleExpiresAt: 1_800_000_960_000,
      revision: 2,
    });

    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0][0];
    expect(command).toBeInstanceOf(UpdateItemCommand);
    expect(command.input).toEqual({
      TableName: 'sessions',
      Key: { sessionId: { S: 'lineage-1' } },
      UpdateExpression: 'SET idleExpiresAt = :idleExpiresAt ADD revision :one',
      ConditionExpression:
        'ownerSub = :ownerSub AND clientId = :clientId AND attribute_not_exists(invalidatedAt) ' +
        'AND idleExpiresAt > :now AND idleExpiresAt < :idleExpiresAt',
      ExpressionAttributeValues: {
        ':idleExpiresAt': { N: '1800000960000' },
        ':one': { N: '1' },
        ':ownerSub': { S: 'sub-1' },
        ':clientId': { S: 'web-client' },
        ':now': { N: '1800000060000' },
      },
      ReturnValues: 'ALL_NEW',
    });
  });

  test.each([
    [
      'a refused extension',
      () => send.mockRejectedValue(new ConditionalCheckFailedException({ message: 'refused', $metadata: {} })),
    ],
    ['a write that returns no row', () => send.mockResolvedValue({})],
  ])('reports %s as nothing extended', async (_, respond) => {
    respond();

    await expect(store.extend(claims, 1_800_000_060_000, 1_800_000_960_000)).resolves.toBeUndefined();
  });

  test('invalidates in one write that keeps an existing row and creates a missing one', async () => {
    send.mockResolvedValue({});

    await store.invalidate(revoked);

    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0][0];
    expect(command).toBeInstanceOf(UpdateItemCommand);
    expect(command.input).toEqual({
      TableName: 'sessions',
      Key: { sessionId: { S: 'lineage-1' } },
      UpdateExpression:
        'SET invalidatedAt = if_not_exists(invalidatedAt, :invalidatedAt), ' +
        'ownerSub = if_not_exists(ownerSub, :ownerSub), clientId = if_not_exists(clientId, :clientId), ' +
        'userId = if_not_exists(userId, :userId), createdAt = if_not_exists(createdAt, :createdAt), ' +
        'idleExpiresAt = if_not_exists(idleExpiresAt, :idleExpiresAt), #ttl = if_not_exists(#ttl, :ttl) ' +
        'ADD revision :one',
      ConditionExpression: 'attribute_not_exists(sessionId) OR ownerSub = :ownerSub',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: {
        ':invalidatedAt': { N: '1800000060000' },
        ':ownerSub': { S: 'sub-1' },
        ':clientId': { S: 'web-client' },
        ':userId': { S: 'user-1' },
        ':createdAt': { N: '1800000000000' },
        ':idleExpiresAt': { N: '1800000900000' },
        ':ttl': { N: '1800130500' },
        ':one': { N: '1' },
      },
    });
  });

  test("leaves another owner's row alone without failing the invalidation", async () => {
    send.mockRejectedValue(new ConditionalCheckFailedException({ message: 'refused', $metadata: {} }));

    await expect(store.invalidate(revoked)).resolves.toBeUndefined();
  });

  test.each([
    ['create', () => store.create(record)],
    ['get', () => store.get('lineage-1')],
    ['extend', () => store.extend(claims, 1_800_000_060_000, 1_800_000_960_000)],
    ['invalidate', () => store.invalidate(revoked)],
  ])('turns any other %s failure into SessionUnavailableError', async (_, call) => {
    send.mockRejectedValue(Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }));

    await expect(call()).rejects.toBeInstanceOf(SessionUnavailableError);
  });
});

describe('session store connections', () => {
  let server: http.Server;
  let respond: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  let requests: { operation: string; socket: unknown }[];
  let store: DynamoDbSessionStore;

  const answer = (res: http.ServerResponse) =>
    res.writeHead(200, { 'Content-Type': 'application/x-amz-json-1.0' }).end('{}');

  beforeEach(async () => {
    requests = [];
    server = http.createServer((req, res) => {
      requests.push({ operation: String(req.headers['x-amz-target']).split('.')[1], socket: req.socket });
      respond(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    jest.replaceProperty(process, 'env', {
      ...process.env,
      AWS_REGION: 'eu-central-1',
      AWS_ACCESS_KEY_ID: 'test',
      AWS_SECRET_ACCESS_KEY: 'test',
      AWS_ENDPOINT_URL_DYNAMODB: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      SESSIONS_TABLE_NAME: 'sessions',
    });
    store = createDynamoDbSessionStore();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  test('reads again when the connection kept from an earlier read was dropped', async () => {
    respond = (req, res) =>
      requests.filter(({ socket }) => socket === req.socket).length > 1 ? req.socket.destroy() : answer(res);

    await expect(store.get('lineage-1')).resolves.toBeUndefined();
    await expect(store.get('lineage-1')).resolves.toBeUndefined();

    expect(requests).toHaveLength(3);
  });

  test('never repeats a write, and sends each on a connection of its own', async () => {
    respond = (_req, res) => answer(res);
    await store.create(record);
    respond = (req) => req.socket.destroy();

    await expect(store.extend(claims, 1, 2)).rejects.toThrow(SessionUnavailableError);

    expect(requests.map(({ operation }) => operation)).toEqual(['PutItem', 'UpdateItem']);
    expect(requests[1].socket).not.toBe(requests[0].socket);
  });

  test('gives up on a table that does not answer, well within the Lambda timeout', async () => {
    respond = () => undefined;
    const startedAt = Date.now();

    await Promise.all([
      expect(store.get('lineage-1')).rejects.toThrow(SessionUnavailableError),
      expect(store.create(record)).rejects.toThrow(SessionUnavailableError),
    ]);

    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(requests.map(({ operation }) => operation).sort()).toEqual(['GetItem', 'GetItem', 'PutItem']);
  }, 10_000);
});
