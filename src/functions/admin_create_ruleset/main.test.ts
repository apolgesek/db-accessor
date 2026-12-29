import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { STSClient } from '@aws-sdk/client-sts';
import { DynamoDBDocumentClient, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { createSessionEvent, sessionClaims } from '../../shared/testing/session-events';
import { sessionItem } from '../../shared/testing/session-records';

describe('POST /admin/create-ruleset', () => {
  let lambdaHandler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;
  let commands: object[];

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
    jest.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async () => ({ Item: sessionItem() }));
    jest.spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command: object) => {
      commands.push(command);
      return {
        Table: {
          KeySchema: [
            { AttributeName: 'id', KeyType: 'HASH' },
            { AttributeName: 'type', KeyType: 'RANGE' },
          ],
        },
      };
    });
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
});
