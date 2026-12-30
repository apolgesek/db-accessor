import { AttributeValue, DynamoDBClient, QueryCommand, QueryCommandInput } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { getAuditIndexKeys, NewAuditEntry } from '../../shared/audit-entry';
import { captureLogs } from '../../shared/testing/captured-logs';
import { AuditFilter, DynamoDbAuditReader, InvalidCursorError } from './audit-reader';

const DECEMBER: AuditFilter = { startDate: '2026-12-01', endDate: '2026-12-31' };
const ORDERS = { accountId: '111111111111', region: 'eu-central-1', table: 'orders' };

describe('DynamoDbAuditReader', () => {
  let table: InMemoryAuditTable;
  let reader: DynamoDbAuditReader;

  beforeEach(() => {
    table = new InMemoryAuditTable();
    reader = new DynamoDbAuditReader(table as unknown as DynamoDBClient, 'audit');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const listTargets = async (filter: AuditFilter, limit = 50) =>
    (await reader.list(filter, { limit })).items.map((item) => item.targetPk);

  // Follows the cursors to the end. Returns the record keys of each page.
  const listPages = async (filter: AuditFilter, limit: number) => {
    const pages: string[][] = [];
    let cursor: string | undefined;
    do {
      const page = await reader.list(filter, { limit, cursor });
      pages.push(page.items.map((item) => item.targetPk));
      cursor = page.nextCursor;
    } while (cursor);
    return pages;
  };

  test('lists the entries of one table with a single query, newest first, without the index keys', async () => {
    table.add(entry('2026-12-01T10:00:00.000Z', { targetPk: 'older' }));
    table.add(entry('2026-12-20T10:00:00.000Z', { targetPk: 'newer', unredactedPaths: ['email'] }));
    table.add(entry('2026-12-10T10:00:00.000Z', { table: 'customers' }));
    table.add(entry('2026-12-11T10:00:00.000Z', { region: 'eu-west-1' }));
    table.add(entry('2026-12-12T10:00:00.000Z', { accountId: '222222222222' }));

    const page = await reader.list({ ...DECEMBER, ...ORDERS }, { limit: 50 });

    expect(page.items.map((item) => item.targetPk)).toEqual(['newer', 'older']);
    expect(page.items[0]).toEqual({
      userId: 'user-1',
      createdAt: Date.parse('2026-12-20T10:00:00.000Z'),
      accountId: '111111111111',
      region: 'eu-central-1',
      table: 'orders',
      targetPk: 'newer',
      requestId: 'request-1',
      issueKey: 'ISSUE-1',
      recordFound: true,
      unredactedPaths: ['email'],
    });
    expect(page).not.toHaveProperty('nextCursor');
    expect(table.queriedIndexes).toEqual(['gsiAccountRegionTable']);
  });

  test.each([
    ['only dates', {}, 'gsiAll'],
    ['an account', { accountId: '111111111111' }, 'gsiAll'],
    ['an account and a region', { accountId: '111111111111', region: 'eu-central-1' }, 'gsiAll'],
    ['a table without its account', { table: 'orders' }, 'gsiAll'],
    ['a user', { userId: 'user-1' }, 'table'],
    ['a user and an account', { userId: 'user-1', accountId: '111111111111' }, 'table'],
    ['a table with its account and region', ORDERS, 'gsiAccountRegionTable'],
    ['a table with its account and region, and a user', { ...ORDERS, userId: 'user-1' }, 'gsiAccountRegionTable'],
  ])('filters by %s', async (_, filter: Partial<AuditFilter>, index) => {
    const base = entry('2026-12-10T10:00:00.000Z');
    const others = [
      { userId: 'user-2' },
      { accountId: '222222222222' },
      { region: 'eu-west-1' },
      { table: 'customers' },
    ];
    table.add({ ...base, targetPk: 'match' });
    others.forEach((other, i) =>
      table.add({ ...base, createdAt: base.createdAt + i + 1, ...other, targetPk: 'other' }),
    );

    const { items } = await reader.list({ ...DECEMBER, ...filter }, { limit: 50 });

    expect(items.map((item) => item.targetPk)).toContain('match');
    expect(items.every((item) => Object.entries(filter).every(([key, value]) => item[key as 'table'] === value))).toBe(
      true,
    );
    expect(items).toHaveLength(5 - Object.keys(filter).length);
    expect(new Set(table.queriedIndexes)).toEqual(new Set([index]));
  });

  test.each([
    ['all entries', {}],
    ['the entries of a user', { userId: 'user-1' }],
    ['the entries of a table', ORDERS],
  ])('includes both end days completely, in UTC, for %s', async (_, filter) => {
    table.add(
      entry('2026-12-09T23:59:59.999Z', { targetPk: 'day before' }),
      entry('2026-12-10T00:00:00.000Z', { targetPk: 'first ms' }),
      entry('2026-12-11T23:59:59.999Z', { targetPk: 'last ms' }),
      entry('2026-12-12T00:00:00.000Z', { targetPk: 'day after' }),
    );

    expect(await listTargets({ startDate: '2026-12-10', endDate: '2026-12-11', ...filter })).toEqual([
      'last ms',
      'first ms',
    ]);
  });

  test('lists entries from before the audit log only for their user, and for no account or region', async () => {
    table.addRaw({
      userId: 'user-1',
      createdAt: Date.parse('2026-12-05T10:00:00.000Z'),
      table: 'orders',
      targetPk: 'old',
      targetSk: 'N/A',
    });

    expect((await reader.list({ ...DECEMBER, userId: 'user-1' }, { limit: 50 })).items).toEqual([
      {
        userId: 'user-1',
        createdAt: Date.parse('2026-12-05T10:00:00.000Z'),
        table: 'orders',
        targetPk: 'old',
        targetSk: 'N/A',
      },
    ]);
    expect(await listTargets({ ...DECEMBER, userId: 'user-1', region: 'eu-central-1' })).toEqual([]);
    expect(await listTargets(DECEMBER)).toEqual([]);
  });

  test('lists several months newest first, across a year, reading each month once', async () => {
    table.add(
      entry('2026-11-15T10:00:00.000Z', { targetPk: 'november' }),
      entry('2026-12-31T23:59:59.999Z', { targetPk: 'december' }),
      entry('2027-01-01T00:00:00.000Z', { targetPk: 'january' }),
    );

    expect(await listTargets({ startDate: '2026-11-01', endDate: '2027-01-31' })).toEqual([
      'january',
      'december',
      'november',
    ]);
    expect(table.queriedIndexes).toHaveLength(3);
  });

  test.each([
    ['all entries, across a month boundary', {}],
    ['the entries of a user', { userId: 'user-1' }],
    ['the entries of a table', ORDERS],
    ['filtered entries', { region: 'eu-central-1' }],
  ])('pages through %s without gaps or repeats', async (_, filter) => {
    ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'].forEach((day) =>
      table.add(entry(`${day}T10:00:00.000Z`, { targetPk: day })),
    );

    const pages = await listPages({ startDate: '2026-11-01', endDate: '2026-12-31', ...filter }, 2);

    expect(pages.flat()).toEqual(['2026-12-03', '2026-12-02', '2026-12-01', '2026-11-30', '2026-11-29']);
    expect(pages.every((page) => page.length <= 2)).toBe(true);
  });

  test('pages through entries of several users in the same millisecond', async () => {
    const time = '2026-12-10T10:00:00.000Z';
    ['user-1', 'user-2', 'user-3'].forEach((userId) => table.add(entry(time, { userId, targetPk: userId })));

    expect((await listPages(DECEMBER, 1)).flat()).toEqual(['user-3', 'user-2', 'user-1']);
  });

  test('fills a page although the matching entries are spread over several queries', async () => {
    table.entriesPerQuery = 2;
    ['01', '02', '03', '04', '05', '06'].forEach((day, i) =>
      table.add(entry(`2026-12-${day}T10:00:00.000Z`, { targetPk: day, region: i % 3 ? 'eu-west-1' : 'eu-central-1' })),
    );

    expect(await listTargets({ ...DECEMBER, region: 'eu-central-1' }, 2)).toEqual(['04', '01']);
  });

  test('stops after 10 queries with an empty page that can be continued', async () => {
    table.entriesPerQuery = 1;
    table.add(entry('2026-12-01T10:00:00.000Z', { targetPk: 'match' }));
    for (let i = 0; i < 12; i++) {
      table.add(entry(`2026-12-02T10:00:${10 + i}.000Z`, { region: 'eu-west-1' }));
    }
    const filter = { ...DECEMBER, region: 'eu-central-1' };

    const first = await reader.list(filter, { limit: 50 });

    expect(first).toEqual({ items: [], nextCursor: expect.any(String) });
    expect(table.queriedIndexes).toHaveLength(10);

    const second = await reader.list(filter, { limit: 50, cursor: first.nextCursor });

    expect(second.items.map((item) => item.targetPk)).toEqual(['match']);
    expect(second).not.toHaveProperty('nextCursor');
  });

  test('continues with the next month when the query limit falls between two months', async () => {
    table.add(entry('2026-01-15T10:00:00.000Z', { targetPk: 'january' }));

    const pages = await listPages({ startDate: '2026-01-01', endDate: '2026-12-31' }, 50);

    expect(pages).toEqual([[], ['january']]);
    expect(table.queriedIndexes).toHaveLength(12);
  });

  test('refuses a cursor of other filters or one that is no cursor, reading nothing', async () => {
    table.add(entry('2026-12-01T10:00:00.000Z'), entry('2026-12-02T10:00:00.000Z'));
    const { nextCursor } = await reader.list(DECEMBER, { limit: 1 });
    table.queriedIndexes.length = 0;

    const attempts: [AuditFilter, string][] = [
      [{ ...DECEMBER, userId: 'user-1' }, nextCursor!],
      [{ ...DECEMBER, endDate: '2026-12-30' }, nextCursor!],
      [DECEMBER, 'not-a-cursor'],
      [DECEMBER, Buffer.from('null').toString('base64url')],
    ];
    for (const [filter, cursor] of attempts) {
      await expect(reader.list(filter, { limit: 1, cursor })).rejects.toThrow(InvalidCursorError);
    }
    expect(table.queriedIndexes).toEqual([]);
  });

  test('lists nothing for years whose times have another number of digits', async () => {
    table.add(entry('2026-12-01T10:00:00.000Z'));

    expect(await listTargets({ startDate: '1999-01-01', endDate: '1999-12-31', ...ORDERS })).toEqual([]);
    expect(await listTargets({ startDate: '2300-01-01', endDate: '2300-12-31', ...ORDERS })).toEqual([]);
  });

  test('logs the error name of a failed listing, but not its filters', async () => {
    const logs = captureLogs();
    jest
      .spyOn(table, 'send')
      .mockRejectedValue(Object.assign(new Error('user-1 in orders'), { name: 'ThrottlingException' }));

    await expect(reader.list({ ...DECEMBER, userId: 'user-1' }, { limit: 50 })).rejects.toThrow();

    expect(logs()).toBe('{"operation":"listAuditEntries","outcome":"failed","reason":"ThrottlingException"}');
  });
});

function entry(time: string, overrides: Partial<NewAuditEntry> = {}): NewAuditEntry {
  return {
    userId: 'user-1',
    createdAt: Date.parse(time),
    ...ORDERS,
    targetPk: 'order-1',
    requestId: 'request-1',
    issueKey: 'ISSUE-1',
    recordFound: true,
    unredactedPaths: [],
    ...overrides,
  };
}

type Item = Record<string, string | number | boolean | string[]>;

// Answers queries the way DynamoDB does: entries without the keys of an index are not in it, `Limit` counts entries
// before the filter, and a start key must belong to the queried partition.
class InMemoryAuditTable {
  readonly queriedIndexes: string[] = [];
  entriesPerQuery = Infinity; // stands for the 1 MB limit of a query
  private readonly items: Item[] = [];

  add(...entries: NewAuditEntry[]): void {
    for (const newEntry of entries) this.items.push({ ...newEntry, ...getAuditIndexKeys(newEntry) } as Item);
  }

  addRaw(item: Item): void {
    this.items.push(item);
  }

  async send(command: QueryCommand) {
    const input = command.input;
    const index = input.IndexName ?? 'table';
    this.queriedIndexes.push(index);

    const [pk, sk] = index === 'table' ? ['userId', 'createdAt'] : [`${index}Pk`, `${index}Sk`];
    const keyAttributes = [...new Set(['userId', 'createdAt', pk, sk])];
    const conditions = readConditions(input.KeyConditionExpression!, input);
    expect(conditions.map((condition) => condition.attribute)).toEqual([pk, sk]);

    const startKey = input.ExclusiveStartKey && unmarshall(input.ExclusiveStartKey);
    if (startKey) {
      expect(Object.keys(startKey).sort()).toEqual([...keyAttributes].sort());
      expect(conditions.every((condition) => condition.matches(startKey))).toBe(true);
    }

    const inPartition = this.items
      .filter((item) => conditions.every((condition) => condition.matches(item)))
      .sort((a, b) => (a[sk] < b[sk] ? 1 : -1) * (input.ScanIndexForward === false ? 1 : -1))
      .filter((item) => !startKey || item[sk] < startKey[sk]);
    const read = inPartition.slice(0, Math.min(input.Limit ?? Infinity, this.entriesPerQuery));
    const filters = input.FilterExpression ? readConditions(input.FilterExpression, input) : [];
    const last = read.at(-1);

    return {
      Items: read.filter((item) => filters.every((filter) => filter.matches(item))).map((item) => marshall(item)),
      LastEvaluatedKey:
        last && (read.length < inPartition.length || read.length === input.Limit)
          ? marshall(Object.fromEntries(keyAttributes.map((name) => [name, last[name]])))
          : undefined,
    };
  }
}

// Reads conditions such as `#a = :a AND #b BETWEEN :from AND :to`.
function readConditions(expression: string, input: QueryCommandInput) {
  const value = (name: string) =>
    Object.values(unmarshall({ v: input.ExpressionAttributeValues![name] as AttributeValue }))[0];

  return [...expression.matchAll(/(#\w+) (?:= (:\w+)|BETWEEN (:\w+) AND (:\w+))/g)].map(
    ([, name, equals, from, to]) => {
      const attribute = input.ExpressionAttributeNames![name];
      const [low, high] = equals ? [value(equals), value(equals)] : [value(from), value(to)];
      return {
        attribute,
        matches: (item: Item) => attribute in item && item[attribute] >= low && item[attribute] <= high,
      };
    },
  );
}
