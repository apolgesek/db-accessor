import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { STSClient } from '@aws-sdk/client-sts';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { ActiveRulesetScope } from '../../shared/ruleset';
import { describedTable } from '../../shared/testing/described-table';
import { createSessionEvent, sessionClaims } from '../../shared/testing/session-events';
import { sessionItem } from '../../shared/testing/session-records';

describe('POST /request', () => {
  let lambdaHandler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;
  let answers: Record<string, unknown>;
  let calls: string[];

  beforeAll(() => {
    process.env.COGNITO_CLIENT_ID = 'web-client';
    process.env.USERNAME_PREFIX = 'external-idp_';
    process.env.SESSIONS_TABLE_NAME = 'sessions';
    process.env.GRANTS_TABLE_NAME = 'grants';
    process.env.CONFIGURED_TABLES_TABLE_NAME = 'configured-tables';
    process.env.RULESET_TABLE_NAME = 'rulesets';
    // The guard's session store reads its table name when the handler module loads.
    ({ lambdaHandler } = jest.requireActual('./main'));
  });

  beforeEach(() => {
    jest.spyOn(console, 'info').mockImplementation();
    jest.spyOn(console, 'warn').mockImplementation();
    calls = [];
    answers = {
      'GetItemCommand sessions': { Item: sessionItem() },
      'GetItemCommand configured-tables': { Item: marshall({ pkName: 'id', skName: 'type' }) },
      'DescribeTableCommand orders': describedTable({ id: 'S' }, { type: 'S' }),
      'GetCommand rulesets': activeScope({ targetPk: 'order-', pkOperator: 'BEGINS_WITH', ruleset: [] }),
      'GetItemCommand orders': { Item: marshall({ id: 'order-1', type: 'DETAILS' }) },
      'PutItemCommand grants': {},
    };
    const answer = async (command: object) => {
      const call = `${command.constructor.name} ${(command as { input: { TableName: string } }).input.TableName}`;
      calls.push(call);
      if (answers[call] instanceof Error) throw answers[call];
      return answers[call];
    };
    jest.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(answer);
    jest.spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(answer);
    jest.spyOn(STSClient.prototype, 'send').mockImplementation(async () => ({
      Credentials: { AccessKeyId: 'fake', SecretAccessKey: 'fake', SessionToken: 'fake' },
    }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const createRequest = (overrides: object = {}) =>
    lambdaHandler({
      ...createSessionEvent(sessionClaims()),
      body: JSON.stringify({
        accountId: '111111111111',
        region: 'eu-central-1',
        table: 'orders',
        targetPk: 'order-1',
        targetSk: 'DETAILS',
        duration: 1,
        reason: 'Support case',
        issueKey: 'ISSUE-1',
        ...overrides,
      }),
    });

  test('stores a request for a covered record', async () => {
    const result = await createRequest();

    expect(result.statusCode).toBe(201);
    expect(calls).toContain('PutItemCommand grants');
  });

  test.each([
    ['the table has no ruleset', {}],
    ['no scope matches the record', activeScope({ targetPk: 'customer-1', ruleset: [{ path: 'email' }] })],
  ])('refuses an uncovered record without looking it up or storing anything when %s', async (_, rulesets) => {
    answers['GetCommand rulesets'] = rulesets;

    const result = await createRequest();

    expect(result.statusCode).toBe(403);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'RULESET_REQUIRED' });
    expect(calls).toEqual([
      'GetItemCommand sessions',
      'GetItemCommand configured-tables',
      'DescribeTableCommand orders',
      'GetCommand rulesets',
    ]);
  });

  // The stored request has no sort key either, so the record handler comes to the same answer.
  test('ignores a sort key that the table does not have', async () => {
    answers['DescribeTableCommand orders'] = describedTable({ id: 'S' });
    answers['GetCommand rulesets'] = activeScope({
      targetPk: 'order-1',
      targetSk: 'DETAILS',
      skOperator: 'EQUALS',
      ruleset: [],
    });

    expect((await createRequest()).statusCode).toBe(403);
  });

  test('stores nothing when the rulesets cannot be read', async () => {
    jest.spyOn(console, 'error').mockImplementation();
    answers['GetCommand rulesets'] = new Error('rulesets unavailable');

    expect((await createRequest()).statusCode).toBe(500);
    expect(calls).not.toContain('PutItemCommand grants');
  });

  test('refuses a table that is not configured without describing it', async () => {
    answers['GetItemCommand configured-tables'] = {};

    expect((await createRequest()).statusCode).toBe(400);
    expect(calls).toEqual(['GetItemCommand sessions', 'GetItemCommand configured-tables']);
  });

  test('refuses a request without the sort key that the table has', async () => {
    expect((await createRequest({ targetSk: undefined })).statusCode).toBe(400);
    expect(calls).not.toContain('GetItemCommand orders');
  });

  test('sends string keys as they were entered', async () => {
    await createRequest();

    expect(inputOf('GetItemCommand orders')).toMatchObject({ Key: { id: { S: 'order-1' }, type: { S: 'DETAILS' } } });
  });

  test('sends number and binary keys in their types and stores them as text', async () => {
    answers['DescribeTableCommand orders'] = describedTable({ id: 'N' }, { hash: 'B' });
    answers['GetCommand rulesets'] = activeScope({ targetPk: '', pkOperator: 'BEGINS_WITH', ruleset: [] });

    expect((await createRequest({ targetPk: '1735500000000', targetSk: 'aGVsbG8=' })).statusCode).toBe(201);
    expect(inputOf('GetItemCommand orders')).toMatchObject({
      Key: { id: { N: '1735500000000' }, hash: { B: Buffer.from('hello') } },
    });
    expect(inputOf('PutItemCommand grants')).toMatchObject({
      Item: { targetPk: { S: '1735500000000' }, targetSk: { S: 'aGVsbG8=' } },
    });
  });

  test.each(['5', '05', '5.0'])('covers the number key 5 written as %s, and stores it as 5', async (targetPk) => {
    answers['DescribeTableCommand orders'] = describedTable({ id: 'N' });
    answers['GetCommand rulesets'] = activeScope({ targetPk: '5', pkOperator: 'EQUALS', ruleset: [{ path: 'email' }] });

    expect((await createRequest({ targetPk, targetSk: undefined })).statusCode).toBe(201);
    expect(inputOf('GetItemCommand orders')).toMatchObject({ Key: { id: { N: '5' } } });
    expect(inputOf('PutItemCommand grants')).toMatchObject({ Item: { targetPk: { S: '5' } } });
  });

  test.each([
    ['partition key', { targetPk: 'order-1', targetSk: '5' }, /^Partition key must be a number/],
    ['sort key', { targetPk: '5', targetSk: '1e5' }, /^Sort key must be a number/],
  ])('refuses a %s that does not fit its type before anything is matched or stored', async (_, keys, message) => {
    answers['DescribeTableCommand orders'] = describedTable({ id: 'N' }, { createdAt: 'N' });

    const result = await createRequest(keys);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body)).toEqual({ code: 'INVALID_KEY', message: expect.stringMatching(message) });
    expect(calls.at(-1)).toBe('DescribeTableCommand orders');
  });

  // What the handler sent to DynamoDB with this call.
  function inputOf(call: string): object | undefined {
    return jest
      .mocked(DynamoDBClient.prototype.send)
      .mock.calls.map(([command]) => command)
      .find(
        (command) =>
          `${command.constructor.name} ${(command as { input: { TableName: string } }).input.TableName}` === call,
      )?.input;
  }
});

// The rulesets table's answer for a snapshot with this scope.
function activeScope(scope: Partial<ActiveRulesetScope>) {
  return { Item: { activeRulesets: { 'scope-1': scope } } };
}
