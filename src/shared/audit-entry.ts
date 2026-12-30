import { getTimeBucket } from './time.util';

// The permanent note that a user read a record. It holds record keys and paths, but never the values of fields.
export type AuditEntry = {
  userId: string; // partition key
  createdAt: number; // sort key, Unix ms
  accountId: string;
  region: string;
  table: string;
  targetPk: string;
  targetSk?: string; // absent when the table has no sort key
  requestId: string;
  issueKey: string;
  recordFound: boolean;
  unredactedPaths: string[]; // the ruleset paths that were lifted for this read
  gsiAllPk: string;
  gsiAllSk: string;
  gsiAccountRegionTablePk: string;
  gsiAccountRegionTableSk: string;
};

const INDEX_KEYS = ['gsiAllPk', 'gsiAllSk', 'gsiAccountRegionTablePk', 'gsiAccountRegionTableSk'] as const;

type AuditIndexKeys = Pick<AuditEntry, (typeof INDEX_KEYS)[number]>;

export const AUDIT_INDEXES = {
  all: { indexName: 'gsiAll', pkName: 'gsiAllPk', skName: 'gsiAllSk' },
  accountRegionTable: {
    indexName: 'gsiAccountRegionTable',
    pkName: 'gsiAccountRegionTablePk',
    skName: 'gsiAccountRegionTableSk',
  },
} as const;

export type NewAuditEntry = Omit<AuditEntry, keyof AuditIndexKeys>;

export function getAuditAllPk(timeBucket: string): string {
  return `AUDITBUCKET#${timeBucket}`;
}

export function getAuditAccountRegionTablePk(accountId: string, region: string, table: string): string {
  return `AUDIT#${accountId}#${region}#${table}`;
}

export function getAuditIndexKeys(entry: NewAuditEntry): AuditIndexKeys {
  const { accountId, createdAt, region, requestId, table, userId } = entry;
  const indexSk = `${createdAt}#${userId}#${requestId}`;

  return {
    gsiAllPk: getAuditAllPk(getTimeBucket(createdAt)),
    gsiAllSk: indexSk,
    gsiAccountRegionTablePk: getAuditAccountRegionTablePk(accountId, region, table),
    gsiAccountRegionTableSk: indexSk,
  };
}

// The bounds of a BETWEEN condition on the sort key of either index. `to` is excluded: the sort keys continue after the
// time, so even those of the millisecond `to` are greater than its time alone.
export function getAuditIndexSkBounds(from: number, to: number): [string, string] {
  return [toSortableTime(from), toSortableTime(to)];
}

// Text sorts by time only among times of 13 digits: from 2001 to 2286.
function toSortableTime(time: number): string {
  return String(Math.min(Math.max(time, 0), 9_999_999_999_999)).padStart(13, '0');
}

// What administrators get. Entries from before the audit log hold only these five attributes, with the sort key `N/A`
// for a table without one.
export type ListedAuditEntry = Pick<NewAuditEntry, 'userId' | 'createdAt' | 'table' | 'targetPk' | 'targetSk'> &
  Partial<NewAuditEntry>;

export function toListedAuditEntry(entry: ListedAuditEntry & Partial<AuditIndexKeys>): ListedAuditEntry {
  const listed = { ...entry };
  for (const name of INDEX_KEYS) delete listed[name];
  return listed;
}
