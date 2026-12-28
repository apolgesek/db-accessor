import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { APIResponse } from './response';
import { withSession } from './session-guard';
import { SessionService } from './session-service';
import { InMemorySessionStore } from './testing/in-memory-session-store';
import { createSessionEvent, sessionClaims } from './testing/session-events';
import { activeSessionRecord } from './testing/session-records';

const NOW = 1_800_000_000_000;

describe('session guard', () => {
  let store: InMemorySessionStore;
  let business: jest.Mock<Promise<APIGatewayProxyResult>, [APIGatewayProxyEvent]>;
  let guarded: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;
  let logged: () => string;

  beforeEach(() => {
    process.env.COGNITO_CLIENT_ID = 'web-client';
    process.env.USERNAME_PREFIX = 'external-idp_';
    process.env.METRICS_NAMESPACE = 'db-accessor-test';
    const spies = (['log', 'info', 'warn', 'error'] as const).map((level) =>
      jest.spyOn(console, level).mockImplementation(),
    );
    logged = () => spies.flatMap((spy) => spy.mock.calls.flat().map(String)).join('\n');
    store = new InMemorySessionStore();
    business = jest.fn();
    guarded = withSession(business, new SessionService(store, () => NOW));
  });

  afterEach(() => {
    delete process.env.METRICS_NAMESPACE;
    jest.restoreAllMocks();
  });

  test.each([
    ['SESSION_REQUIRED', 'no row exists for the lineage', undefined],
    ['SESSION_REQUIRED', 'the row belongs to another owner', { ownerSub: 'sub-2' }],
    ['SESSION_EXPIRED', 'the idle deadline has passed', { idleExpiresAt: NOW }],
    ['SESSION_REVOKED', 'the session was explicitly ended', { invalidatedAt: NOW - 1000 }],
  ])('answers 401 %s without running the handler when %s', async (code, _, overrides) => {
    if (overrides) store.records.set('lineage-1', activeSessionRecord(NOW, overrides));

    const result = await guarded(createSessionEvent(sessionClaims()));

    expect(result.statusCode).toBe(401);
    expect(result.headers).toMatchObject({ 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    expect(JSON.parse(result.body)).toMatchObject({ code });
    expect(business).not.toHaveBeenCalled();
  });

  test.each([
    ['an ID token', { token_use: 'id' }],
    ['a token of another client', { client_id: 'other-client' }],
    ['a token without a login lineage', { origin_jti: undefined }],
    ['a token without a subject', { sub: undefined }],
  ])('answers 401 LOGIN_REQUIRED without running the handler for %s', async (_, claims) => {
    store.records.set('lineage-1', activeSessionRecord(NOW));

    const result = await guarded(createSessionEvent(sessionClaims(claims)));

    expect(result.statusCode).toBe(401);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'LOGIN_REQUIRED' });
    expect(business).not.toHaveBeenCalled();
  });

  test('answers 503 without running the handler and counts the failure when the session store is unavailable', async () => {
    store.unavailable = true;

    const result = await guarded(createSessionEvent(sessionClaims()));

    expect(result.statusCode).toBe(503);
    expect(result.headers).toMatchObject({ 'Cache-Control': 'no-store' });
    expect(JSON.parse(result.body)).toEqual({ message: 'Session unavailable', code: 'SESSION_UNAVAILABLE' });
    expect(business).not.toHaveBeenCalled();
    expect(logged()).toContain('"OperationalFailures":1');
  });

  test('passes an admitted request to the handler and marks its response as not cacheable, without extending', async () => {
    store.records.set('lineage-1', activeSessionRecord(NOW));
    business.mockResolvedValue(APIResponse.success(201, { id: 'request-7' }, { headers: { 'X-Extra': 'kept' } }));
    const event = createSessionEvent(sessionClaims());

    const result = await guarded(event);

    expect(business).toHaveBeenCalledWith(event);
    expect(result).toEqual({
      statusCode: 201,
      headers: { 'Access-Control-Allow-Origin': '*', 'X-Extra': 'kept', 'Cache-Control': 'no-store' },
      body: '{"id":"request-7"}',
    });
    expect(store.records.get('lineage-1')).toEqual(activeSessionRecord(NOW));
  });

  test('answers an uncaught handler exception with a generic 500, logging where it failed but not its message', async () => {
    store.records.set('lineage-1', activeSessionRecord(NOW));
    business.mockImplementation(async () => JSON.parse('customer-4711 is not JSON'));

    const result = await guarded(createSessionEvent(sessionClaims()));

    expect(result).toEqual({
      statusCode: 500,
      headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' },
      body: '{"message":"Internal server error"}',
    });
    expect(logged()).toContain('SyntaxError');
    expect(logged()).toContain('session-guard.test.ts');
    expect(logged()).toContain('request-1');
    expect(logged()).not.toContain('customer');
  });

  test('answers a synchronous throw the same way', async () => {
    store.records.set('lineage-1', activeSessionRecord(NOW));
    business.mockImplementation(() => {
      throw new Error('boom');
    });

    await expect(guarded(createSessionEvent(sessionClaims()))).resolves.toMatchObject({ statusCode: 500 });
  });
});
