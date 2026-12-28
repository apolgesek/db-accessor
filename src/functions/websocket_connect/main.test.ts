import { DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { APIGatewayProxyEvent } from 'aws-lambda';
import { SessionService } from '../../shared/session-service';
import { InMemorySessionStore } from '../../shared/testing/in-memory-session-store';
import { activeSessionRecord } from '../../shared/testing/session-records';
import { LambdaHandler } from './main';

const NOW = 1_800_000_000_000;

describe('websocket connect', () => {
  let store: InMemorySessionStore;
  let send: jest.Mock;
  let handler: LambdaHandler;
  let logged: () => string;

  beforeEach(() => {
    process.env.COGNITO_CLIENT_ID = 'web-client';
    process.env.USERNAME_PREFIX = 'external-idp_';
    process.env.METRICS_NAMESPACE = 'db-accessor-test';
    process.env.WEBSOCKET_CONNECTIONS_TABLE_NAME = 'connections';
    const spies = (['log', 'info', 'warn', 'error'] as const).map((level) =>
      jest.spyOn(console, level).mockImplementation(),
    );
    logged = () => spies.flatMap((spy) => spy.mock.calls.flat().map(String)).join('\n');
    store = new InMemorySessionStore();
    send = jest.fn().mockResolvedValue({});
    handler = new LambdaHandler({ send } as unknown as DynamoDBClient, new SessionService(store, () => NOW));
  });

  afterEach(() => {
    delete process.env.METRICS_NAMESPACE;
    delete process.env.WEBSOCKET_CONNECTIONS_TABLE_NAME;
    jest.restoreAllMocks();
  });

  test('stores the connection with its session and owner, and no token, without extending the session', async () => {
    store.records.set('lineage-1', activeSessionRecord(NOW));

    const result = await handler.handle(createEvent());

    expect(result.statusCode).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0][0];
    expect(command).toBeInstanceOf(PutItemCommand);
    expect(command.input).toEqual({
      TableName: 'connections',
      Item: {
        connectionId: { S: 'connection-1' },
        userId: { S: 'user-1' },
        sessionId: { S: 'lineage-1' },
        ownerSub: { S: 'sub-1' },
        connectedAt: { S: expect.any(String) },
        ttl: { N: expect.any(String) },
      },
    });
    expect(store.records.get('lineage-1')).toEqual(activeSessionRecord(NOW));
  });

  test.each([
    ['expired since the authorizer admitted it', { idleExpiresAt: NOW }],
    ['was explicitly ended since the authorizer admitted it', { invalidatedAt: NOW }],
    ['belongs to another subject', { ownerSub: 'sub-2' }],
    ['does not exist', undefined],
  ])('refuses the connection without storing it when its session %s', async (_, overrides) => {
    if (overrides) store.records.set('lineage-1', activeSessionRecord(NOW, overrides));

    const result = await handler.handle(createEvent());

    expect(result.statusCode).toBe(401);
    expect(send).not.toHaveBeenCalled();
  });

  test('refuses the connection without storing it when the authorizer passed no session identity', async () => {
    const result = await handler.handle(createEvent({ principalId: 'user-1', username: 'user-1', sub: 'sub-1' }));

    expect(result.statusCode).toBe(401);
    expect(send).not.toHaveBeenCalled();
  });

  test('refuses the connection and counts the failure when the session store is unavailable', async () => {
    store.unavailable = true;

    const result = await handler.handle(createEvent());

    expect(result.statusCode).toBe(503);
    expect(send).not.toHaveBeenCalled();
    expect(logged()).toContain('"OperationalFailures":1');
    expect(logged()).not.toContain('lineage-1');
  });
});

// The context the authorizer returns, as API Gateway passes it on.
const authorizerContext = {
  principalId: 'user-1',
  integrationLatency: 12,
  username: 'user-1',
  sub: 'sub-1',
  groups: 'USER',
  token_use: 'access',
  client_id: 'web-client',
  origin_jti: 'lineage-1',
};

function createEvent(authorizer: Record<string, unknown> = authorizerContext): APIGatewayProxyEvent {
  return {
    requestContext: { requestId: 'request-1', connectionId: 'connection-1', authorizer },
  } as unknown as APIGatewayProxyEvent;
}
