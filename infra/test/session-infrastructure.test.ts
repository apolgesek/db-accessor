import { beforeAll, describe, expect, test } from '@jest/globals';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as logs from 'aws-cdk-lib/aws-logs';
import { createCognitoResources } from '../lib/cognito';
import { createDynamoDbTables } from '../lib/dynamodb-tables';
import { createSessionLambdas } from '../lib/lambda-functions';
import { REST_ROUTES } from '../../src/shared/rest-routes';
import { DbAccessorStack } from '../lib/stack';

// Skips Lambda bundling so the template synthesizes without esbuild.
const newApp = () => new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
const newStack = () => new cdk.Stack(newApp(), 'Test');

const lambdaProperties = (template: Template, functionName: string) =>
  Object.values(template.findResources('AWS::Lambda::Function')).find(
    (fn) => fn.Properties.FunctionName === functionName,
  )!.Properties;

// What the Lambda's role may do with the sessions table.
function sessionTableActions(template: Template, tableLogicalId: string, functionName: string): string[] {
  const tableArn = { 'Fn::GetAtt': [tableLogicalId, 'Arn'] };
  const role = lambdaProperties(template, functionName).Role['Fn::GetAtt'][0];

  return Object.values(template.findResources('AWS::IAM::Policy'))
    .filter((policy) => JSON.stringify(policy.Properties.Roles).includes(role))
    .flatMap((policy) => policy.Properties.PolicyDocument.Statement)
    .filter((statement) => [statement.Resource].flat().some((r) => JSON.stringify(r) === JSON.stringify(tableArn)))
    .flatMap((statement) => [statement.Action].flat())
    .sort();
}

describe('session infrastructure', () => {
  let template: Template;
  let tableLogicalId: string;

  beforeAll(() => {
    const stack = newStack();
    const tables = createDynamoDbTables(stack, {
      projectName: 'db-accessor-dev',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    createSessionLambdas(stack, {
      projectName: 'db-accessor-dev',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      lambdaLogRetention: logs.RetentionDays.ONE_WEEK,
      sharedEnvironment: { COGNITO_CLIENT_ID: 'web-client', USERNAME_PREFIX: '' },
      sessionsTable: tables.sessionsTable,
    });
    template = Template.fromStack(stack);
    tableLogicalId = stack.getLogicalId(tables.sessionsTable.node.defaultChild as cdk.CfnElement);
  });

  test('keeps sessions in an on-demand table keyed by session ID with TTL cleanup', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'db-accessor-dev-sessions',
      KeySchema: [{ AttributeName: 'sessionId', KeyType: 'HASH' }],
      BillingMode: 'PAY_PER_REQUEST',
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      GlobalSecondaryIndexes: Match.absent(),
    });
  });

  test('gives each session Lambda only the table actions it needs', () => {
    const actions = (functionName: string) => sessionTableActions(template, tableLogicalId, functionName);

    expect(actions('db-accessor-dev-create-session')).toEqual(['dynamodb:GetItem', 'dynamodb:PutItem']);
    expect(actions('db-accessor-dev-get-session')).toEqual(['dynamodb:GetItem']);
    expect(actions('db-accessor-dev-record-session-activity')).toEqual(['dynamodb:GetItem', 'dynamodb:UpdateItem']);
    expect(actions('db-accessor-dev-delete-session')).toEqual(['dynamodb:UpdateItem']);
  });

  test('configures the session Lambdas with the table and the metrics namespace', () => {
    for (const functionName of [
      'db-accessor-dev-create-session',
      'db-accessor-dev-get-session',
      'db-accessor-dev-delete-session',
      'db-accessor-dev-record-session-activity',
    ]) {
      template.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: functionName,
        Environment: {
          Variables: Match.objectLike({
            SESSIONS_TABLE_NAME: { Ref: tableLogicalId },
            METRICS_NAMESPACE: 'db-accessor-dev',
            COGNITO_CLIENT_ID: 'web-client',
          }),
        },
      });
    }
  });
});

