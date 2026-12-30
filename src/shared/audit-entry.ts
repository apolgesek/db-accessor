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

type AuditIndexKeys = Pick<AuditEntry, 'gsiAllPk' | 'gsiAllSk' | 'gsiAccountRegionTablePk' | 'gsiAccountRegionTableSk'>;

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
