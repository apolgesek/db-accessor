import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { createSessionEvent, sessionClaims } from '../../shared/testing/session-events';
import { sessionItem } from '../../shared/testing/session-records';

describe('GET /request behind the session guard', () => {
  let lambdaHandler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;
  let readGrants: jest.Mock;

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
    readGrants = jest.fn();
    jest
      .spyOn(DynamoDBClient.prototype, 'send')
      .mockImplementation(async (command: unknown) =>
        (command as { input: { TableName: string } }).input.TableName === 'sessions'
          ? { Item: sessionItem() }
          : readGrants(),
      );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("lists the user's own requests", async () => {
    readGrants.mockResolvedValue({ Items: [marshall({ pk: 'USER#user-1', status: 'PENDING' })] });

    const result = await lambdaHandler(createSessionEvent(sessionClaims()));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({
      userId: 'user-1',
      count: 1,
      items: [{ pk: 'USER#user-1', status: 'PENDING', isAvailable: false }],
    });
  });

  // The UI takes a 401 without a code for the end of the login and signs the user out.
  test('answers a failed read with a server error, not a refusal of the login', async () => {
    readGrants.mockRejectedValue(new Error('Throughput exceeded'));

    const result = await lambdaHandler(createSessionEvent(sessionClaims()));

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body)).toEqual({ message: 'Internal server error' });
  });
});
