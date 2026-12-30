import { beforeAll, describe, expect, test } from '@jest/globals';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { DbAccessorStack } from '../lib/stack';

describe('access to tables', () => {
  let template: Template;
  let tableLogicalId: string;
  let grantsLogicalId: string;
  let auditLogicalId: string;

  beforeAll(() => {
    template = Template.fromStack(
      // Skips Lambda bundling so the template synthesizes without esbuild.
      new DbAccessorStack(new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } }), 'Test', {
        projectName: 'db-accessor',
        stage: 'dev',
        domain: 'example.com',
        hostedZoneName: 'example.com',
      }),
    );
    [tableLogicalId] = Object.keys(
      template.findResources('AWS::DynamoDB::Table', { Properties: { TableName: 'db-accessor-dev-rulesets' } }),
    );
    [grantsLogicalId] = Object.keys(
      template.findResources('AWS::DynamoDB::Table', { Properties: { TableName: 'db-accessor-dev-grants' } }),
    );
    [auditLogicalId] = Object.keys(
      template.findResources('AWS::DynamoDB::Table', { Properties: { TableName: 'db-accessor-dev-audit-logs' } }),
    );
  });

  function tableAccess(functionName: string, table = tableLogicalId): { tableName: unknown; actions: string[] } {
    const [{ Properties: fn }] = Object.values(
      template.findResources('AWS::Lambda::Function', {
        Properties: { FunctionName: `db-accessor-dev-${functionName}` },
      }),
    );
    const role = fn.Role['Fn::GetAtt'][0];
    const actions: string[] = Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((policy) => JSON.stringify(policy.Properties.Roles).includes(role))
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement)
      .filter((statement) => JSON.stringify(statement.Resource).includes(table))
      .flatMap((statement) => statement.Action);

    return { tableName: fn.Environment.Variables.RULESET_TABLE_NAME, actions };
  }

  test.each(['create-request', 'get-record'])('lets %s read rulesets, but not write them', (functionName) => {
    const { tableName, actions } = tableAccess(functionName);

    expect(tableName).toEqual({ Ref: tableLogicalId });
    expect(actions).toContain('dynamodb:GetItem');
    expect(
      actions.filter((action) => !/^dynamodb:(BatchGet|Get|Query|Scan|Describe|ConditionCheck)/.test(action)),
    ).toEqual([]);
  });

  test('lets admin-delete-ruleset change rulesets, but not delete their history', () => {
    const { tableName, actions } = tableAccess('admin-delete-ruleset');

    expect(tableName).toEqual({ Ref: tableLogicalId });
    expect(actions.sort()).toEqual(['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']);
  });

  test.each([
    ['cancel-request', ['dynamodb:UpdateItem']],
    ['admin-revoke-request', ['dynamodb:GetItem', 'dynamodb:UpdateItem']],
  ])('lets %s change grants, but not create or delete them', (functionName, allowed) => {
    expect(tableAccess(functionName, grantsLogicalId).actions.sort()).toEqual(allowed);
  });

  test('lets get-record add audit entries, but not read, update, or delete them', () => {
    expect(tableAccess('get-record', auditLogicalId).actions).toEqual(['dynamodb:PutItem']);
  });

  test('lets admin-get-audit-log query audit entries and their indexes, but not change them', () => {
    expect(tableAccess('admin-get-audit-log', auditLogicalId).actions).toEqual(['dynamodb:Query']);
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Effect: 'Allow',
            Action: 'dynamodb:Query',
            Resource: [
              { 'Fn::GetAtt': [auditLogicalId, 'Arn'] },
              { 'Fn::Join': ['', [{ 'Fn::GetAtt': [auditLogicalId, 'Arn'] }, '/index/*']] },
            ],
          },
        ]),
      },
    });
  });

  test.each(['gsiAll', 'gsiAccountRegionTable'])('indexes complete audit entries by %s', (indexName) => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'db-accessor-dev-audit-logs',
      GlobalSecondaryIndexes: Match.arrayWith([
        Match.objectLike({
          IndexName: indexName,
          KeySchema: [
            { AttributeName: `${indexName}Pk`, KeyType: 'HASH' },
            { AttributeName: `${indexName}Sk`, KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        }),
      ]),
    });
  });
});
