import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { STSClient } from '@aws-sdk/client-sts';
import { DynamoDBDocumentClient, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { describedTable } from '../../shared/testing/described-table';
import { createSessionEvent, sessionClaims } from '../../shared/testing/session-events';
import { sessionItem } from '../../shared/testing/session-records';

describe('POST /admin/create-ruleset', () => {
  let lambdaHandler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;
  let answers: Record<string, unknown>;
  let commands: object[]; // without the session guard's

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
    commands = [];
    answers = {
      DescribeTableCommand: describedTable({ id: 'S' }, { type: 'S' }),
      GetItemCommand: { Item: { id: { S: 'order-1' } } },
      QueryCommand: { Items: [{ id: { S: 'order-1' } }] },
    };
    const answer = async (command: object) => {
      if ((command as { input: { TableName?: string } }).input.TableName === 'sessions') return { Item: sessionItem() };
      commands.push(command);
      return answers[command.constructor.name] ?? {};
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

  const createRuleset = (scope: object) =>
    lambdaHandler({
      ...createSessionEvent(sessionClaims({ 'cognito:groups': 'ADMIN' })),
      body: JSON.stringify({
        accountId: '111111111111',
        region: 'eu-central-1',
        table: 'orders',
        ruleset: [],
        ...scope,
      }),
    });

  test('stores a whole-table scope without looking for a record', async () => {
    const result = await createRuleset({ targetPk: '', pkOperator: 'BEGINS_WITH' });

    expect(result.statusCode).toBe(201);
    expect(commands.map((command) => command.constructor.name)).toEqual([
      'DescribeTableCommand',
      'UpdateCommand',
      'TransactWriteCommand',
    ]);
    const [history, snapshot] = (commands[2] as TransactWriteCommand).input.TransactItems!;
    expect(history.Put!.Item).toMatchObject({ targetPk: '', pkOperator: 'BEGINS_WITH', ruleset: [] });
    expect(snapshot.Update!.ExpressionAttributeValues![':scope']).toMatchObject({
      targetPk: '',
      pkOperator: 'BEGINS_WITH',
      ruleset: [],
    });
  });

  test.each([
    ['without an operator', { targetPk: '' }],
    ['with EQUALS', { targetPk: '', pkOperator: 'EQUALS' }],
    ['with a sort key', { targetPk: '', pkOperator: 'BEGINS_WITH', targetSk: 'PROFILE#', skOperator: 'BEGINS_WITH' }],
  ])('refuses an empty partition key %s', async (_, scope) => {
    expect((await createRuleset(scope)).statusCode).toBe(400);
    expect(commands).toEqual([]);
  });

  test('still accepts a prefix together with a sort key', async () => {
    const scope = { targetPk: 'USER#', pkOperator: 'BEGINS_WITH', targetSk: 'PROFILE#', skOperator: 'BEGINS_WITH' };

    expect((await createRuleset(scope)).statusCode).toBe(201);
  });

  test('looks for the record of one exact string key as it was entered', async () => {
    const scope = { targetPk: '05', pkOperator: 'EQUALS', targetSk: 'DETAILS', skOperator: 'EQUALS' };

    expect((await createRuleset(scope)).statusCode).toBe(201);
    expect(inputOf('GetItemCommand')).toMatchObject({ Key: { id: { S: '05' }, type: { S: 'DETAILS' } } });
    expect(storedScope()).toMatchObject(scope);
  });

  test('looks for any record of a string partition key, narrowed by a sort key prefix', async () => {
    const scope = { targetPk: 'order-1', pkOperator: 'EQUALS', targetSk: 'LINE#', skOperator: 'BEGINS_WITH' };

    expect((await createRuleset(scope)).statusCode).toBe(201);
    expect(inputOf('QueryCommand')).toMatchObject({
      KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :sk)',
      ExpressionAttributeNames: { '#pk': 'id', '#sk': 'type' },
      ExpressionAttributeValues: { ':pk': { S: 'order-1' }, ':sk': { S: 'LINE#' } },
    });
  });

  test('stores a scope for one number and binary key, sent in their types', async () => {
    answers.DescribeTableCommand = describedTable({ id: 'N' }, { hash: 'B' });

    const result = await createRuleset({
      targetPk: '05.0',
      pkOperator: 'EQUALS',
      targetSk: 'aGVsbG8=',
      skOperator: 'EQUALS',
    });

    expect(result.statusCode).toBe(201);
    expect(inputOf('GetItemCommand')).toMatchObject({ Key: { id: { N: '5' }, hash: { B: Buffer.from('hello') } } });
    expect(storedScope()).toMatchObject({ targetPk: '5', targetSk: 'aGVsbG8=' });
  });

  test('stores a scope for a number partition key without a sort key', async () => {
    answers.DescribeTableCommand = describedTable({ id: 'N' }, { createdAt: 'N' });

    expect((await createRuleset({ targetPk: '+5', pkOperator: 'EQUALS' })).statusCode).toBe(201);
    expect(inputOf('QueryCommand')).toMatchObject({
      KeyConditionExpression: '#pk = :pk',
      ExpressionAttributeValues: { ':pk': { N: '5' } },
    });
    expect(storedScope()).toMatchObject({ targetPk: '5' });
  });

  test('gives every spelling of a number key the same scope', async () => {
    answers.DescribeTableCommand = describedTable({ id: 'N' });

    const ids = [];
    for (const targetPk of ['5', '05', '5.0']) {
      ids.push(JSON.parse((await createRuleset({ targetPk, pkOperator: 'EQUALS' })).body).id);
    }

    expect(new Set(ids).size).toBe(1);
  });

  test('stores a whole-table scope for a table with number keys', async () => {
    answers.DescribeTableCommand = describedTable({ id: 'N' }, { createdAt: 'N' });

    expect((await createRuleset({ targetPk: '', pkOperator: 'BEGINS_WITH' })).statusCode).toBe(201);
    expect(storedScope()).toMatchObject({ targetPk: '', pkOperator: 'BEGINS_WITH' });
  });

  test.each([
    [
      'a partition key of another type',
      { targetPk: 'order-1', pkOperator: 'EQUALS' },
      /^Partition key must be a number/,
    ],
    ['a prefix of a number key', { targetPk: '5', pkOperator: 'BEGINS_WITH' }, /^Partition key is a number, so/],
    [
      'a sort key of another type',
      { targetPk: '5', pkOperator: 'EQUALS', targetSk: 'hello!', skOperator: 'EQUALS' },
      /^Sort key is binary\. Enter/,
    ],
    [
      'a prefix of a binary key',
      { targetPk: '5', pkOperator: 'EQUALS', targetSk: 'aGVs', skOperator: 'BEGINS_WITH' },
      /^Sort key is binary, so/,
    ],
  ])('refuses %s and stores nothing', async (_, scope, message) => {
    answers.DescribeTableCommand = describedTable({ id: 'N' }, { hash: 'B' });

    const result = await createRuleset(scope);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body)).toEqual({ code: 'INVALID_KEY', message: expect.stringMatching(message) });
    expect(commands.map((command) => command.constructor.name)).toEqual(['DescribeTableCommand']);
  });

  test.each([
    ['exact key', { targetSk: 'DETAILS', skOperator: 'EQUALS' }],
    ['partition key', {}],
  ])('refuses an %s without a record', async (_, sortKey) => {
    answers.GetItemCommand = {};
    answers.QueryCommand = { Items: [] };

    expect((await createRuleset({ targetPk: 'order-1', pkOperator: 'EQUALS', ...sortKey })).statusCode).toBe(404);
  });

  function inputOf(name: string): object | undefined {
    return (commands.find((command) => command.constructor.name === name) as { input: object } | undefined)?.input;
  }

  // The scope in the snapshot, which requests are matched against.
  function storedScope(): object {
    const { TransactItems } = inputOf('TransactWriteCommand') as TransactWriteCommand['input'];
    return TransactItems![1].Update!.ExpressionAttributeValues![':scope'];
  }
});
