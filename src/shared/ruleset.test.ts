import {
  ACTIVE_RULESET_SK,
  ActiveRulesetScope,
  getRulesetAccountRegionPk,
  getRulesetAccountRegionSk,
  getRulesetAccountRegionTablePk,
  getRulesetAccountRegionTableSk,
  getRulesetHistoryPk,
  getRulesetHistorySk,
  getRulesetScopeKey,
  getRulesetSnapshotPk,
  resolveCoverage,
} from './ruleset';
import { getTimeBucket } from './time.util';

describe('ruleset helpers', () => {
  it('builds keys for all required access patterns', () => {
    const ts = 1713866823000; // 2024-04-23T11:47:03Z
    const bucket = getTimeBucket(ts);
    expect(bucket).toBe('2024-04');
    expect(getRulesetHistoryPk('123456789012', bucket)).toBe('ACCOUNT#123456789012#2024-04');
    expect(getRulesetHistorySk(ts, 'eu-west-1', 'Customers', 'scope-1')).toBe(
      '1713866823000#eu-west-1#Customers#scope-1',
    );
    expect(getRulesetAccountRegionPk('123456789012', 'eu-west-1', bucket)).toBe(
      'ACCOUNT_REGION#123456789012#eu-west-1#2024-04',
    );
    expect(getRulesetAccountRegionSk(ts, 'Customers', 'scope-1')).toBe('1713866823000#Customers#scope-1');
    expect(getRulesetAccountRegionTablePk('123456789012', 'eu-west-1', 'Customers', bucket)).toBe(
      'ACCOUNT_REGION_TABLE#123456789012#eu-west-1#Customers#2024-04',
    );
    expect(getRulesetAccountRegionTableSk(ts, 'scope-1')).toBe('1713866823000#scope-1');
    expect(getRulesetSnapshotPk('123456789012', 'eu-west-1', 'Customers')).toBe(
      'ACTIVE_RULESET#123456789012#eu-west-1#Customers',
    );
    expect(ACTIVE_RULESET_SK).toBe('ACTIVE');
  });

  it('creates deterministic and distinct scope keys', () => {
    expect(getRulesetScopeKey('USER#1', 'PROFILE#1', 'EQUALS', 'EQUALS')).toBe(
      getRulesetScopeKey('USER#1', 'PROFILE#1', 'EQUALS', 'EQUALS'),
    );
    expect(getRulesetScopeKey('USER#1', 'PROFILE#1', 'EQUALS', 'EQUALS')).not.toBe(
      getRulesetScopeKey('USER#1', 'PROFILE#2', 'EQUALS', 'EQUALS'),
    );
    expect(getRulesetScopeKey('USER#1', 'PROFILE#1', 'BEGINS_WITH', 'EQUALS')).not.toBe(
      getRulesetScopeKey('USER#1', 'PROFILE#1', 'EQUALS', 'EQUALS'),
    );
  });
});

describe('resolveCoverage', () => {
  const scope = (overrides: Partial<ActiveRulesetScope>): ActiveRulesetScope => ({
    targetPk: 'USER#1',
    pkOperator: 'EQUALS',
    updatedAt: '2026-04-23T00:00:00.000Z',
    ruleset: [],
    ...overrides,
  });

  it('does not cover a record of a table without a ruleset snapshot', () => {
    expect(resolveCoverage(undefined, { targetPk: 'USER#1' })).toEqual({ covered: false });
    expect(resolveCoverage({}, { targetPk: 'USER#1' })).toEqual({ covered: false });
  });

  it('does not cover a record that no scope matches', () => {
    expect(
      resolveCoverage(
        {
          otherPk: scope({ targetPk: 'USER#2', ruleset: [{ path: 'email' }] }),
          otherPrefix: scope({ targetPk: 'ORG#', pkOperator: 'BEGINS_WITH', ruleset: [{ path: 'email' }] }),
          otherSk: scope({ targetSk: 'PROFILE#2', skOperator: 'EQUALS', ruleset: [{ path: 'email' }] }),
        },
        { targetPk: 'USER#1', targetSk: 'PROFILE#1' },
      ),
    ).toEqual({ covered: false });
  });

  it('covers a record with the paths of the scope that matches it', () => {
    expect(
      resolveCoverage(
        {
          exact: scope({ targetSk: 'PROFILE#1', skOperator: 'EQUALS', ruleset: [{ path: 'email' }] }),
          prefix: scope({
            targetSk: 'ORDER#',
            skOperator: 'BEGINS_WITH',
            ruleset: [{ path: 'payments[].cardNumber' }],
          }),
        },
        { targetPk: 'USER#1', targetSk: 'ORDER#100' },
      ),
    ).toEqual({ covered: true, paths: ['payments[].cardNumber'] });
  });

  it('matches BEGINS_WITH on pk only', () => {
    expect(
      resolveCoverage(
        { pkPrefix: scope({ targetPk: 'USER#', pkOperator: 'BEGINS_WITH', ruleset: [{ path: 'ssn' }] }) },
        { targetPk: 'USER#42' },
      ),
    ).toEqual({ covered: true, paths: ['ssn'] });
  });

  it('matches BEGINS_WITH on both pk and sk', () => {
    expect(
      resolveCoverage(
        {
          both: scope({
            targetPk: 'USER#',
            targetSk: 'ORDER#',
            pkOperator: 'BEGINS_WITH',
            skOperator: 'BEGINS_WITH',
            ruleset: [{ path: 'payments[].cardNumber' }],
          }),
        },
        { targetPk: 'USER#99', targetSk: 'ORDER#5' },
      ),
    ).toEqual({ covered: true, paths: ['payments[].cardNumber'] });
  });

  it('covers a record whose only matching scope has no rules', () => {
    expect(resolveCoverage({ empty: scope({ ruleset: [] }) }, { targetPk: 'USER#1' })).toEqual({
      covered: true,
      paths: [],
    });
  });

  it('adds up the unique paths of all matching scopes', () => {
    expect(
      resolveCoverage(
        {
          allSks: scope({ ruleset: [{ path: 'email' }, { path: 'name' }] }),
          exact: scope({
            targetSk: 'PROFILE#1',
            skOperator: 'EQUALS',
            ruleset: [{ path: 'email' }, { path: 'phone' }],
          }),
        },
        { targetPk: 'USER#1', targetSk: 'PROFILE#1' },
      ),
    ).toEqual({ covered: true, paths: ['email', 'name', 'phone'] });
  });

  it('keeps the rules of a scope beside a matching scope without rules', () => {
    expect(
      resolveCoverage(
        {
          rules: scope({ ruleset: [{ path: 'email' }] }),
          empty: scope({ targetPk: '', pkOperator: 'BEGINS_WITH', ruleset: [] }),
        },
        { targetPk: 'USER#1' },
      ),
    ).toEqual({ covered: true, paths: ['email'] });
  });

  it.each([{ targetPk: 'c56a4180' }, { targetPk: 'c56a4180', targetSk: 'PROFILE#1' }])(
    'covers $targetPk / $targetSk with a whole-table scope',
    (keys) => {
      expect(
        resolveCoverage(
          { wholeTable: scope({ targetPk: '', pkOperator: 'BEGINS_WITH', ruleset: [{ path: 'email' }] }) },
          keys,
        ),
      ).toEqual({ covered: true, paths: ['email'] });
    },
  );
});
