import { createHash } from 'crypto';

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

function matchesScope(
  scope: ActiveRulesetScope,
  request: {
    targetPk: string;
    targetSk?: string;
  },
): boolean {
  if (scope.pkOperator === 'BEGINS_WITH') {
    if (!request.targetPk.startsWith(scope.targetPk)) {
      return false;
    }
  } else if (scope.targetPk !== request.targetPk) {
    return false;
  }

  if (!scope.targetSk) {
    return true;
  }

  if (!request.targetSk) {
    return false;
  }

  if (scope.skOperator === 'BEGINS_WITH') {
    return request.targetSk.startsWith(scope.targetSk);
  }

  return request.targetSk === scope.targetSk;
}

export type Coverage = { covered: false } | { covered: true; paths: string[] }; // unique paths of all matching scopes, may be empty

// A record is covered when at least one active scope matches its keys, whether or not that scope has rules. Records
// that are not covered must not be returned.
export function resolveCoverage(
  activeRulesets: Record<string, ActiveRulesetScope> | undefined,
  keys: {
    targetPk: string;
    targetSk?: string;
  },
): Coverage {
  const scopes = Object.values(activeRulesets ?? {}).filter((scope) => matchesScope(scope, keys));

  if (scopes.length === 0) {
    return { covered: false };
  }

  return { covered: true, paths: [...new Set(scopes.flatMap((scope) => getRulesetPaths(scope.ruleset)))] };
}
