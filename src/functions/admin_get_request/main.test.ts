import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { createSessionEvent, sessionClaims } from '../../shared/testing/session-events';
import { sessionItem } from '../../shared/testing/session-records';

describe('GET /admin/request behind the session guard', () => {
  let lambdaHandler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;
  let tables: Record<string, unknown>;
  let tablesRead: string[];

  beforeAll(() => {
    process.env.COGNITO_CLIENT_ID = 'web-client';
    process.env.USERNAME_PREFIX = 'external-idp_';
    process.env.SESSIONS_TABLE_NAME = 'sessions';
    process.env.GRANTS_TABLE_NAME = 'grants';
    // The guard's session store reads its table name when the handler module loads.
    ({ lambdaHandler } = jest.requireActual('./main'));
  });

  beforeEach(() => {
    jest.spyOn(console, 'info').mockImplementation();
    tablesRead = [];
    tables = {
      sessions: { Item: sessionItem() },
      grants: { Items: [marshall({ pk: 'USER#user-2', status: 'PENDING' })] },
    };
    jest.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async (command: unknown) => {
      const table = (command as { input: { TableName: string } }).input.TableName;
      tablesRead.push(table);
      return tables[table];
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const pendingRequests = (groups?: string) => ({
    ...createSessionEvent(sessionClaims({ 'cognito:groups': groups })),
    queryStringParameters: { status: 'PENDING' },
  });

  test('lists requests for an administrator with an active session', async () => {
    const result = await lambdaHandler(pendingRequests('ADMIN'));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ count: 1, items: [{ pk: 'USER#user-2', status: 'PENDING' }] });
  });

  test('still refuses a requester with an active session', async () => {
    const result = await lambdaHandler(pendingRequests());

    expect(result.statusCode).toBe(401);
    expect(JSON.parse(result.body)).toEqual({ message: 'Unauthorized' });
    expect(tablesRead).toEqual(['sessions']);
  });

  test('reads no requests for an administrator whose session expired', async () => {
    tables.sessions = { Item: sessionItem({ idleExpiresAt: Date.now() - 1 }) };

    const result = await lambdaHandler(pendingRequests('ADMIN'));

    expect(result.statusCode).toBe(401);
    expect(JSON.parse(result.body)).toEqual({ message: 'Session expired', code: 'SESSION_EXPIRED' });
    expect(tablesRead).toEqual(['sessions']);
  });
});
