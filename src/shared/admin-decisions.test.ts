import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SNSClient } from '@aws-sdk/client-sns';
import { marshall } from '@aws-sdk/util-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { createSessionEvent, sessionClaims } from './testing/session-events';
import { sessionItem } from './testing/session-records';

const KEY = { pk: 'USER#user-2', sk: 'REQUEST#1767600000000#5f5d7728-9b3a-4f14-8ef0-8f64645750ee' };

describe.each(['admin_approve_request', 'admin_reject_request'])('%s', (folder) => {
  let lambdaHandler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;

  beforeAll(() => {
    process.env.COGNITO_CLIENT_ID = 'web-client';
    process.env.USERNAME_PREFIX = 'external-idp_';
    process.env.SESSIONS_TABLE_NAME = 'sessions';
    process.env.GRANTS_TABLE_NAME = 'grants';
    process.env.REQUEST_STATUS_TOPIC_ARN = 'topic';
    // The guard's session store reads its table name when the handler module loads.
    ({ lambdaHandler } = jest.requireActual(`../functions/${folder}/main`));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('says so, and notifies nobody, when the request was cancelled or decided meanwhile', async () => {
    jest.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async (command: object) => {
      if ((command as { input: { TableName: string } }).input.TableName === 'sessions') return { Item: sessionItem() };
      if (command.constructor.name !== 'UpdateItemCommand') return { Item: marshall({ ...KEY, status: 'PENDING' }) };
      throw new ConditionalCheckFailedException({ message: 'failed', $metadata: {} });
    });
    const publish = jest.spyOn(SNSClient.prototype, 'send').mockImplementation(async () => ({}));

    const result = await lambdaHandler({
      ...createSessionEvent(sessionClaims({ 'cognito:groups': 'ADMIN' })),
      body: JSON.stringify({ ...KEY, comment: 'No' }),
    });

    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'NOT_PENDING' });
    expect(publish).not.toHaveBeenCalled();
  });
});
