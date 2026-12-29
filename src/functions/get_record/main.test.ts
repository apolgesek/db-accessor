import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { STSClient } from '@aws-sdk/client-sts';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { createSessionEvent, sessionClaims } from '../../shared/testing/session-events';
import { sessionItem } from '../../shared/testing/session-records';

const HOUR_MS = 3_600_000;

describe('GET /record/{id} behind the session guard', () => {
  let lambdaHandler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;
  let answers: Record<string, unknown>;
  let calls: string[];

  beforeAll(() => {
    process.env.COGNITO_CLIENT_ID = 'web-client';
    process.env.USERNAME_PREFIX = 'external-idp_';
    process.env.SESSIONS_TABLE_NAME = 'sessions';
    process.env.GRANTS_TABLE_NAME = 'grants';
    process.env.AUDIT_LOGS_TABLE_NAME = 'audit';
    // The guard's session store reads its table name when the handler module loads.
    ({ lambdaHandler } = jest.requireActual('./main'));
  });

  beforeEach(() => {
    jest.spyOn(console, 'info').mockImplementation();
    jest.spyOn(console, 'warn').mockImplementation();
    calls = [];
    answers = {
      'GetItemCommand sessions': { Item: sessionItem() },
      'GetItemCommand grants': { Item: grantApprovedAgo(HOUR_MS / 2) },
      'DescribeTableCommand orders': { Table: { KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }] } },
      'GetItemCommand orders': { Item: marshall({ id: 'order-1', total: 12 }) },
      'PutItemCommand audit': {},
    };
    jest.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async (command: object) => {
      const call = `${command.constructor.name} ${(command as { input: { TableName: string } }).input.TableName}`;
      calls.push(call);
      return answers[call];
    });
    jest.spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async () => ({}));
    jest.spyOn(STSClient.prototype, 'send').mockImplementation(async () => ({
      Credentials: { AccessKeyId: 'fake', SecretAccessKey: 'fake', SessionToken: 'fake' },
    }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const openRecord = () =>
    lambdaHandler({
      ...createSessionEvent(sessionClaims()),
      pathParameters: { id: Buffer.from('REQUEST#1#request-1').toString('base64url') },
    });

  test('returns the record while both the session and the record-access grant are active', async () => {
    const result = await openRecord();

    expect(result.statusCode).toBe(200);
    expect(result.headers).toMatchObject({ 'Cache-Control': 'no-store' });
    expect(JSON.parse(result.body)).toMatchObject({ item: { id: 'order-1', total: 12 } });
  });

  test('refuses an expired record-access grant although the session is active', async () => {
    answers['GetItemCommand grants'] = { Item: grantApprovedAgo(HOUR_MS + 1000) };

    const result = await openRecord();

    expect(result.statusCode).toBe(404);
    expect(calls).toEqual(['GetItemCommand sessions', 'GetItemCommand grants']);
  });

  test('refuses a record-access grant at the exact moment of its expiry', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    answers['GetItemCommand sessions'] = { Item: sessionItem() };
    answers['GetItemCommand grants'] = { Item: grantApprovedAgo(HOUR_MS) };

    expect((await openRecord()).statusCode).toBe(404);

    answers['GetItemCommand grants'] = { Item: grantApprovedAgo(HOUR_MS - 1) };

    expect((await openRecord()).statusCode).toBe(200);
  });

  test('reads neither the grant nor the record when the session was revoked', async () => {
    answers['GetItemCommand sessions'] = { Item: sessionItem({ invalidatedAt: Date.now() - 1000 }) };

    const result = await openRecord();

    expect(result.statusCode).toBe(401);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'SESSION_REVOKED' });
    expect(calls).toEqual(['GetItemCommand sessions']);
  });
});

// A one-hour grant.
function grantApprovedAgo(ms: number) {
  return marshall({
    pk: 'USER#user-1',
    sk: 'REQUEST#1#request-1',
    userId: 'user-1',
    accountId: '111111111111',
    region: 'eu-central-1',
    table: 'orders',
    targetPk: 'order-1',
    issueKey: 'ISSUE-1',
    status: 'APPROVED',
    duration: 1,
    approvedBy: [{ role: 'ADMIN', username: 'admin-1', approvedAt: new Date(Date.now() - ms).toISOString() }],
  });
}
