import { createHash } from 'crypto';
import { getTimeBucket } from './time.util';

export type RulesetRule = {
  path: string;
};

export type RulesetOperator = 'BEGINS_WITH' | 'EQUALS';

export type ActiveRulesetScope = {
  targetPk: string;
  targetSk?: string;
  pkOperator?: RulesetOperator;
  skOperator?: RulesetOperator;
  ruleset: RulesetRule[];
  updatedAt: string;
  version?: number;
};

export type ActiveRulesetSnapshot = {
  pk: string;
  sk: string;
  entityType: 'ACTIVE_RULESET';
  accountId: string;
  region: string;
  table: string;
  updatedAt: string;
  activeRulesets: Record<string, ActiveRulesetScope>;
};

export const ACTIVE_RULESET_SK = 'ACTIVE';

export function getRulesetHistoryPk(accountId: string, timeBucket: string): string {
  return `ACCOUNT#${accountId}#${timeBucket}`;
}

export function getRulesetHistorySk(
  createdAtTimestamp: number,
  region: string,
  table: string,
  scopeKey: string,
): string {
  return `${createdAtTimestamp}#${region}#${table}#${scopeKey}`;
}

export function getRulesetAccountRegionPk(accountId: string, region: string, timeBucket: string): string {
  return `ACCOUNT_REGION#${accountId}#${region}#${timeBucket}`;
}

export function getRulesetAccountRegionSk(createdAtTimestamp: number, table: string, scopeKey: string): string {
  return `${createdAtTimestamp}#${table}#${scopeKey}`;
}

export function getRulesetAccountRegionTablePk(
  accountId: string,
  region: string,
  table: string,
  timeBucket: string,
): string {
  return `ACCOUNT_REGION_TABLE#${accountId}#${region}#${table}#${timeBucket}`;
}

export function getRulesetAccountRegionTableSk(createdAtTimestamp: number, scopeKey: string): string {
  return `${createdAtTimestamp}#${scopeKey}`;
}

// All keys of the history entry for one change of a scope.
export function getRulesetHistoryKeys(
  { accountId, region, table, scopeKey }: { accountId: string; region: string; table: string; scopeKey: string },
  changedAt: number,
) {
  const timeBucket = getTimeBucket(changedAt);

  return {
    pk: getRulesetHistoryPk(accountId, timeBucket),
    sk: getRulesetHistorySk(changedAt, region, table, scopeKey),
    gsiAccountRegionPk: getRulesetAccountRegionPk(accountId, region, timeBucket),
    gsiAccountRegionSk: getRulesetAccountRegionSk(changedAt, table, scopeKey),
    gsiAccountRegionTablePk: getRulesetAccountRegionTablePk(accountId, region, table, timeBucket),
    gsiAccountRegionTableSk: getRulesetAccountRegionTableSk(changedAt, scopeKey),
  };
}

export function getRulesetSnapshotPk(accountId: string, region: string, table: string): string {
  return `ACTIVE_RULESET#${accountId}#${region}#${table}`;
}

export function getRulesetScopeKey(
  targetPk: string,
  targetSk?: string,
  pkOperator?: RulesetOperator,
  skOperator?: RulesetOperator,
): string {
  return createHash('sha256')
    .update(`${targetPk}#${targetSk || ''}#${pkOperator || ''}#${skOperator || ''}`)
    .digest()
    .subarray(0, 12)
    .toString('base64url');
}

export function getRulesetPaths(ruleset: RulesetRule[] | undefined): string[] {
  return ruleset?.map((rule) => rule.path) ?? [];
}

export type RecordKeys = { targetPk: string; targetSk?: string };

function matchesScope(scope: ActiveRulesetScope, keys: RecordKeys): boolean {
  if (scope.pkOperator === 'BEGINS_WITH') {
    if (!keys.targetPk.startsWith(scope.targetPk)) {
      return false;
    }
  } else if (scope.targetPk !== keys.targetPk) {
    return false;
  }

  if (!scope.targetSk) {
    return true;
  }

  if (!keys.targetSk) {
    return false;
  }

  if (scope.skOperator === 'BEGINS_WITH') {
    return keys.targetSk.startsWith(scope.targetSk);
  }

  return keys.targetSk === scope.targetSk;
}

export type Coverage = { covered: false } | { covered: true; paths: string[] }; // unique paths of all matching scopes, may be empty

// A record is covered when at least one active scope matches its keys, whether or not that scope has rules. Records
// that are not covered must not be returned.
export function resolveCoverage(
  activeRulesets: Record<string, ActiveRulesetScope> | undefined,
  keys: RecordKeys,
): Coverage {
  const scopes = Object.values(activeRulesets ?? {}).filter((scope) => matchesScope(scope, keys));

  if (scopes.length === 0) {
    return { covered: false };
  }

  return { covered: true, paths: [...new Set(scopes.flatMap((scope) => getRulesetPaths(scope.ruleset)))] };
}
