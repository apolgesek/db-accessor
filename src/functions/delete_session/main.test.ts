import { SessionService } from '../../shared/session-service';
import { InMemorySessionStore } from '../../shared/testing/in-memory-session-store';
import { createSessionEvent, sessionClaims } from '../../shared/testing/session-events';
import { LambdaHandler } from './main';

const NOW = 1_800_000_000_000;

describe('DELETE /session', () => {
  let store: InMemorySessionStore;
  let service: SessionService;
  let handler: LambdaHandler;

  beforeEach(() => {
    process.env.COGNITO_CLIENT_ID = 'web-client';
    process.env.USERNAME_PREFIX = 'external-idp_';
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      jest.spyOn(console, level).mockImplementation();
    }
    store = new InMemorySessionStore();
    service = new SessionService(store, () => NOW);
    handler = new LambdaHandler(service);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test.each([
    ['active', {}, NOW],
    ['expired', { idleExpiresAt: NOW - 1 }, NOW],
    ['already revoked', { invalidatedAt: NOW - 1000 }, NOW - 1000],
  ])('revokes an %s session, keeping the rest of its row', async (_, overrides, invalidatedAt) => {
    const row = { ...activeRecord(), ...overrides };
    store.records.set('lineage-1', row);

    const result = await handler.handle(createSessionEvent(sessionClaims()));

    expect(result.statusCode).toBe(204);
    expect(result.headers).toMatchObject({ 'Cache-Control': 'no-store' });
    expect(result.body).toBe('');
    expect(store.records.get('lineage-1')).toEqual({ ...row, invalidatedAt, revision: 4 });
  });

  test('writes a revoked row for a lineage that was never established, which blocks its establishment', async () => {
    const result = await handler.handle(createSessionEvent(sessionClaims()));

    expect(result.statusCode).toBe(204);
    expect(store.records.get('lineage-1')).toEqual({
      sessionId: 'lineage-1',
      ownerSub: 'sub-1',
      clientId: 'web-client',
      userId: 'user-1',
      createdAt: NOW,
      idleExpiresAt: NOW,
      invalidatedAt: NOW,
      revision: 1,
      // createdAt + 12 h refresh + 15 min access + 1 day, in Unix seconds
      ttl: 1_800_130_500,
    });
    await expect(service.establish(claims())).resolves.toEqual({ ok: false, code: 'LOGIN_REQUIRED' });
  });

  test.each([
    ['before', ['logout', 'activity']],
    ['after', ['activity', 'logout']],
  ])('leaves the session revoked when logout lands %s concurrent activity', async (_, order) => {
    store.records.set('lineage-1', activeRecord());
    const operations: Record<string, () => Promise<unknown>> = {
      logout: () => handler.handle(createSessionEvent(sessionClaims())),
      activity: () => service.recordActivity(claims()),
    };

    await Promise.all(order.map((operation) => operations[operation]()));

    await expect(service.observe(claims())).resolves.toEqual({ ok: false, code: 'SESSION_REVOKED' });
    await expect(service.recordActivity(claims())).resolves.toEqual({ ok: false, code: 'SESSION_REVOKED' });
    await expect(service.establish(claims())).resolves.toEqual({ ok: false, code: 'LOGIN_REQUIRED' });
  });

  test('never revokes a row that belongs to another owner', async () => {
    const row = { ...activeRecord(), ownerSub: 'sub-2' };
    store.records.set('lineage-1', row);

    const result = await handler.handle(createSessionEvent(sessionClaims()));

    expect(result.statusCode).toBe(204);
    expect(store.records.get('lineage-1')).toEqual(row);
  });

  test.each([
    ['an ID token', { token_use: 'id' }],
    ['a token without origin_jti', { origin_jti: undefined }],
  ])('rejects %s with 401 LOGIN_REQUIRED without writing a row', async (_, overrides) => {
    const result = await handler.handle(createSessionEvent(sessionClaims(overrides)));

    expect(result.statusCode).toBe(401);
    expect(JSON.parse(result.body)).toEqual({ message: 'Login required', code: 'LOGIN_REQUIRED' });
    expect(store.records.size).toBe(0);
  });

  test('reports an unavailable session store as 503', async () => {
    store.unavailable = true;

    const result = await handler.handle(createSessionEvent(sessionClaims()));

    expect(result.statusCode).toBe(503);
    expect(result.headers).toMatchObject({ 'Cache-Control': 'no-store' });
    expect(JSON.parse(result.body)).toEqual({ message: 'Session unavailable', code: 'SESSION_UNAVAILABLE' });
  });

  test('logs the invalidation without the session ID', async () => {
    store.records.set('lineage-1', activeRecord());

    await handler.handle(createSessionEvent(sessionClaims()));

    const lines = (console.info as jest.Mock).mock.calls.map((args: unknown[]) => String(args[0]));
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ operation: 'invalidate', outcome: 'invalidated', requestId: 'request-1' }),
    ]);
    expect(lines.join(' ')).not.toContain('lineage-1');
  });
});

function claims() {
  return { sessionId: 'lineage-1', ownerSub: 'sub-1', clientId: 'web-client', userId: 'user-1' };
}

function activeRecord() {
  return {
    sessionId: 'lineage-1',
    ownerSub: 'sub-1',
    clientId: 'web-client',
    userId: 'user-1',
    createdAt: NOW - 20 * 60 * 1000,
    idleExpiresAt: NOW + 5 * 60 * 1000,
    revision: 3,
    ttl: 1_800_129_300,
  };
}
