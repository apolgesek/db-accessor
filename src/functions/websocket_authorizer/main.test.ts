import { APIGatewayRequestAuthorizerEvent } from 'aws-lambda';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { JwtParseError } from 'aws-jwt-verify/error';
import { SessionService } from '../../shared/session-service';
import { InMemorySessionStore } from '../../shared/testing/in-memory-session-store';
import { sessionClaims } from '../../shared/testing/session-events';
import { activeSessionRecord } from '../../shared/testing/session-records';
import { LambdaHandler } from './main';

const NOW = 1_800_000_000_000;
const mockVerify = jest.fn();

jest.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: {
    create: jest.fn(() => ({ verify: mockVerify })),
  },
}));

describe('websocket authorizer', () => {
  let store: InMemorySessionStore;
  let handler: LambdaHandler;
  let logged: () => string;

  beforeEach(() => {
    process.env.COGNITO_USER_POOL_ID = 'eu-central-1_pool';
    process.env.COGNITO_CLIENT_ID = 'web-client';
    process.env.USERNAME_PREFIX = 'external-idp_';
    process.env.METRICS_NAMESPACE = 'db-accessor-test';
    const spies = (['log', 'info', 'warn', 'error'] as const).map((level) =>
      jest.spyOn(console, level).mockImplementation(),
    );
    logged = () => spies.flatMap((spy) => spy.mock.calls.flat().map(String)).join('\n');
    mockVerify.mockReset();
    store = new InMemorySessionStore();
    handler = new LambdaHandler(new SessionService(store, () => NOW));
  });

  afterEach(() => {
    delete process.env.METRICS_NAMESPACE;
    jest.restoreAllMocks();
  });

  test('allows the access token of an active session and passes its identity on, without extending it', async () => {
    store.records.set('lineage-1', activeSessionRecord(NOW));
    mockVerify.mockResolvedValue({ ...sessionClaims(), 'cognito:groups': ['USER'] });

    const result = await handler.handle(createEvent({ token: 'Bearer token-1' }));

    expect(mockVerify).toHaveBeenCalledWith('token-1');
    expect(result.principalId).toBe('user-1');
    expect(result.policyDocument.Statement[0].Effect).toBe('Allow');
    expect(result.context).toEqual({
      username: 'user-1',
      sub: 'sub-1',
      groups: 'USER',
      token_use: 'access',
      client_id: 'web-client',
      origin_jti: 'lineage-1',
    });
    expect(store.records.get('lineage-1')).toEqual(activeSessionRecord(NOW));
  });

  test('accepts only access tokens of the web client', async () => {
    mockVerify.mockResolvedValue(sessionClaims());

    await handler.handle(createEvent({ token: 'token-1' }));

    expect(CognitoJwtVerifier.create).toHaveBeenCalledWith({
      userPoolId: 'eu-central-1_pool',
      tokenUse: 'access',
      clientId: 'web-client',
    });
  });

  test.each([
    ['no row exists for the lineage', undefined],
    ['the session belongs to another subject', { ownerSub: 'sub-2' }],
    ['the idle deadline has passed', { idleExpiresAt: NOW }],
    ['the session was explicitly ended', { invalidatedAt: NOW - 1000 }],
  ])('denies a valid access token when %s', async (_, overrides) => {
    if (overrides) store.records.set('lineage-1', activeSessionRecord(NOW, overrides));
    mockVerify.mockResolvedValue(sessionClaims());

    expectDenied(await handler.handle(createEvent({ token: 'token-1' })));
  });

  test.each([
    ['an ID token', { token_use: 'id' }],
    ['a token without a login lineage', { origin_jti: undefined }],
    ['a token without a subject', { sub: undefined }],
    ['a token without a username', { username: undefined }],
  ])('denies %s', async (_, claims) => {
    store.records.set('lineage-1', activeSessionRecord(NOW));
    mockVerify.mockResolvedValue(sessionClaims(claims));

    expectDenied(await handler.handle(createEvent({ token: 'token-1' })));
  });

  test('denies when no token is sent', async () => {
    expectDenied(await handler.handle(createEvent({})));
    expect(mockVerify).not.toHaveBeenCalled();
  });

  test('denies when JWT verification fails and logs why', async () => {
    mockVerify.mockRejectedValue(new Error('Token expired'));

    expectDenied(await handler.handle(createEvent({ token: 'token-1' })));
    expect(logged()).toContain('Token expired');
    expect(logged()).toContain('request-1');
  });

  test('denies an unreadable token without logging any part of it', async () => {
    mockVerify.mockRejectedValue(new JwtParseError('Invalid JWT', new SyntaxError('Unexpected "secret-claim"')));

    expectDenied(await handler.handle(createEvent({ token: 'secret-token' })));
    expect(logged()).toContain('JWT unreadable');
    expect(logged()).not.toContain('secret');
  });

  test('denies and counts the failure when the session store is unavailable', async () => {
    store.unavailable = true;
    mockVerify.mockResolvedValue(sessionClaims());

    expectDenied(await handler.handle(createEvent({ token: 'token-1' })));
    expect(logged()).toContain('"OperationalFailures":1');
    expect(logged()).not.toContain('lineage-1');
  });
});

function expectDenied(result: Awaited<ReturnType<LambdaHandler['handle']>>): void {
  expect(result.principalId).toBe('anonymous');
  expect(result.policyDocument.Statement[0].Effect).toBe('Deny');
  expect(result.context).toBeUndefined();
}

function createEvent(queryStringParameters: Record<string, string>): APIGatewayRequestAuthorizerEvent {
  return {
    type: 'REQUEST',
    methodArn: 'arn:aws:execute-api:eu-central-1:123456789012:api/dev/$connect',
    resource: '/$connect',
    path: '/$connect',
    httpMethod: 'GET',
    headers: null,
    multiValueHeaders: null,
    pathParameters: null,
    queryStringParameters,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    requestContext: { requestId: 'request-1' } as APIGatewayRequestAuthorizerEvent['requestContext'],
  };
}
