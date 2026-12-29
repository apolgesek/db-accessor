import { ConditionalCheckFailedException, DynamoDBClient, UpdateItemCommandInput } from '@aws-sdk/client-dynamodb';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { EntityRequest } from '../../shared/entity-request';
import { createSessionEvent, sessionClaims } from '../../shared/testing/session-events';
import { sessionItem } from '../../shared/testing/session-records';

const HOUR_MS = 3_600_000;
const KEY = { pk: 'USER#user-2', sk: 'REQUEST#1767600000000#5f5d7728-9b3a-4f14-8ef0-8f64645750ee' };

describe('PUT /admin/revoke-request', () => {
  let lambdaHandler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;
  let stored: EntityRequest | undefined;
  let read: jest.Mock;
  let update: jest.Mock;
  let publish: jest.SpyInstance;

  beforeAll(() => {
    process.env.COGNITO_CLIENT_ID = 'web-client';
    process.env.USERNAME_PREFIX = 'external-idp_';
    process.env.SESSIONS_TABLE_NAME = 'sessions';
    process.env.GRANTS_TABLE_NAME = 'grants';
    process.env.REQUEST_STATUS_TOPIC_ARN = 'topic';
    // The guard's session store reads its table name when the handler module loads.
    ({ lambdaHandler } = jest.requireActual('./main'));
  });

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation();
    stored = grant();
    read = jest.fn(() => ({ Item: stored && marshall(stored) }));
    update = jest.fn((input: UpdateItemCommandInput) => {
      const { ':revoked': status, ':revokedBy': revokedBy } = unmarshall(input.ExpressionAttributeValues!);
      return { Attributes: marshall({ ...stored, status, revokedBy }) };
    });
    jest.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async (command: object) => {
      const { input } = command as { input: { TableName: string } };
      if (input.TableName === 'sessions') return { Item: sessionItem() };
      return command.constructor.name === 'UpdateItemCommand' ? update(input) : read(input);
    });
    publish = jest.spyOn(SNSClient.prototype, 'send').mockImplementation(async () => ({}));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const revoke = (body: object = {}, groups = 'ADMIN') =>
    lambdaHandler({
      ...createSessionEvent(sessionClaims({ 'cognito:groups': groups })),
      body: JSON.stringify({ ...KEY, comment: 'Approved by mistake', ...body }),
    });

  test('revokes an active grant and keeps its approval', async () => {
    const result = await revoke();

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({
      ...stored,
      status: 'REVOKED',
      revokedBy: {
        role: 'ADMIN',
        username: 'user-1',
        revokedAt: expect.stringMatching(/^\d{4}-.*Z$/),
        comment: 'Approved by mistake',
      },
    });
    expect(update.mock.calls[0][0]).toMatchObject({
      Key: marshall(KEY),
      UpdateExpression: 'SET #status = :revoked, #revokedBy = :revokedBy',
      ConditionExpression: '#status = :approved',
      ReturnValues: 'ALL_NEW',
    });
    expect(update.mock.calls[0][0].ExpressionAttributeValues).toMatchObject({ ':approved': { S: 'APPROVED' } });
  });

  test('tells the requester why', async () => {
    await revoke();

    expect(publish).toHaveBeenCalledTimes(1);
    const { input } = publish.mock.calls[0][0] as PublishCommand;
    expect(JSON.parse(input.Message!)).toMatchObject({
      version: 1,
      eventType: 'RequestRevoked',
      status: 'REVOKED',
      actor: { role: 'ADMIN', username: 'user-1' },
      request: { ...KEY, userId: 'user-2', comment: 'Approved by mistake' },
    });
  });

  test.each<[string, Partial<EntityRequest>]>([
    ['pending', { status: 'PENDING', approvedBy: [] }],
    ['rejected', { status: 'REJECTED', approvedBy: [] }],
    ['revoked already', { status: 'REVOKED' }],
    ['expired', { approvedBy: approvedAgo(HOUR_MS) }],
  ])('refuses a grant that is %s', async (_state, overrides) => {
    stored = { ...grant(), ...overrides };

    const result = await revoke();

    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'GRANT_NOT_ACTIVE' });
    expect(update).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  test('publishes nothing when another administrator revoked it first', async () => {
    update.mockRejectedValue(new ConditionalCheckFailedException({ message: 'failed', $metadata: {} }));

    const result = await revoke();

    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'GRANT_NOT_ACTIVE' });
    expect(publish).not.toHaveBeenCalled();
  });

  test('answers 404 for a request that does not exist', async () => {
    stored = undefined;

    expect((await revoke()).statusCode).toBe(404);
  });

  test.each([
    ['without a comment', { comment: undefined }],
    ['with a blank comment', { comment: '  ' }],
    ['with a comment that is too long', { comment: 'x'.repeat(501) }],
    ['with a malformed key', { sk: 'REQUEST#1' }],
  ])('refuses a revocation %s', async (_, body) => {
    expect((await revoke(body)).statusCode).toBe(400);
    expect(read).not.toHaveBeenCalled();
  });

  test('refuses callers who are not administrators', async () => {
    expect((await revoke({}, 'USER')).statusCode).toBe(403);
    expect(read).not.toHaveBeenCalled();
  });
});

function approvedAgo(ms: number): EntityRequest['approvedBy'] {
  return [{ role: 'ADMIN', username: 'admin-1', approvedAt: new Date(Date.now() - ms).toISOString() }];
}

// A one-hour grant.
function grant(): EntityRequest {
  return {
    ...KEY,
    userId: 'user-2',
    status: 'APPROVED',
    duration: 1,
    comment: 'Fine',
    approvedBy: approvedAgo(HOUR_MS / 2),
  } as EntityRequest;
}
