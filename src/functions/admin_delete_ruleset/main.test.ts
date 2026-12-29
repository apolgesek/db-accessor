import { DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { ActiveRulesetScope } from '../../shared/ruleset';
import { createSessionEvent, sessionClaims } from '../../shared/testing/session-events';
import { sessionItem } from '../../shared/testing/session-records';

const LOADED_AT = '2026-01-05T09:00:00.000Z';
const NOW = Date.parse('2026-01-05T10:00:00.000Z');
const SCOPE_KEY = 'ts1HaBwjKr75xugP';
const SCOPE: ActiveRulesetScope = {
  targetPk: 'CUST#',
  pkOperator: 'BEGINS_WITH',
  targetSk: 'PROFILE#',
  skOperator: 'BEGINS_WITH',
  ruleset: [{ path: 'email' }],
  updatedAt: '2026-01-01T09:00:00.000Z',
  version: 3,
};

describe('DELETE /admin/ruleset', () => {
  let lambdaHandler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;
  let snapshot: object | undefined;
  let writes: TransactWriteCommand[];
  let failWrite: Error | undefined;

  beforeAll(() => {
    process.env.COGNITO_CLIENT_ID = 'web-client';
    process.env.USERNAME_PREFIX = 'external-idp_';
    process.env.SESSIONS_TABLE_NAME = 'sessions';
    process.env.RULESET_TABLE_NAME = 'rulesets';
    // The guard's session store reads its table name when the handler module loads.
    ({ lambdaHandler } = jest.requireActual('./main'));
  });

  beforeEach(() => {
    jest.spyOn(console, 'info').mockImplementation();
    snapshot = { updatedAt: LOADED_AT, activeRulesets: { [SCOPE_KEY]: SCOPE } };
    writes = [];
    failWrite = undefined;
    // Built before a test sets the clock, which the session guard does not follow.
    const session = { Item: sessionItem() };
    jest.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async () => session);
    jest.spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command: object) => {
      if (command instanceof GetCommand) return { Item: snapshot };
      if (failWrite) throw failWrite;
      writes.push(command as TransactWriteCommand);
      return {};
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const removeRuleset = (params: Record<string, string | undefined> = {}, groups = 'ADMIN') =>
    lambdaHandler({
      ...createSessionEvent(sessionClaims({ 'cognito:groups': groups })),
      queryStringParameters: {
        accountId: '111111111111',
        region: 'eu-central-1',
        table: 'orders',
        scopeKey: SCOPE_KEY,
        updatedAt: LOADED_AT,
        ...params,
      },
    });

  test('removes the scope only from the rulesets that the administrator saw', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);

    const result = await removeRuleset();

    expect(result.statusCode).toBe(200);
    expect(writes).toHaveLength(1);
    const { Update: update } = writes[0].input.TransactItems![1];
    expect(update).toMatchObject({
      TableName: 'rulesets',
      Key: { pk: 'ACTIVE_RULESET#111111111111#eu-central-1#orders', sk: 'ACTIVE' },
      UpdateExpression: 'SET #updatedAt = :updatedAt REMOVE #activeRulesets.#scopeKey',
      ConditionExpression: '#updatedAt = :loadedAt AND attribute_exists(#activeRulesets.#scopeKey)',
      ExpressionAttributeValues: { ':updatedAt': '2026-01-05T10:00:00.000Z', ':loadedAt': LOADED_AT },
    });
    expect(update!.ExpressionAttributeNames!['#scopeKey']).toBe(SCOPE_KEY);
  });

  test('keeps the removed ruleset in the history with who removed it', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);

    await removeRuleset();

    const { Put: put } = writes[0].input.TransactItems![0];
    expect(put!.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(put!.Item).toEqual({
      pk: 'ACCOUNT#111111111111#2026-01',
      sk: `${NOW}#eu-central-1#orders#${SCOPE_KEY}`,
      gsiAccountRegionPk: 'ACCOUNT_REGION#111111111111#eu-central-1#2026-01',
      gsiAccountRegionSk: `${NOW}#orders#${SCOPE_KEY}`,
      gsiAccountRegionTablePk: 'ACCOUNT_REGION_TABLE#111111111111#eu-central-1#orders#2026-01',
      gsiAccountRegionTableSk: `${NOW}#${SCOPE_KEY}`,
      entityType: 'RULESET_HISTORY',
      action: 'REMOVED',
      removedBy: 'user-1',
      createdAt: '2026-01-05T10:00:00.000Z',
      createdAtTimestamp: NOW,
      accountId: '111111111111',
      region: 'eu-central-1',
      table: 'orders',
      scopeKey: SCOPE_KEY,
      targetPk: 'CUST#',
      pkOperator: 'BEGINS_WITH',
      targetSk: 'PROFILE#',
      skOperator: 'BEGINS_WITH',
      ruleset: [{ path: 'email' }],
    });
  });

  test('leaves out what a scope without operators does not have', async () => {
    snapshot = { updatedAt: LOADED_AT, activeRulesets: { [SCOPE_KEY]: { targetPk: 'CUST#1', ruleset: [] } } };

    expect((await removeRuleset()).statusCode).toBe(200);

    const item = writes[0].input.TransactItems![0].Put!.Item!;
    expect(Object.values(item)).not.toContain(undefined);
    expect(item).toMatchObject({ targetPk: 'CUST#1', ruleset: [] });
  });

  test('refuses when the rulesets of the table changed since they were loaded', async () => {
    expect((await removeRuleset({ updatedAt: '2026-01-05T08:59:59.999Z' })).statusCode).toBe(409);
    expect(writes).toEqual([]);
  });

  test('refuses when they change between the read and the write', async () => {
    failWrite = new TransactionCanceledException({
      $metadata: {},
      message: 'cancelled',
      CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
    });

    expect((await removeRuleset()).statusCode).toBe(409);
  });

  test('does not report another failure of the write as a conflict', async () => {
    jest.spyOn(console, 'error').mockImplementation();
    failWrite = new TransactionCanceledException({
      $metadata: {},
      message: 'cancelled',
      CancellationReasons: [{ Code: 'ThrottlingError' }],
    });

    expect((await removeRuleset()).statusCode).toBe(500);
  });

  test.each([
    ['the table has no rulesets', undefined],
    ['the scope is not active', { updatedAt: LOADED_AT, activeRulesets: {} }],
  ])('answers 404 when %s', async (_, stored) => {
    snapshot = stored;

    expect((await removeRuleset()).statusCode).toBe(404);
    expect(writes).toEqual([]);
  });

  test.each([
    ['no scope key', { scopeKey: undefined }],
    ['a malformed scope key', { scopeKey: 'a.b' }],
    ['no load time', { updatedAt: undefined }],
    ['a malformed load time', { updatedAt: 'yesterday' }],
    ['a malformed account', { accountId: '1' }],
    ['an unknown parameter', { force: 'true' }],
  ])('refuses %s', async (_, params) => {
    expect((await removeRuleset(params)).statusCode).toBe(400);
    expect(writes).toEqual([]);
  });

  test('refuses callers who are not administrators', async () => {
    expect((await removeRuleset({}, 'USER')).statusCode).toBe(403);
    expect(writes).toEqual([]);
  });
});
