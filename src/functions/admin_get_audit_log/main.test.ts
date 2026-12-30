import { DynamoDBClient, QueryCommandInput } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { captureLogs } from '../../shared/testing/captured-logs';
import { createSessionEvent, sessionClaims } from '../../shared/testing/session-events';
import { sessionItem } from '../../shared/testing/session-records';

const DECEMBER = { startDate: '2026-12-01', endDate: '2026-12-31' };

describe('GET /admin/audit-log behind the session guard', () => {
  let lambdaHandler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;
  let queries: QueryCommandInput[];
  let auditAnswer: () => unknown;
  let logs: () => string;

  beforeAll(() => {
    process.env.COGNITO_CLIENT_ID = 'web-client';
    process.env.USERNAME_PREFIX = 'external-idp_';
    process.env.SESSIONS_TABLE_NAME = 'sessions';
    process.env.AUDIT_LOGS_TABLE_NAME = 'audit';
    // The session store and the audit reader read their table names when the handler module loads.
    ({ lambdaHandler } = jest.requireActual('./main'));
  });

  beforeEach(() => {
    logs = captureLogs();
    queries = [];
    auditAnswer = () => ({
      Items: [marshall({ userId: 'user-2', createdAt: 1796119200000, table: 'orders', targetPk: 'order-1' })],
    });
    jest.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async (command: unknown) => {
      const { input } = command as { input: QueryCommandInput };
      if (input.TableName === 'sessions') return { Item: sessionItem() };
      queries.push(input);
      return auditAnswer();
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const getAuditLog = (queryStringParameters: Record<string, string> | null, groups: string | undefined = 'ADMIN') =>
    lambdaHandler({
      ...createSessionEvent(sessionClaims({ 'cognito:groups': groups })),
      queryStringParameters,
    });

  test('lists audit entries for an administrator', async () => {
    const result = await getAuditLog(DECEMBER);

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({
      items: [{ userId: 'user-2', createdAt: 1796119200000, table: 'orders', targetPk: 'order-1' }],
    });
    expect(queries).toEqual([expect.objectContaining({ TableName: 'audit', Limit: 50 })]);
  });

  test('refuses a user who is not an administrator, reading nothing', async () => {
    const result = await getAuditLog(DECEMBER, 'USER');

    expect(result.statusCode).toBe(403);
    expect(queries).toEqual([]);
  });

  test.each([
    ['no dates', null],
    ['no end date', { startDate: '2026-12-01' }],
    ['no start date', { endDate: '2026-12-01' }],
    ['a date in another format', { ...DECEMBER, startDate: '01.12.2026' }],
    ['a date with a time', { ...DECEMBER, startDate: '2026-12-01T00:00:00Z' }],
    ['a day that does not exist', { startDate: '2026-02-30', endDate: '2026-03-31' }],
    ['a month that does not exist', { ...DECEMBER, endDate: '2026-13-01' }],
    ['an end before the start', { startDate: '2026-12-02', endDate: '2026-12-01' }],
    ['367 days', { startDate: '2026-01-01', endDate: '2027-01-02' }],
    ['an empty user', { ...DECEMBER, userId: '' }],
    ['a user name longer than Cognito allows', { ...DECEMBER, userId: 'a'.repeat(129) }],
    ['an account that is not 12 digits', { ...DECEMBER, accountId: '1234' }],
    ['a region that is no AWS region name', { ...DECEMBER, region: 'Frankfurt' }],
    ['an empty table', { ...DECEMBER, table: '' }],
    ['a table name longer than DynamoDB allows', { ...DECEMBER, table: 'a'.repeat(256) }],
    ['a limit of 0', { ...DECEMBER, limit: '0' }],
    ['a limit of 101', { ...DECEMBER, limit: '101' }],
    ['a limit that is not a whole number', { ...DECEMBER, limit: '1.5' }],
    ['a cursor that is none', { ...DECEMBER, cursor: 'nonsense' }],
    ['an unknown parameter', { ...DECEMBER, status: 'PENDING' }],
  ])('answers 400 for %s, reading nothing', async (_, parameters: Record<string, string> | null) => {
    const result = await getAuditLog(parameters);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body)).toEqual({ message: 'Invalid request' });
    expect(queries).toEqual([]);
  });

  test.each([
    ['one day', { startDate: '2026-12-01', endDate: '2026-12-01' }],
    ['366 days', { startDate: '2026-01-01', endDate: '2027-01-01' }],
    [
      'all filters',
      { ...DECEMBER, userId: 'user-2', accountId: '111111111111', region: 'us-gov-west-1', table: 'my.Table_1-a' },
    ],
  ])('accepts %s', async (_, parameters: Record<string, string>) => {
    expect((await getAuditLog({ ...parameters, limit: '100' })).statusCode).toBe(200);
  });

  test('continues with the cursor of the previous answer, but only for the same filters', async () => {
    auditAnswer = () => ({
      Items: [marshall({ userId: 'user-2', createdAt: 1796119200000, table: 'orders', targetPk: 'order-1' })],
      LastEvaluatedKey: marshall({ userId: 'user-2', createdAt: 1796119200000 }),
    });
    const filters = { ...DECEMBER, userId: 'user-2', limit: '1' };
    const { nextCursor } = JSON.parse((await getAuditLog(filters)).body);

    expect((await getAuditLog({ ...filters, cursor: nextCursor })).statusCode).toBe(200);
    expect(queries[1].ExclusiveStartKey).toEqual(marshall({ userId: 'user-2', createdAt: 1796119200000 }));
    expect((await getAuditLog({ ...filters, userId: 'user-3', cursor: nextCursor })).statusCode).toBe(400);
  });

  test('answers 500 when the entries cannot be read, without logging the filters', async () => {
    auditAnswer = () => {
      throw new Error('user-2 unavailable');
    };

    const result = await getAuditLog({ ...DECEMBER, userId: 'user-2' });

    expect(result.statusCode).toBe(500);
    expect(logs()).toContain('listAuditEntries');
    expect(logs()).not.toContain('user-2');
  });
});
