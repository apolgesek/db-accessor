import { ConditionalCheckFailedException, DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { NewAuditEntry } from '../../shared/audit-entry';
import { DynamoDbAuditWriter } from './audit-writer';

const entry: NewAuditEntry = {
  userId: 'user-1',
  createdAt: Date.UTC(2026, 11, 31, 23, 59, 59, 999),
  accountId: '111111111111',
  region: 'eu-central-1',
  table: 'orders',
  targetPk: 'order-1',
  targetSk: 'DETAILS',
  requestId: 'request-1',
  issueKey: 'ISSUE-1',
  recordFound: true,
  unredactedPaths: ['customer.email'],
};

describe('DynamoDbAuditWriter', () => {
  let send: jest.Mock;
  let writer: DynamoDbAuditWriter;

  beforeEach(() => {
    send = jest.fn().mockResolvedValue({});
    writer = new DynamoDbAuditWriter({ send } as unknown as DynamoDBClient, 'audit');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const puts = () => send.mock.calls.map(([command]) => (command as PutItemCommand).input);

  test('stores the complete entry with the keys of both indexes', async () => {
    await writer.write(entry);

    expect(puts()).toHaveLength(1);
    expect(puts()[0].TableName).toBe('audit');
    expect(unmarshall(puts()[0].Item!)).toEqual({
      userId: 'user-1',
      createdAt: 1798761599999,
      accountId: '111111111111',
      region: 'eu-central-1',
      table: 'orders',
      targetPk: 'order-1',
      targetSk: 'DETAILS',
      requestId: 'request-1',
      issueKey: 'ISSUE-1',
      recordFound: true,
      unredactedPaths: ['customer.email'],
      gsiAllPk: 'AUDITBUCKET#2026-12',
      gsiAllSk: '1798761599999#user-1#request-1',
      gsiAccountRegionTablePk: 'AUDIT#111111111111#eu-central-1#orders',
      gsiAccountRegionTableSk: '1798761599999#user-1#request-1',
    });
  });

  test('stores a second read in the same millisecond as an entry of its own', async () => {
    send.mockRejectedValueOnce(taken()).mockRejectedValueOnce(taken());

    await writer.write(entry);

    expect(puts()).toHaveLength(3);
    expect(puts().map((put) => put.ConditionExpression)).toEqual(Array(3).fill('attribute_not_exists(userId)'));
    // Two milliseconds later is the next month.
    expect(unmarshall(puts()[2].Item!)).toMatchObject({
      createdAt: 1798761600001,
      gsiAllPk: 'AUDITBUCKET#2027-01',
      gsiAllSk: '1798761600001#user-1#request-1',
      gsiAccountRegionTableSk: '1798761600001#user-1#request-1',
    });
  });

  test('fails when the millisecond is still taken after the fifth retry', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation();
    send.mockRejectedValue(taken());

    await expect(writer.write(entry)).rejects.toThrow(ConditionalCheckFailedException);

    expect(puts()).toHaveLength(6);
    expect(logged.mock.calls).toEqual([
      ['{"operation":"writeAuditEntry","outcome":"failed","reason":"ConditionalCheckFailedException"}'],
    ]);
  });

  test('fails at once for any other error, logging its name but no user or record key', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation();
    send.mockRejectedValue(Object.assign(new Error('user-1 read order-1'), { name: 'ThrottlingException' }));

    await expect(writer.write(entry)).rejects.toThrow();

    expect(puts()).toHaveLength(1);
    expect(logged.mock.calls).toEqual([
      ['{"operation":"writeAuditEntry","outcome":"failed","reason":"ThrottlingException"}'],
    ]);
  });
});

function taken() {
  return new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });
}
