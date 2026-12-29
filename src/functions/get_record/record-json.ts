import { AttributeValue } from '@aws-sdk/client-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';

// The record as values that JSON can hold: sets become arrays and binary values Base64. Whole numbers that JavaScript
// cannot hold exactly become strings of digits, other numbers are rounded to what it can hold.
export function recordToJson(record: Record<string, AttributeValue>): Record<string, unknown> {
  return toJsonSafe(unmarshall(record, { wrapNumbers: toExactNumber })) as Record<string, unknown>;
}

function toJsonSafe(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString('base64');
  }

  if (value instanceof Set) {
    return Array.from(value, toJsonSafe);
  }

  if (Array.isArray(value)) {
    return value.map(toJsonSafe);
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, nestedValue]) => [key, toJsonSafe(nestedValue)]));
  }

  return value;
}

function toExactNumber(text: string): number | string {
  const number = Number(text);

  if (!Number.isInteger(number) || Number.isSafeInteger(number)) {
    return number;
  }

  return wholeDigits(text) ?? number;
}

// All digits of a whole number, also of one with an exponent. Undefined when the number has decimals.
function wholeDigits(text: string): string | undefined {
  const parts = /^(-?)(\d+)(?:\.(\d+))?(?:E([+-]?\d+))?$/i.exec(text);
  if (!parts) return undefined;

  const [, sign, integer, fraction = '', exponent = '0'] = parts;
  const digits = `${integer}${fraction}`;
  const wholeLength = integer.length + Number(exponent);
  if (/[1-9]/.test(digits.slice(wholeLength))) return undefined;

  return `${sign}${digits.slice(0, wholeLength).padEnd(wholeLength, '0').replace(/^0+/, '')}`;
}
