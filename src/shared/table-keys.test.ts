import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  describeTableKeys,
  hasReducedKeys,
  KeyAttribute,
  reduceKey,
  reduceKeyPrefix,
  TableKeys,
  toRecordKey,
} from './table-keys';

const stringKey: KeyAttribute = { role: 'Partition key', name: 'id', type: 'S' };
const numberKey: KeyAttribute = { role: 'Partition key', name: 'id', type: 'N' };
const binaryKey: KeyAttribute = { role: 'Sort key', name: 'hash', type: 'B' };

describe('reduceKey', () => {
  test.each(['order-1', '05', ' padded ', '+5'])('keeps the string key "%s" as it is', (text) => {
    expect(reduceKey(stringKey, text)).toEqual({ valid: true, value: text });
  });

  test.each([
    ['5', '5'],
    ['05', '5'],
    ['+5', '5'],
    ['5.0', '5'],
    ['5.10', '5.1'],
    ['-05.50', '-5.5'],
    ['0.5', '0.5'],
    ['00.5', '0.5'],
    ['100', '100'],
    ['0', '0'],
    ['000', '0'],
    ['-0', '0'],
    ['-0.00', '0'],
    ['1735500000000', '1735500000000'],
    ['12345678901234567890123456789012345678', '12345678901234567890123456789012345678'],
    // Zeros around the significant digits do not count towards the 38.
    [`0.${'0'.repeat(50)}1`, `0.${'0'.repeat(50)}1`],
    [`1${'0'.repeat(99)}`, `1${'0'.repeat(99)}`],
  ])('reduces the number key %s to %s', (text, value) => {
    expect(reduceKey(numberKey, text)).toEqual({ valid: true, value });
  });

  test.each([
    '',
    'abc',
    '1e5',
    '0x10',
    '1,5',
    '1 000',
    ' 5',
    '5\n',
    '--5',
    '-',
    '.',
    '1.2.3',
    'NaN',
    'Infinity',
    '٥',
    '123456789012345678901234567890123456789',
    '1.23456789012345678901234567890123456789',
    `1${'0'.repeat(100)}`,
  ])('refuses the number key "%s"', (text) => {
    expect(reduceKey(numberKey, text)).toEqual({
      valid: false,
      message: expect.stringMatching(/^Partition key must be a number\. Enter digits/),
    });
  });

  test.each(['aGVsbG8=', 'AA==', '+/+/'])('keeps the binary key %s as it is', (text) => {
    expect(reduceKey(binaryKey, text)).toEqual({ valid: true, value: text });
  });

  test.each([
    ['empty', ''],
    ['without padding', 'aGVsbG8'],
    ['URL-safe', '-_-_'],
    ['with a line break', 'aGVs\nbG8='],
    ['with leftover bits, a second spelling of AA==', 'AB=='],
    ['not Base64', 'hello!'],
  ])('refuses a binary key that is %s', (_, text) => {
    expect(reduceKey(binaryKey, text)).toEqual({
      valid: false,
      message: expect.stringMatching(/^Sort key is binary\. Enter it in standard Base64/),
    });
  });

  test('refuses an empty string key', () => {
    expect(reduceKey(stringKey, '')).toMatchObject({ valid: false });
  });
});

describe('reduceKeyPrefix', () => {
  test('keeps a prefix of a string key as it is', () => {
    expect(reduceKeyPrefix(stringKey, 'order-')).toEqual({ valid: true, value: 'order-' });
  });

  test.each([
    [numberKey, '5'],
    [binaryKey, 'aGVs'],
  ])('refuses a prefix of a key that is not a string', (key, text) => {
    expect(reduceKeyPrefix(key, text)).toEqual({ valid: false, message: expect.stringContaining('"Equals"') });
  });

  test.each([stringKey, numberKey, binaryKey])('accepts the empty prefix, which matches every key', (key) => {
    expect(reduceKeyPrefix(key, '')).toEqual({ valid: true, value: '' });
  });
});

describe('hasReducedKeys', () => {
  const numberTable: TableKeys = { partitionKey: numberKey };
  const compositeTable: TableKeys = { partitionKey: numberKey, sortKey: binaryKey };

  test.each([
    ['reduced keys', compositeTable, { targetPk: '5', targetSk: 'AA==' }, true],
    ['another spelling of the number', compositeTable, { targetPk: '05', targetSk: 'AA==' }, false],
    ['a sort key of another type', compositeTable, { targetPk: '5', targetSk: 'DETAILS' }, false],
    ['no sort key although the table has one', compositeTable, { targetPk: '5' }, false],
    ['a sort key that the table does not have', numberTable, { targetPk: '5', targetSk: 'AA==' }, false],
    ['no sort key for a table without one', numberTable, { targetPk: '5' }, true],
  ])('answers for %s', (_, tableKeys, keys, expected) => {
    expect(hasReducedKeys(tableKeys, keys)).toBe(expected);
  });
});

describe('toRecordKey', () => {
  test('sends each key in its type', () => {
    const tableKeys: TableKeys = { partitionKey: numberKey, sortKey: binaryKey };

    expect(toRecordKey(tableKeys, { targetPk: '5', targetSk: 'aGVsbG8=' })).toEqual({
      id: { N: '5' },
      hash: { B: Buffer.from('hello') },
    });
  });

  test('leaves out the sort key of a table without one', () => {
    expect(toRecordKey({ partitionKey: stringKey }, { targetPk: 'order-1' })).toEqual({ id: { S: 'order-1' } });
  });
});

describe('describeTableKeys', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const describedAs = (answer: object) => {
    jest.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async () => answer);
    return describeTableKeys(new DynamoDBClient({}), 'orders');
  };

  test('reads names and types, whatever the order and the other attributes', async () => {
    expect(
      await describedAs({
        Table: {
          KeySchema: [
            { AttributeName: 'hash', KeyType: 'RANGE' },
            { AttributeName: 'id', KeyType: 'HASH' },
          ],
          AttributeDefinitions: [
            { AttributeName: 'indexed', AttributeType: 'S' },
            { AttributeName: 'hash', AttributeType: 'B' },
            { AttributeName: 'id', AttributeType: 'N' },
          ],
        },
      }),
    ).toEqual({ partitionKey: numberKey, sortKey: binaryKey });
  });

  test('has no sort key for a table without one', async () => {
    expect(
      await describedAs({
        Table: {
          KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
          AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
        },
      }),
    ).toEqual({ partitionKey: stringKey, sortKey: undefined });
  });

  test('is undefined without a table description', async () => {
    expect(await describedAs({})).toBeUndefined();
  });
});
