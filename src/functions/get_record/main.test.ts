import { DynamoDBClient, PutItemCommandInput } from '@aws-sdk/client-dynamodb';
import { SQSClient } from '@aws-sdk/client-sqs';
import { STSClient } from '@aws-sdk/client-sts';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { ActiveRulesetScope } from '../../shared/ruleset';
import { describedTable } from '../../shared/testing/described-table';
import { createSessionEvent, sessionClaims } from '../../shared/testing/session-events';
import { sessionItem } from '../../shared/testing/session-records';
import { buildCommentDocument } from '../issue_tracking_audit_worker/main';

const HOUR_MS = 3_600_000;

describe('GET /record/{id} behind the session guard', () => {
  let lambdaHandler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;
  let answers: Record<string, unknown>;
  let calls: string[];
  let sentMessages: string[];

  beforeAll(() => {
    process.env.COGNITO_CLIENT_ID = 'web-client';
    process.env.USERNAME_PREFIX = 'external-idp_';
    process.env.SESSIONS_TABLE_NAME = 'sessions';
    process.env.GRANTS_TABLE_NAME = 'grants';
    process.env.AUDIT_LOGS_TABLE_NAME = 'audit';
    process.env.RULESET_TABLE_NAME = 'rulesets';
    process.env.ISSUE_TRACKING_AUDIT_QUEUE_URL = 'https://sqs.example/queue';
    // The guard's session store and the audit publisher read their settings when the handler module loads.
    ({ lambdaHandler } = jest.requireActual('./main'));
  });

  beforeEach(() => {
    jest.spyOn(console, 'info').mockImplementation();
    jest.spyOn(console, 'warn').mockImplementation();
    calls = [];
    sentMessages = [];
    answers = {
      'GetItemCommand sessions': { Item: sessionItem() },
      'GetItemCommand grants': { Item: grantApprovedAgo(HOUR_MS / 2) },
      'GetCommand rulesets': activeScopes({ targetPk: 'order-1', ruleset: [] }),
      'DescribeTableCommand orders': describedTable({ id: 'S' }),
      'GetItemCommand orders': { Item: marshall({ id: 'order-1', total: 12 }) },
      'PutItemCommand audit': {},
    };
    const answer = async (command: object) => {
      const call = `${command.constructor.name} ${(command as { input: { TableName: string } }).input.TableName}`;
      calls.push(call);
      if (answers[call] instanceof Error) throw answers[call];
      return answers[call];
    };
    jest.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(answer);
    jest.spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(answer);
    jest.spyOn(SQSClient.prototype, 'send').mockImplementation(async (command: object) => {
      sentMessages.push((command as { input: { MessageBody: string } }).input.MessageBody);
    });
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

  const auditEntries = () =>
    jest
      .mocked(DynamoDBClient.prototype.send)
      .mock.calls.map(([command]) => command.input as PutItemCommandInput)
      .filter((input) => input.TableName === 'audit')
      .map((input) => unmarshall(input.Item!));

  test('returns a covered record while both the session and the record-access grant are active', async () => {
    const result = await openRecord();

    expect(result.statusCode).toBe(200);
    expect(result.headers).toMatchObject({ 'Cache-Control': 'no-store' });
    expect(JSON.parse(result.body)).toMatchObject({ item: { id: 'order-1', total: 12 }, maskRuleset: [] });
    expect(calls).toContain('PutItemCommand audit');
  });

  test('sends an audit event that the worker turns into a comment with the time of the audit log entry', async () => {
    await openRecord();

    const openedAt = new Date(auditEntries()[0].createdAt).toISOString();

    expect(sentMessages).toHaveLength(1);
    expect(JSON.stringify(buildCommentDocument(JSON.parse(sentMessages[0])))).toContain(`Occurred at: ${openedAt}`);
  });

  test('stores an audit entry with the paths that were lifted, but without field values', async () => {
    answers['GetCommand rulesets'] = activeScopes({
      targetPk: 'order-1',
      ruleset: [{ path: 'email' }, { path: 'phone' }],
    });
    answers['GetItemCommand grants'] = {
      Item: grantApprovedAgo(HOUR_MS / 2, { unredactRequests: [{ paths: ['email'] }, { paths: ['total'] }] }),
    };
    answers['GetItemCommand orders'] = {
      Item: marshall({ id: 'order-1', email: 'a@b.c', phone: '555-0100', total: 12 }),
    };

    expect((await openRecord()).statusCode).toBe(200);

    expect(auditEntries()).toEqual([
      {
        userId: 'user-1',
        createdAt: expect.any(Number),
        accountId: '111111111111',
        region: 'eu-central-1',
        table: 'orders',
        targetPk: 'order-1',
        requestId: 'request-1',
        issueKey: 'ISSUE-1',
        recordFound: true,
        unredactedPaths: ['email'],
        gsiAllPk: expect.stringMatching(/^AUDITBUCKET#\d{4}-\d{2}$/),
        gsiAllSk: expect.stringMatching(/^\d{13}#user-1#request-1$/),
        gsiAccountRegionTablePk: 'AUDIT#111111111111#eu-central-1#orders',
        gsiAccountRegionTableSk: expect.stringMatching(/^\d{13}#user-1#request-1$/),
      },
    ]);
  });

  test('stores an audit entry for a read that finds no record', async () => {
    answers['GetItemCommand orders'] = {};

    expect((await openRecord()).statusCode).toBe(200);

    expect(auditEntries()).toEqual([expect.objectContaining({ targetPk: 'order-1', recordFound: false })]);
  });

  test('returns no record when its audit entry cannot be stored', async () => {
    jest.spyOn(console, 'error').mockImplementation();
    answers['PutItemCommand audit'] = new Error('audit table unavailable');

    const result = await openRecord();

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body)).toEqual({ message: 'Internal server error' });
    expect(calls).toContain('GetItemCommand orders');
    expect(sentMessages).toEqual([]);
  });

  test('redacts the paths of every matching scope, whether or not another scope has rules', async () => {
    answers['GetCommand rulesets'] = activeScopes(
      { targetPk: 'order-1', ruleset: [{ path: 'total' }] },
      { targetPk: '', pkOperator: 'BEGINS_WITH', ruleset: [] },
    );

    expect(JSON.parse((await openRecord()).body)).toMatchObject({
      item: { id: 'order-1', total: '<redacted>' },
      maskRuleset: ['total'],
    });
  });

  test('returns an empty maskRuleset once every path is unredacted', async () => {
    answers['GetCommand rulesets'] = activeScopes({ targetPk: 'order-1', ruleset: [{ path: 'total' }] });
    answers['GetItemCommand grants'] = {
      Item: grantApprovedAgo(HOUR_MS / 2, { unredactRequests: [{ paths: ['total'] }] }),
    };

    expect(JSON.parse((await openRecord()).body)).toMatchObject({
      item: { id: 'order-1', total: 12 },
      maskRuleset: [],
    });
  });

  test('returns maskRuleset as an array although the record no longer exists', async () => {
    answers['GetItemCommand orders'] = {};

    const body = JSON.parse((await openRecord()).body);

    expect(body.maskRuleset).toEqual([]);
    expect(body).not.toHaveProperty('item');
  });

  test.each([
    ['the table has no ruleset', {}],
    ['no scope matches the record', activeScopes({ targetPk: 'order-2', ruleset: [{ path: 'total' }] })],
  ])('refuses a record that is not covered, reading and auditing nothing, when %s', async (_, rulesets) => {
    answers['GetCommand rulesets'] = rulesets;

    const result = await openRecord();

    expect(result.statusCode).toBe(403);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'RULESET_REQUIRED' });
    expect(calls).toEqual(['GetItemCommand sessions', 'GetItemCommand grants', 'GetCommand rulesets']);
  });

  test('returns no record when the rulesets cannot be read', async () => {
    jest.spyOn(console, 'error').mockImplementation();
    answers['GetCommand rulesets'] = new Error('rulesets unavailable');

    const result = await openRecord();

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body)).not.toHaveProperty('item');
    expect(calls).not.toContain('GetItemCommand orders');
  });

  test('refuses a revoked grant, and reads it as it is stored now', async () => {
    answers['GetItemCommand grants'] = { Item: grantApprovedAgo(HOUR_MS / 2, { status: 'REVOKED' }) };

    expect((await openRecord()).statusCode).toBe(404);

    const inputs = jest.mocked(DynamoDBClient.prototype.send).mock.calls.map(([command]) => command.input);
    expect(inputs).toContainEqual(expect.objectContaining({ TableName: 'grants', ConsistentRead: true }));
  });

  test('opens a record by number and binary keys and shows its large numbers and binary values', async () => {
    answers['DescribeTableCommand orders'] = describedTable({ id: 'N' }, { hash: 'B' });
    answers['GetItemCommand grants'] = {
      Item: grantApprovedAgo(HOUR_MS / 2, { targetPk: '9007199254740993', targetSk: 'aGVsbG8=' }),
    };
    answers['GetCommand rulesets'] = activeScopes({ targetPk: '9007199254740993', ruleset: [{ path: 'email' }] });
    answers['GetItemCommand orders'] = {
      Item: { id: { N: '9007199254740993' }, hash: { B: new TextEncoder().encode('hello') }, email: { S: 'a@b.c' } },
    };

    const result = await openRecord();

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({
      item: { id: '9007199254740993', hash: 'aGVsbG8=', email: '<redacted>' },
    });
    const inputs = jest.mocked(DynamoDBClient.prototype.send).mock.calls.map(([command]) => command.input);
    expect(inputs).toContainEqual(
      expect.objectContaining({
        TableName: 'orders',
        Key: { id: { N: '9007199254740993' }, hash: { B: Buffer.from('hello') } },
      }),
    );
  });

  test.each([
    ['of another type', { targetPk: 'order-1' }],
    ['in another spelling', { targetPk: '05' }],
    ['with a sort key that the table does not have', { targetPk: '5', targetSk: 'DETAILS' }],
  ])('refuses a grant whose stored key is %s, reading and auditing nothing', async (_, keys) => {
    answers['DescribeTableCommand orders'] = describedTable({ id: 'N' });
    answers['GetItemCommand grants'] = { Item: grantApprovedAgo(HOUR_MS / 2, keys) };
    answers['GetCommand rulesets'] = activeScopes({ targetPk: '', pkOperator: 'BEGINS_WITH', ruleset: [] });

    expect((await openRecord()).statusCode).toBe(400);
    expect(calls.at(-1)).toBe('DescribeTableCommand orders');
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
function grantApprovedAgo(ms: number, overrides: object = {}) {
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
    ...overrides,
  });
}

// The rulesets table's answer for a snapshot with these scopes.
function activeScopes(...scopes: Partial<ActiveRulesetScope>[]) {
  return { Item: { activeRulesets: Object.fromEntries(scopes.map((scope, i) => [`scope-${i}`, scope])) } };
}
