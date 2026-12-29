import { beforeAll, describe, expect, test } from '@jest/globals';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { DbAccessorStack } from '../lib/stack';

describe('access to the rulesets table', () => {
  let template: Template;
  let tableLogicalId: string;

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
  });

  test.each(['create-request', 'get-record'])('lets %s read rulesets, but not write them', (functionName) => {
    const [{ Properties: fn }] = Object.values(
      template.findResources('AWS::Lambda::Function', {
        Properties: { FunctionName: `db-accessor-dev-${functionName}` },
      }),
    );
    const role = fn.Role['Fn::GetAtt'][0];
    const actions: string[] = Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((policy) => JSON.stringify(policy.Properties.Roles).includes(role))
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement)
      .filter((statement) => JSON.stringify(statement.Resource).includes(tableLogicalId))
      .flatMap((statement) => statement.Action);

    expect(fn.Environment.Variables.RULESET_TABLE_NAME).toEqual({ Ref: tableLogicalId });
    expect(actions).toContain('dynamodb:GetItem');
    expect(
      actions.filter((action) => !/^dynamodb:(BatchGet|Get|Query|Scan|Describe|ConditionCheck)/.test(action)),
    ).toEqual([]);
  });
});
