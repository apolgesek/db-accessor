import { ConditionalCheckFailedException, DynamoDBClient, UpdateItemCommandInput } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { EntityRequest } from '../../shared/entity-request';
import { createSessionEvent, sessionClaims } from '../../shared/testing/session-events';
import { sessionItem } from '../../shared/testing/session-records';

const HOUR_MS = 3_600_000;

describe('POST /request/{id}/unredact behind the session guard', () => {
  let lambdaHandler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;
  let stored: EntityRequest | undefined;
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
    stored = grant();
    update = jest.fn(appendToStored);
    jest.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async (command: object) => {
      const { input } = command as { input: { TableName: string } };
      if (input.TableName === 'sessions') return { Item: sessionItem() };
      if (command.constructor.name === 'UpdateItemCommand') return update(input);
      return { Item: stored && marshall(stored, { removeUndefinedValues: true }) };
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // The grants table's side of the write: a condition on the status, then an append to the list as it is stored now.
  function appendToStored(input: UpdateItemCommandInput) {
    expect(input.UpdateExpression).toBe(
      'SET #unredactRequests = list_append(if_not_exists(#unredactRequests, :empty), :entry)',
    );
    expect(input.ConditionExpression).toBe('#status = :approved');
    expect(input.ExpressionAttributeNames).toEqual({ '#unredactRequests': 'unredactRequests', '#status': 'status' });

    const { ':entry': entry, ':approved': approved } = unmarshall(input.ExpressionAttributeValues ?? {});
    if (!stored || stored.status !== approved) {
      throw new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });
    }
    stored = { ...stored, unredactRequests: [...(stored.unredactRequests ?? []), ...entry] } as EntityRequest;
    return {};
  }

  const unredact = (...paths: string[]) =>
    lambdaHandler({
      ...createSessionEvent(sessionClaims()),
      pathParameters: { id: Buffer.from('REQUEST#1#request-1').toString('base64url') },
      body: JSON.stringify({ reason: 'Support case', paths }),
    });

  test('stores an auto-approved unredact request for an active grant', async () => {
    const result = await unredact('customer.email');

    expect(result.statusCode).toBe(201);
    expect(stored?.unredactRequests).toEqual([
      {
        requestId: JSON.parse(result.body).id,
        createdAt: expect.any(String),
        reason: 'Support case',
        paths: ['customer.email'],
        approvalRequired: false,
        approvedBy: [],
      },
    ]);
  });

  test('keeps the first unredact request when a second one is stored', async () => {
    await unredact('customer.email');
    await unredact('customer.phone');

    expect(stored?.unredactRequests?.map(({ paths }) => paths)).toEqual([['customer.email'], ['customer.phone']]);
  });

  test('stores both of two simultaneous unredact requests', async () => {
    const results = await Promise.all([unredact('customer.email'), unredact('customer.phone')]);

    expect(results.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
    expect(stored?.unredactRequests?.flatMap(({ paths }) => paths).sort()).toEqual([
      'customer.email',
      'customer.phone',
    ]);
  });

  test.each<[string, Partial<EntityRequest>]>([
    ['expired', { approvedBy: approvedAgo(HOUR_MS) }],
    ['pending', { status: 'PENDING', approvedBy: [] }],
    ['rejected', { status: 'REJECTED', approvedBy: [] }],
  ])('refuses an unredact request without a write when the grant is %s', async (_state, overrides) => {
    stored = grant(overrides);

    const result = await unredact('customer.email');

    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'GRANT_NOT_ACTIVE' });
    expect(update).not.toHaveBeenCalled();
  });

  test('refuses the unredact request when the grant is no longer approved at the write', async () => {
    update.mockImplementation((input: UpdateItemCommandInput) => {
      stored = grant({ status: 'REJECTED' });
      return appendToStored(input);
    });

    const result = await unredact('customer.email');

    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'GRANT_NOT_ACTIVE' });
    expect(stored?.unredactRequests).toBeUndefined();
  });

  test('answers any other failed write with a server error', async () => {
    update.mockRejectedValue(new Error('Throughput exceeded'));

    expect((await unredact('customer.email')).statusCode).toBe(500);
  });

  test('does not find a request of someone else', async () => {
    stored = undefined;

    const result = await unredact('customer.email');

    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body)).not.toHaveProperty('code');
  });
});

function approvedAgo(ms: number): EntityRequest['approvedBy'] {
  return [{ role: 'ADMIN', username: 'admin-1', approvedAt: new Date(Date.now() - ms).toISOString() }];
}

// A one-hour grant.
function grant(overrides: Partial<EntityRequest> = {}): EntityRequest {
  return {
    pk: 'USER#user-1',
    sk: 'REQUEST#1#request-1',
    status: 'APPROVED',
    duration: 1,
    approvedBy: approvedAgo(HOUR_MS / 2),
    ...overrides,
  } as EntityRequest;
}
