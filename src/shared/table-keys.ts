import { AttributeValue, DescribeTableCommand, DynamoDBClient, KeyType } from '@aws-sdk/client-dynamodb';
import { APIGatewayProxyResult } from 'aws-lambda';
import { APIResponse } from './response';
import { RecordKeys } from './ruleset';

export type KeyAttribute = {
  role: 'Partition key' | 'Sort key';
  name: string;
  type: 'S' | 'N' | 'B';
};

export type TableKeys = { partitionKey: KeyAttribute; sortKey?: KeyAttribute };

// Either the one spelling of the key, or why the entered text is refused, in words for the user.
export type ReducedKey = { valid: true; value: string } | { valid: false; message: string };

// DynamoDB rounds beyond this many digits, so that two different texts could name the same key.
const MAX_SIGNIFICANT_DIGITS = 38;
const MAX_NUMBER_LENGTH = 100;

// Undefined when DynamoDB does not describe the keys. A table that does not exist throws.
export async function describeTableKeys(targetDbClient: DynamoDBClient, table: string): Promise<TableKeys | undefined> {
  const { Table: description } = await targetDbClient.send(new DescribeTableCommand({ TableName: table }));

  const findKey = (keyType: KeyType, role: KeyAttribute['role']): KeyAttribute | undefined => {
    const name = description?.KeySchema?.find((key) => key.KeyType === keyType)?.AttributeName;
    if (!name) return undefined;

    const type = description?.AttributeDefinitions?.find((attribute) => attribute.AttributeName === name)
      ?.AttributeType as KeyAttribute['type'] | undefined;
    if (!type) throw new Error('A key of the table has no type');
    return { role, name, type };
  };

  const partitionKey = findKey('HASH', 'Partition key');
  return partitionKey && { partitionKey, sortKey: findKey('RANGE', 'Sort key') };
}

// Ruleset scopes are matched on the text of a key, while DynamoDB takes 5, 05 and 5.0 for the same number. Every key
// must therefore be reduced before it is matched or stored, or another spelling would avoid the redaction.
export function reduceKey({ role, type }: KeyAttribute, text: string): ReducedKey {
  switch (type) {
    case 'S':
      return text ? { valid: true, value: text } : { valid: false, message: `${role} must not be empty.` };
    case 'N': {
      const value = reduceNumber(text);
      return value === undefined
        ? {
            valid: false,
            message: `${role} must be a number. Enter digits with an optional sign and decimal point, such as 42 or -0.5, with at most ${MAX_SIGNIFICANT_DIGITS} significant digits and ${MAX_NUMBER_LENGTH} characters.`,
          }
        : { valid: true, value };
    }
    case 'B':
      return isBase64(text)
        ? { valid: true, value: text }
        : {
            valid: false,
            message: `${role} is binary. Enter it in standard Base64 with padding, such as aGVsbG8=.`,
          };
  }
}

// The empty prefix matches every key, whatever its type.
export function reduceKeyPrefix({ role, type }: KeyAttribute, text: string): ReducedKey {
  if (type === 'S' || text === '') {
    return { valid: true, value: text };
  }

  return {
    valid: false,
    message: `${role} is ${type === 'N' ? 'a number' : 'binary'}, so "Begins with" is not available. Use "Equals" with the exact key.`,
  };
}

// Whether stored keys are still what `reduceKey` makes of them for this table.
export function hasReducedKeys({ partitionKey, sortKey }: TableKeys, { targetPk, targetSk }: RecordKeys): boolean {
  const isReduced = (key: KeyAttribute, text: string) => {
    const reduced = reduceKey(key, text);
    return reduced.valid && reduced.value === text;
  };

  return isReduced(partitionKey, targetPk) && (sortKey ? isReduced(sortKey, targetSk ?? '') : !targetSk);
}

// Takes reduced keys.
export function toRecordKey(
  { partitionKey, sortKey }: TableKeys,
  { targetPk, targetSk }: RecordKeys,
): Record<string, AttributeValue> {
  return {
    [partitionKey.name]: toKeyValue(partitionKey, targetPk),
    ...(sortKey ? { [sortKey.name]: toKeyValue(sortKey, targetSk ?? '') } : {}),
  };
}

// Takes a reduced key, or a reduced prefix of a string key.
export function toKeyValue({ type }: KeyAttribute, value: string): AttributeValue {
  switch (type) {
    case 'S':
      return { S: value };
    case 'N':
      return { N: value };
    case 'B':
      return { B: Buffer.from(value, 'base64') };
  }
}

// The answer for a key that does not fit its type.
export function invalidKey({ message }: { message: string }): APIGatewayProxyResult {
  return APIResponse.error(400, message, { code: 'INVALID_KEY' });
}

function reduceNumber(text: string): string | undefined {
  const parts = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!parts || text.length > MAX_NUMBER_LENGTH) return undefined;

  const [, sign, integer, fraction = ''] = parts;
  const significantDigits = `${integer}${fraction}`.replace(/^0+/, '').replace(/0+$/, '');
  if (significantDigits.length > MAX_SIGNIFICANT_DIGITS) return undefined;
  if (!significantDigits) return '0';

  const reducedInteger = integer.replace(/^0+(?=\d)/, '');
  const reducedFraction = fraction.replace(/0+$/, '');
  return `${sign === '-' ? '-' : ''}${reducedInteger}${reducedFraction ? `.${reducedFraction}` : ''}`;
}

// Decoding ignores what is not Base64, so only text that comes back the same is its exact spelling.
function isBase64(text: string): boolean {
  return text !== '' && Buffer.from(text, 'base64').toString('base64') === text;
}
