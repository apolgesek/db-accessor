import {
  ApiGatewayManagementApiClient,
  GoneException,
  PostToConnectionCommand,
} from '@aws-sdk/client-apigatewaymanagementapi';
import { DeleteItemCommand, DynamoDBClient, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { SQSEvent } from 'aws-lambda';
import { SessionService } from '../../shared/session-service';
import { SessionUnavailableError } from '../../shared/session-store';
import { captureLogs } from '../../shared/testing/captured-logs';
import { InMemorySessionStore } from '../../shared/testing/in-memory-session-store';
import { activeSessionRecord } from '../../shared/testing/session-records';
import { createWebSocketClient, DynamoDbNotificationStore, LambdaHandler, WebSocketNotifier } from './main';

const NOW = 1_800_000_000_000;

const active = connection('connection-active', 'lineage-1');
const activeElsewhere = connection('connection-elsewhere', 'lineage-2');

describe('request status notification worker', () => {
  let sessions: InMemorySessionStore;
  let connections: Record<string, string>[];
  let ddbSend: jest.Mock;
  let post: jest.Mock;
  let handler: LambdaHandler;
  let logged: () => string;

  beforeEach(() => {
    process.env.COGNITO_CLIENT_ID = 'web-client';
    process.env.METRICS_NAMESPACE = 'db-accessor-test';
    logged = captureLogs();

    sessions = new InMemorySessionStore();
    sessions.records.set('lineage-1', activeSessionRecord(NOW));
    sessions.records.set('lineage-2', activeSessionRecord(NOW, { sessionId: 'lineage-2' }));
    connections = [active];
    ddbSend = jest.fn(async (command) =>
      command instanceof QueryCommand ? { Items: connections.map((item) => marshall(item)) } : {},
    );
    post = jest.fn().mockResolvedValue({});
    handler = new LambdaHandler(
      new DynamoDbNotificationStore({ send: ddbSend } as unknown as DynamoDBClient, 'notifications', 'connections'),
      new WebSocketNotifier({ send: post } as unknown as ApiGatewayManagementApiClient),
      new SessionService(sessions, () => NOW),
    );
  });

  afterEach(() => {
    delete process.env.COGNITO_CLIENT_ID;
    delete process.env.METRICS_NAMESPACE;
    jest.restoreAllMocks();
  });

  const deliveredTo = () => post.mock.calls.map(([command]) => (command as PostToConnectionCommand).input.ConnectionId);
  const storedNotifications = () =>
    ddbSend.mock.calls.map(([command]) => command).filter((command) => command instanceof PutItemCommand);

  test('delivers a revocation with its comment', async () => {
    const event = { ...statusEvent, eventType: 'RequestRevoked', status: 'REVOKED' };

    await handler.handle(createEvent(JSON.stringify({ ...event, request: { ...event.request, comment: 'Mistake' } })));

    const [message] = post.mock.calls.map(([command]) =>
      JSON.parse(Buffer.from((command as PostToConnectionCommand).input.Data as Uint8Array).toString()),
    );
    expect(message.notification).toMatchObject({ status: 'REVOKED', comment: 'Mistake' });
    expect(storedNotifications()).toHaveLength(1);
  });

  test('delivers to the active session only, and still stores the notification, when another one expired', async () => {
    connections = [connection('connection-expired', 'lineage-2'), active];
    sessions.records.set('lineage-2', activeSessionRecord(NOW, { sessionId: 'lineage-2', idleExpiresAt: NOW }));

    await expect(handler.handle(createEvent())).resolves.toEqual({ batchItemFailures: [] });

    expect(deliveredTo()).toEqual(['connection-active']);
    expect(JSON.parse(Buffer.from(post.mock.calls[0][0].input.Data).toString())).toMatchObject({
      type: 'REQUEST_STATUS_CHANGED',
      notification: { userId: 'user-1', status: 'APPROVED' },
    });
    expect(storedNotifications()).toHaveLength(1);
    expect(storedNotifications()[0].input).toMatchObject({
      TableName: 'notifications',
      Item: { userId: { S: 'user-1' }, status: { S: 'APPROVED' } },
    });
    expect(sessions.records.get('lineage-1')).toEqual(activeSessionRecord(NOW));
  });

  test.each([
    ['was explicitly ended', activeSessionRecord(NOW, { invalidatedAt: NOW - 1000 })],
    ['belongs to another subject', activeSessionRecord(NOW, { ownerSub: 'sub-2' })],
    ['belongs to another client', activeSessionRecord(NOW, { clientId: 'other-client' })],
    ['no longer exists', undefined],
  ])('skips a connection as success when its session %s', async (_, record) => {
    sessions.records.delete('lineage-1');
    if (record) sessions.records.set('lineage-1', record);

    await expect(handler.handle(createEvent())).resolves.toEqual({ batchItemFailures: [] });

    expect(post).not.toHaveBeenCalled();
    expect(storedNotifications()).toHaveLength(1);
  });

  test.each([
    ['session and owner', { connectionId: 'connection-legacy' }],
    ['session', { connectionId: 'connection-legacy', ownerSub: 'sub-1' }],
    ['owner', { connectionId: 'connection-legacy', sessionId: 'lineage-1' }],
  ])('skips a legacy connection stored without its %s', async (_, legacy) => {
    connections = [legacy, active];

    await expect(handler.handle(createEvent())).resolves.toEqual({ batchItemFailures: [] });

    expect(deliveredTo()).toEqual(['connection-active']);
  });

  test('fails the record when one session cannot be checked, after delivering to the others', async () => {
    connections = [active, activeElsewhere];
    const get = sessions.get.bind(sessions);
    jest.spyOn(sessions, 'get').mockImplementation(async (sessionId) => {
      if (sessionId === 'lineage-1') throw new SessionUnavailableError();
      return get(sessionId);
    });
    let delivered = false;
    post.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      delivered = true;
    });

    await expect(handler.handle(createEvent())).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: 'message-1' }],
    });

    expect(deliveredTo()).toEqual(['connection-elsewhere']);
    expect(delivered).toBe(true);
    expect(logged()).toContain('"OperationalFailures":1');
    expect(logged()).toContain('SessionUnavailableError');
    expect(logged()).toContain('message-1');
    expect(logged()).not.toContain('lineage-1');
  });

  test('logs why each destination was skipped or failed', async () => {
    connections = [connection('connection-expired', 'lineage-3'), active, activeElsewhere];
    sessions.records.set('lineage-3', activeSessionRecord(NOW, { sessionId: 'lineage-3', idleExpiresAt: NOW }));
    post.mockRejectedValueOnce(new TypeError('first')).mockRejectedValueOnce(new RangeError('second'));

    await handler.handle(createEvent());

    const lines = logged()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter(({ operation }) => operation === 'deliver');
    expect(lines).toHaveLength(3);
    for (const [outcome, reason] of [
      ['skipped', 'SESSION_EXPIRED'],
      ['failed', 'TypeError'],
      ['failed', 'RangeError'],
    ]) {
      expect(lines).toContainEqual(
        expect.objectContaining({ outcome, reason, messageId: 'message-1', latencyMs: expect.any(Number) }),
      );
    }
  });

  test('checks the session again when the record is retried', async () => {
    sessions.unavailable = true;
    await expect(handler.handle(createEvent())).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: 'message-1' }],
    });

    sessions.unavailable = false;
    sessions.records.set('lineage-1', activeSessionRecord(NOW, { idleExpiresAt: NOW }));
    await expect(handler.handle(createEvent())).resolves.toEqual({ batchItemFailures: [] });

    expect(post).not.toHaveBeenCalled();
  });

  test('fails the record when a send fails, after delivering to the others', async () => {
    connections = [active, activeElsewhere];
    post.mockRejectedValueOnce(new Error('timeout'));

    await expect(handler.handle(createEvent())).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: 'message-1' }],
    });

    expect(deliveredTo()).toEqual(['connection-active', 'connection-elsewhere']);
  });

  test('forgets a connection that is gone', async () => {
    post.mockRejectedValue(new GoneException({ message: 'gone', $metadata: {} }));

    await expect(handler.handle(createEvent())).resolves.toEqual({ batchItemFailures: [] });

    const deletes = ddbSend.mock.calls.map(([command]) => command).filter((c) => c instanceof DeleteItemCommand);
    expect(deletes.map((command) => command.input)).toEqual([
      { TableName: 'connections', Key: { connectionId: { S: 'connection-active' } } },
    ]);
  });

  test('fails the record instead of skipping every connection when the web client is not configured', async () => {
    delete process.env.COGNITO_CLIENT_ID;

    await expect(handler.handle(createEvent())).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: 'message-1' }],
    });
  });

  test('fails an unreadable record without logging its content', async () => {
    await expect(handler.handle(createEvent('customer-4711'))).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: 'message-1' }],
    });

    expect(logged()).toContain('SyntaxError');
    expect(logged()).not.toContain('customer');
  });

  test('sends with a single attempt, so that only a fresh session check can lead to another one', async () => {
    process.env.AWS_REGION ??= 'eu-central-1';

    await expect(createWebSocketClient().config.maxAttempts()).resolves.toBe(1);
  });
});

function connection(connectionId: string, sessionId: string): Record<string, string> {
  return { connectionId, userId: 'user-1', sessionId, ownerSub: 'sub-1' };
}

const statusEvent = {
  version: 1,
  eventType: 'RequestApproved',
  status: 'APPROVED',
  decidedAt: '2026-12-28T12:00:00.000Z',
  actor: { username: 'admin-1' },
  request: {
    pk: 'USER#user-1',
    sk: 'REQUEST#request-7',
    userId: 'user-1',
    accountId: '123456789012',
    region: 'eu-central-1',
    table: 'Customers',
    targetPk: 'CUSTOMER#1',
    reason: 'support',
  },
};

function createEvent(body = JSON.stringify(statusEvent)): SQSEvent {
  return { Records: [{ messageId: 'message-1', body }] } as unknown as SQSEvent;
}
