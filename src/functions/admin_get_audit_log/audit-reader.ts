import { AttributeValue, DynamoDBClient, QueryCommand } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import {
  AUDIT_INDEXES,
  getAuditAccountRegionTablePk,
  getAuditAllPk,
  getAuditIndexSkBounds,
  ListedAuditEntry,
  toListedAuditEntry,
} from '../../shared/audit-entry';
import { errorSummary } from '../../shared/error-summary';
import { decodePaginationCursor, encodePaginationCursor, PaginationCursor } from '../../shared/pagination';
import { DAY_MS, getTimeBucket } from '../../shared/time.util';

const MAX_QUERIES = 10;

export type AuditFilter = {
  startDate: string; // YYYY-MM-DD, UTC, inclusive
  endDate: string; // YYYY-MM-DD, UTC, inclusive
  userId?: string;
  accountId?: string;
  region?: string;
  table?: string;
};

export type AuditPageRequest = { limit: number; cursor?: string };

export type AuditPage = { items: ListedAuditEntry[]; nextCursor?: string };

export interface AuditReader {
  // Newest first. A page can hold fewer entries than `limit`, or none, and still have a `nextCursor`. Throws
  // InvalidCursorError for a cursor that was not returned for the same filter.
  list(filter: AuditFilter, page: AuditPageRequest): Promise<AuditPage>;
}

export class InvalidCursorError extends Error {
  constructor() {
    super('The cursor does not fit the filter');
    this.name = 'InvalidCursorError';
  }
}

// Where to continue: after `startKey`, or at the newest entry of the partition. `month` is set only when reading month
// by month, and absent for the newest month.
type Position = { month?: string; startKey?: PaginationCursor };

type Partition = {
  indexName?: string; // absent for the table itself
  month?: string; // when it holds only one month of the entries
  pkName: string;
  pk: string;
  skName: string;
  between: [string, string] | [number, number]; // inclusive
  filters: Omit<AuditFilter, 'startDate' | 'endDate'>; // what the keys do not cover
};

export class DynamoDbAuditReader implements AuditReader {
  constructor(
    private readonly ddbClient: DynamoDBClient,
    private readonly tableName: string,
  ) {}

  async list(filter: AuditFilter, { limit, cursor }: AuditPageRequest): Promise<AuditPage> {
    let position: Position | undefined = cursor === undefined ? {} : decodeCursor(cursor, filter);
    const items: ListedAuditEntry[] = [];

    try {
      for (let queries = 0; position && queries < MAX_QUERIES && items.length < limit; queries++) {
        const result = await this.query(filter, position, limit - items.length);
        items.push(...result.items);
        position = result.next;
      }
    } catch (err) {
      const { reason } = errorSummary(err);
      console.error(JSON.stringify({ operation: 'listAuditEntries', outcome: 'failed', reason }));
      throw err;
    }

    return { items, ...(position && { nextCursor: encodeCursor(position, filter) }) };
  }

  private async query(
    filter: AuditFilter,
    position: Position,
    limit: number,
  ): Promise<{ items: ListedAuditEntry[]; next?: Position }> {
    const { indexName, month, pkName, pk, skName, between, filters } = getPartition(filter, position.month);
    const activeFilters = Object.entries(filters).filter(([, value]) => value !== undefined);
    const { Items = [], LastEvaluatedKey } = await this.ddbClient.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: indexName,
        ScanIndexForward: false,
        // DynamoDB counts entries before it filters them, so a limit would leave filtered pages nearly empty.
        Limit: activeFilters.length > 0 ? undefined : limit,
        KeyConditionExpression: '#pk = :pk AND #sk BETWEEN :from AND :to',
        FilterExpression: activeFilters.map(([name]) => `#${name} = :${name}`).join(' AND ') || undefined,
        ExpressionAttributeNames: {
          '#pk': pkName,
          '#sk': skName,
          ...Object.fromEntries(activeFilters.map(([name]) => [`#${name}`, name])),
        },
        ExpressionAttributeValues: marshall({
          ':pk': pk,
          ':from': between[0],
          ':to': between[1],
          ...Object.fromEntries(activeFilters.map(([name, value]) => [`:${name}`, value])),
        }),
        ExclusiveStartKey: position.startKey,
      }),
    );

    const returned = Items.slice(0, limit);
    const startKey =
      Items.length > limit ? pick(returned[limit - 1], ['userId', 'createdAt', pkName, skName]) : LastEvaluatedKey;

    return {
      items: returned.map((item) => toListedAuditEntry(unmarshall(item) as ListedAuditEntry)),
      next: startKey ? { month, startKey } : month ? getPreviousMonth(month, filter) : undefined,
    };
  }
}

function getPartition(filter: AuditFilter, month = getTimeBucket(getTimeRange(filter).to - 1)): Partition {
  const { userId, accountId, region, table } = filter;
  const { from, to } = getTimeRange(filter);

  if (accountId && region && table) {
    return {
      ...AUDIT_INDEXES.accountRegionTable,
      pk: getAuditAccountRegionTablePk(accountId, region, table),
      between: getAuditIndexSkBounds(from, to),
      filters: { userId },
    };
  }

  if (userId) {
    return {
      pkName: 'userId',
      pk: userId,
      skName: 'createdAt',
      between: [from, to - 1],
      filters: { accountId, region, table },
    };
  }

  return {
    ...AUDIT_INDEXES.all,
    month,
    pk: getAuditAllPk(month),
    between: getAuditIndexSkBounds(from, to),
    filters: { accountId, region, table },
  };
}

// `to` is excluded.
function getTimeRange({ startDate, endDate }: AuditFilter): { from: number; to: number } {
  return { from: Date.parse(startDate), to: Date.parse(endDate) + DAY_MS };
}

function getPreviousMonth(month: string, filter: AuditFilter): Position | undefined {
  const previous = getTimeBucket(Date.parse(`${month}-01`) - 1);
  return previous >= getTimeBucket(getTimeRange(filter).from) ? { month: previous } : undefined;
}

function pick(item: Record<string, AttributeValue>, names: string[]): PaginationCursor {
  return Object.fromEntries(names.map((name) => [name, item[name]]));
}

function encodeCursor(position: Position, filter: AuditFilter): string {
  return encodePaginationCursor({ ...position, filter: toComparable(filter) });
}

function decodeCursor(cursor: string, filter: AuditFilter): Position {
  const decoded = decodePaginationCursor<Position & { filter?: string }>(cursor);
  if (decoded?.filter !== toComparable(filter)) throw new InvalidCursorError();

  return { month: decoded.month, startKey: decoded.startKey };
}

function toComparable({ startDate, endDate, userId, accountId, region, table }: AuditFilter): string {
  return JSON.stringify([startDate, endDate, userId, accountId, region, table]);
}