describe('session enforcement infrastructure', () => {
  let template: Template;
  let tableLogicalId: string;

  beforeAll(() => {
    template = Template.fromStack(
      new DbAccessorStack(newApp(), 'Test', {
        projectName: 'db-accessor',
        stage: 'dev',
        domain: 'example.com',
        hostedZoneName: 'example.com',
      }),
    );
    [tableLogicalId] = Object.keys(
      template.findResources('AWS::DynamoDB::Table', { Properties: { TableName: 'db-accessor-dev-sessions' } }),
    );
  });

  test.each(REST_ROUTES.filter((route) => route.policy === 'session'))(
    'lets the Lambda of $method $path read sessions, and nothing more, and report store failures',
    ({ functionName }) => {
      const deployedName = `db-accessor-dev-${functionName}`;

      expect(sessionTableActions(template, tableLogicalId, deployedName)).toEqual(['dynamodb:GetItem']);
      expect(lambdaProperties(template, deployedName).Environment.Variables).toMatchObject({
        SESSIONS_TABLE_NAME: { Ref: tableLogicalId },
        METRICS_NAMESPACE: 'db-accessor-dev',
        COGNITO_CLIENT_ID: { Ref: expect.any(String) },
        USERNAME_PREFIX: expect.any(String),
      });
    },
  );

  test.each(['websocket-authorizer', 'websocket-connect', 'request-status-notification-worker'])(
    'lets %s read sessions, and nothing more, and report store failures',
    (functionName) => {
      const deployedName = `db-accessor-dev-${functionName}`;

      expect(sessionTableActions(template, tableLogicalId, deployedName)).toEqual(['dynamodb:GetItem']);
      expect(lambdaProperties(template, deployedName).Environment.Variables).toMatchObject({
        SESSIONS_TABLE_NAME: { Ref: tableLogicalId },
        METRICS_NAMESPACE: 'db-accessor-dev',
        COGNITO_CLIENT_ID: { Ref: expect.any(String) },
      });
    },
  );

  test('gives every Lambda that reads sessions time to report a table that does not answer', () => {
    const readers = Object.values(template.findResources('AWS::Lambda::Function')).filter(
      ({ Properties }) => Properties.Environment?.Variables?.SESSIONS_TABLE_NAME,
    );

    expect(readers.length).toBeGreaterThan(REST_ROUTES.length);
    for (const { Properties } of readers) expect(Properties.Timeout).toBeGreaterThanOrEqual(10);
  });

  test('notifies the alarms topic of every alarm', () => {
    const [topicLogicalId] = Object.keys(
      template.findResources('AWS::SNS::Topic', {
        Properties: { TopicName: 'db-accessor-dev-operational-alarms' },
      }),
    );

    const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm'));
    expect(alarms).toHaveLength(4);
    for (const { Properties } of alarms) expect(Properties.AlarmActions).toEqual([{ Ref: topicLogicalId }]);
  });

  test('alarms on any operational failure within five minutes', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: 'db-accessor-dev',
      MetricName: 'OperationalFailures',
      Statistic: 'Sum',
      Period: 300,
      Threshold: 1,
      EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
    });
  });

  test('alarms while the notification DLQ holds any message', () => {
    const [dlqLogicalId] = Object.keys(
      template.findResources('AWS::SQS::Queue', {
        Properties: { QueueName: 'db-accessor-dev-request-status-notification-dlq' },
      }),
    );

    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'db-accessor-dev-request-status-notification-dlq-visible',
      Namespace: 'AWS/SQS',
      MetricName: 'ApproximateNumberOfMessagesVisible',
      Dimensions: [{ Name: 'QueueName', Value: { 'Fn::GetAtt': [dlqLogicalId, 'QueueName'] } }],
      Statistic: 'Maximum',
      Threshold: 1,
      EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    });
  });
});

describe('Cognito web client', () => {
  test('declares 15-minute access and ID tokens, 12-hour refresh tokens, revocation on, and rotation off', () => {
    const stack = newStack();
    createCognitoResources(stack, {
      projectName: 'db-accessor-dev',
      stage: 'dev',
      domain: 'example.com',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      lambdaLogRetention: logs.RetentionDays.ONE_WEEK,
    });

    Template.fromStack(stack).hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'db-accessor-dev-web',
      AccessTokenValidity: 15,
      IdTokenValidity: 15,
      RefreshTokenValidity: 720,
      TokenValidityUnits: { AccessToken: 'minutes', IdToken: 'minutes', RefreshToken: 'minutes' },
      EnableTokenRevocation: true,
      RefreshTokenRotation: { Feature: 'DISABLED' },
    });
  });
});
