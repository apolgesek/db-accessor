import { ConditionalCheckFailedException, DynamoDBClient, UpdateItemCommandInput } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { createSessionEvent, sessionClaims } from '../../shared/testing/session-events';
import { sessionItem } from '../../shared/testing/session-records';

const SK = 'REQUEST#1767600000000#5f5d7728-9b3a-4f14-8ef0-8f64645750ee';

describe('POST /request/{id}/cancel', () => {
  let lambdaHandler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;
  let update: jest.Mock;

  beforeAll(() => {
    process.env.COGNITO_CLIENT_ID = 'web-client';
    process.env.USERNAME_PREFIX = 'external-idp_';
    process.env.SESSIONS_TABLE_NAME = 'sessions';
    process.env.GRANTS_TABLE_NAME = 'grants';
    // The guard's session store reads its table name when the handler module loads.
    ({ lambdaHandler } = jest.requireActual('./main'));
  });

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation();
    update = jest.fn().mockResolvedValue({});
    jest.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async (command: object) => {
      const { input } = command as { input: { TableName: string } };
      return input.TableName === 'sessions' ? { Item: sessionItem() } : update(input);
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const cancel = (sk = SK) =>
    lambdaHandler({
      ...createSessionEvent(sessionClaims()),
      pathParameters: { id: Buffer.from(sk).toString('base64url') },
    });

  const refuseWrite = (stored?: object) =>
    update.mockRejectedValue(
      new ConditionalCheckFailedException({
        $metadata: {},
        message: 'The conditional request failed',
        Item: stored && marshall(stored),
      }),
    );

  test("cancels the caller's own pending request and takes it off the pending list", async () => {
    expect((await cancel()).statusCode).toBe(200);

    expect(update).toHaveBeenCalledTimes(1);
    const input: UpdateItemCommandInput = update.mock.calls[0][0];
    expect(input).toMatchObject({
      TableName: 'grants',
      Key: { pk: { S: 'USER#user-1' }, sk: { S: SK } },
      UpdateExpression: 'SET #status = :cancelled, #cancelledAt = :cancelledAt REMOVE #gsiPendingPk, #gsiPendingSk',
      ConditionExpression: '#status = :pending',
      ExpressionAttributeValues: {
        ':pending': { S: 'PENDING' },
        ':cancelled': { S: 'CANCELLED' },
        ':cancelledAt': { S: expect.stringMatching(/^\d{4}-.*Z$/) },
      },
    });
  });

  test.each(['APPROVED', 'REJECTED', 'CANCELLED', 'REVOKED'])('refuses a request that is %s', async (status) => {
    refuseWrite({ status });

    const result = await cancel();

    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'NOT_PENDING' });
  });

  test('does not find a request that the caller does not have', async () => {
    refuseWrite();

    const result = await cancel();

    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body)).not.toHaveProperty('code');
  });

  test.each(['', 'REQUEST#1', `UNREDACT#${SK}`])('refuses the malformed ID "%s"', async (sk) => {
    expect((await cancel(sk)).statusCode).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  test('answers any other failed write with a server error', async () => {
    update.mockRejectedValue(new Error('Throughput exceeded'));

    expect((await cancel()).statusCode).toBe(500);
  });
});
