import { AttributeValue } from '@aws-sdk/client-dynamodb';

export type PaginationCursor = Record<string, AttributeValue>;

export function encodePaginationCursor(cursor: object): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodePaginationCursor<T = PaginationCursor>(cursor: string): T | undefined {
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as T;
  } catch {
    return undefined;
  }
}
