import { parse } from '@aws-sdk/util-arn-parser';
import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventTargets from 'aws-cdk-lib/aws-events-targets';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { REST_ROUTES } from '../../src/shared/rest-routes';
import { DynamoDbTables } from './dynamodb-tables';
import { CreateLambdaOptions, createLambda } from './lambda-factory';
import { MessagingResources } from './messaging';
import { createRequestStatusEmailPolicyStatement } from './request-status-email-policy';
import { createRequesterEmailPolicyStatement } from './requester-email-policy';
import { REST_LAMBDA_KEYS } from './rest-api';

export interface LambdaFactoryDefaults {
  projectName: string;
  removalPolicy: cdk.RemovalPolicy;
  lambdaLogRetention: logs.RetentionDays;
}

export interface ApplicationLambdaFunctions {
  piiDetectorFn: lambda.IFunction;
  piiScanDispatcherFn: lambda.IFunction;
  piiScanWorkerFn: lambda.IFunction;
  getRecordFn: lambda.IFunction;
  issueTrackingAuditWorkerFn: lambda.IFunction;
  websocketConnectFn: lambda.IFunction;
  websocketAuthorizerFn: lambda.IFunction;
  websocketDisconnectFn: lambda.IFunction;
  requestStatusEmailWorkerFn: lambda.IFunction;
  getAccountsFn: lambda.IFunction;
  getTablesFn: lambda.IFunction;
  createRequestFn: lambda.IFunction;
  createUnredactRequestFn: lambda.IFunction;
  getRequestFn: lambda.IFunction;
  getNotificationsFn: lambda.IFunction;
  markNotificationsReadFn: lambda.IFunction;
  getConfiguredTablesFn: lambda.IFunction;
  cancelRequestFn: lambda.IFunction;
  adminGetRequestFn: lambda.IFunction;
  adminApproveRequestFn: lambda.IFunction;
  adminRejectRequestFn: lambda.IFunction;
  adminRevokeRequestFn: lambda.IFunction;
  adminGetAuditLogFn: lambda.IFunction;
  adminCreateRulesetFn: lambda.IFunction;
  adminGetRulesetFn: lambda.IFunction;
  adminDeleteRulesetFn: lambda.IFunction;
  adminCreateConfiguredTableFn: lambda.IFunction;
  adminDeleteConfiguredTableFn: lambda.IFunction;
  adminUpdatePiiDetectionFn: lambda.IFunction;
  adminGetPiiSuggestionsFn: lambda.IFunction;
  createSessionFn: lambda.IFunction;
  getSessionFn: lambda.IFunction;
  deleteSessionFn: lambda.IFunction;
  recordSessionActivityFn: lambda.IFunction;
}

export interface DbAccessorLambdaFunctions extends ApplicationLambdaFunctions {
  requestStatusNotificationWorkerFn: lambda.IFunction;
}

export interface CreateApplicationLambdaFunctionsOptions extends LambdaFactoryDefaults {
  stage: string;
  baseProjectName: string;
  requestStatusEmailSource: string;
  sharedEnvironment: Record<string, string>;
  tables: DynamoDbTables;
  messaging: MessagingResources;
  issueTrackingSecret: secretsmanager.ISecret;
  userPool: cognito.IUserPool;
}

export interface CreateRequestStatusNotificationWorkerOptions extends LambdaFactoryDefaults {
  stage: string;
  tables: DynamoDbTables;
  messaging: MessagingResources;
  websocketApi: apigwv2.WebSocketApi;
  websocketEndpoint: string;
  cognitoClientId: string;
}

export interface CreateSessionLambdasOptions extends LambdaFactoryDefaults {
  sharedEnvironment: Record<string, string>;
  sessionsTable: dynamodb.ITable;
}

// What the shared session code needs besides the shared environment.
const sessionEnvironment = (projectName: string, sessionsTable: dynamodb.ITable) => ({
  SESSIONS_TABLE_NAME: sessionsTable.tableName,
  METRICS_NAMESPACE: projectName,
});

const grantSessionActions = (fn: lambda.IFunction, sessionsTable: dynamodb.ITable, actions: string[]) =>
  fn.addToRolePolicy(
    new iam.PolicyStatement({ effect: iam.Effect.ALLOW, actions, resources: [sessionsTable.tableArn] }),
  );

// Lets a Lambda check sessions with the shared code, which only reads them. The web client ID it also needs comes
// with the Lambda's own environment.
function allowSessionCheck(fn: lambda.Function, projectName: string, sessionsTable: dynamodb.ITable) {
  for (const [name, value] of Object.entries(sessionEnvironment(projectName, sessionsTable))) {
    fn.addEnvironment(name, value);
  }
  grantSessionActions(fn, sessionsTable, ['dynamodb:GetItem']);
}

export function createSessionLambdas(scope: Construct, options: CreateSessionLambdasOptions) {
  const environment = {
    ...options.sharedEnvironment,
    ...sessionEnvironment(options.projectName, options.sessionsTable),
  };

  const createSessionFn = createConfiguredLambda(scope, options, { fnName: 'create-session', environment });
  grantSessionActions(createSessionFn, options.sessionsTable, ['dynamodb:PutItem', 'dynamodb:GetItem']);

  const getSessionFn = createConfiguredLambda(scope, options, { fnName: 'get-session', environment });
  grantSessionActions(getSessionFn, options.sessionsTable, ['dynamodb:GetItem']);

  const deleteSessionFn = createConfiguredLambda(scope, options, { fnName: 'delete-session', environment });
  grantSessionActions(deleteSessionFn, options.sessionsTable, ['dynamodb:UpdateItem']);

  const recordSessionActivityFn = createConfiguredLambda(scope, options, {
    fnName: 'record-session-activity',
    environment,
  });
  grantSessionActions(recordSessionActivityFn, options.sessionsTable, ['dynamodb:UpdateItem', 'dynamodb:GetItem']);

  return { createSessionFn, getSessionFn, deleteSessionFn, recordSessionActivityFn };
}

export function createPiiDetectorLambda(scope: Construct, options: LambdaFactoryDefaults): lambda.IFunction {
  return createConfiguredLambda(scope, options, {
    fnName: 'pii-detector',
    timeout: cdk.Duration.seconds(10),
  });
}

function createConfiguredLambda(
  scope: Construct,
  defaults: LambdaFactoryDefaults,
  options: Omit<CreateLambdaOptions, 'projectName' | 'logGroupRemovalPolicy' | 'logRetention'>,
) {
  return createLambda(scope, {
    ...options,
    projectName: defaults.projectName,
    logGroupRemovalPolicy: defaults.removalPolicy,
    logRetention: defaults.lambdaLogRetention,
  });
}

export function createApplicationLambdaFunctions(
  scope: Construct,
  options: CreateApplicationLambdaFunctionsOptions,
): ApplicationLambdaFunctions {
  const stack = cdk.Stack.of(scope);
  const { projectName, sharedEnvironment, tables, messaging } = options;

  const piiDetectorFn = createPiiDetectorLambda(scope, options);

  const getRecordFn = createConfiguredLambda(scope, options, {
    fnName: 'get-record',
    environment: {
      AUDIT_LOGS_TABLE_NAME: tables.auditTable.tableName,
      ISSUE_TRACKING_AUDIT_QUEUE_URL: messaging.issueTrackingAuditQueue.queueUrl,
      RULESET_TABLE_NAME: tables.rulesetTable.tableName,
      STAGE: options.stage,
      ...sharedEnvironment,
    },
  });
  // Audit entries are permanent: no Lambda may update or delete them, and the condition of the audit writer keeps a put
  // from replacing one.
  tables.auditTable.grant(getRecordFn, 'dynamodb:PutItem');
  tables.grantTable.grantReadData(getRecordFn);
  messaging.issueTrackingAuditQueue.grantSendMessages(getRecordFn);
  tables.rulesetTable.grantReadData(getRecordFn);

  const issueTrackingAuditWorkerFn = createConfiguredLambda(scope, options, {
    fnName: 'issue-tracking-audit-worker',
    environment: {
      ISSUE_TRACKING_AUDIT_QUEUE_URL: messaging.issueTrackingAuditQueue.queueUrl,
      ISSUE_TRACKING_SECRET_NAME: options.issueTrackingSecret.secretName,
    },
    timeout: cdk.Duration.seconds(30),
  });
  options.issueTrackingSecret.grantRead(issueTrackingAuditWorkerFn);
  messaging.issueTrackingAuditQueue.grantConsumeMessages(issueTrackingAuditWorkerFn);
  issueTrackingAuditWorkerFn.addEventSource(
    new lambdaEventSources.SqsEventSource(messaging.issueTrackingAuditQueue, {
      batchSize: 5,
      reportBatchItemFailures: true,
    }),
  );

  const websocketConnectFn = createConfiguredLambda(scope, options, {
    fnName: 'websocket-connect',
    environment: {
      WEBSOCKET_CONNECTIONS_TABLE_NAME: tables.websocketConnectionTable.tableName,
      ...sharedEnvironment,
    },
  });
  tables.websocketConnectionTable.grantWriteData(websocketConnectFn);
  allowSessionCheck(websocketConnectFn, projectName, tables.sessionsTable);

  const websocketAuthorizerFn = createConfiguredLambda(scope, options, {
    fnName: 'websocket-authorizer',
    environment: sharedEnvironment,
  });
  allowSessionCheck(websocketAuthorizerFn, projectName, tables.sessionsTable);

  const websocketDisconnectFn = createConfiguredLambda(scope, options, {
    fnName: 'websocket-disconnect',
    environment: {
      WEBSOCKET_CONNECTIONS_TABLE_NAME: tables.websocketConnectionTable.tableName,
    },
  });
  tables.websocketConnectionTable.grantWriteData(websocketDisconnectFn);

  const requestStatusEmailWorkerFn = createConfiguredLambda(scope, options, {
    fnName: 'request-status-email-worker',
    environment: {
      ...sharedEnvironment,
      REQUEST_STATUS_EMAIL_SOURCE: options.requestStatusEmailSource,
    },
    timeout: cdk.Duration.seconds(30),
  });
  messaging.requestStatusEmailQueue.grantConsumeMessages(requestStatusEmailWorkerFn);
  requestStatusEmailWorkerFn.addToRolePolicy(
    createRequestStatusEmailPolicyStatement(stack, options.requestStatusEmailSource),
  );
  requestStatusEmailWorkerFn.addToRolePolicy(createRequesterEmailPolicyStatement(stack, options.userPool.userPoolId));
  requestStatusEmailWorkerFn.addEventSource(
    new lambdaEventSources.SqsEventSource(messaging.requestStatusEmailQueue, {
      batchSize: 5,
      reportBatchItemFailures: true,
    }),
  );

  const managementAccountId = '058264309711';
  const assumeRoleArns = [`arn:aws:iam::${managementAccountId}:role/DbAccessorAppRole`];

  const piiScanDispatcherFn = createConfiguredLambda(scope, options, {
    fnName: 'pii-scan-dispatcher',
    timeout: cdk.Duration.minutes(5),
    environment: {
      CONFIGURED_TABLES_TABLE_NAME: tables.configuredTablesTable.tableName,
      PII_SUGGESTIONS_TABLE_NAME: tables.piiSuggestionsTable.tableName,
      PII_SCAN_QUEUE_URL: messaging.piiScanQueue.queueUrl,
    },
  });
  tables.configuredTablesTable.grantReadData(piiScanDispatcherFn);
  tables.piiSuggestionsTable.grantWriteData(piiScanDispatcherFn);
  messaging.piiScanQueue.grantSendMessages(piiScanDispatcherFn);
  new events.Rule(scope, `${projectName}-daily-pii-scan`, {
    ruleName: `${projectName}-daily-pii-scan`,
    schedule: events.Schedule.cron({ minute: '0', hour: '2' }),
    targets: [new eventTargets.LambdaFunction(piiScanDispatcherFn)],
  });

  const piiScanWorkerFn = createConfiguredLambda(scope, options, {
    fnName: 'pii-scan-worker',
    timeout: cdk.Duration.minutes(15),
    memorySize: 1024,
    reservedConcurrentExecutions: 5,
    environment: {
      CONFIGURED_TABLES_TABLE_NAME: tables.configuredTablesTable.tableName,
      PII_SUGGESTIONS_TABLE_NAME: tables.piiSuggestionsTable.tableName,
      PII_DETECTOR_FUNCTION_NAME: piiDetectorFn.functionName,
    },
  });
  piiScanWorkerFn.addToRolePolicy(
    new iam.PolicyStatement({ effect: iam.Effect.ALLOW, actions: ['sts:AssumeRole'], resources: assumeRoleArns }),
  );
  piiDetectorFn.grantInvoke(piiScanWorkerFn);
  tables.configuredTablesTable.grantReadData(piiScanWorkerFn);
  tables.piiSuggestionsTable.grantReadWriteData(piiScanWorkerFn);
  messaging.piiScanQueue.grantConsumeMessages(piiScanWorkerFn);
  piiScanWorkerFn.addEventSource(
    new lambdaEventSources.SqsEventSource(messaging.piiScanQueue, {
      batchSize: 1,
      reportBatchItemFailures: true,
      maxConcurrency: 5,
    }),
  );

  getRecordFn.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['sts:AssumeRole'],
      resources: assumeRoleArns,
    }),
  );

  const getAccountsFn = createConfiguredLambda(scope, options, {
    fnName: 'get-accounts',
    environment: {
      AWS_MANAGEMENT_ACCOUNT: managementAccountId,
      AWS_ACCOUNTS: assumeRoleArns.map((arn) => parse(arn).accountId).join(','),
      ...sharedEnvironment,
    },
  });
  getAccountsFn.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['sts:AssumeRole'],
      resources: assumeRoleArns,
    }),
  );
  getAccountsFn.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['ssm:GetParameters*'],
      resources: [`arn:aws:ssm:${stack.region}::parameter/aws/service/global-infrastructure/regions*`],
    }),
  );

  const getTablesFn = createConfiguredLambda(scope, options, {
    fnName: 'get-tables',
    environment: sharedEnvironment,
  });
  getTablesFn.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['sts:AssumeRole'],
      resources: assumeRoleArns,
    }),
  );

  const createRequestFn = createConfiguredLambda(scope, options, {
    fnName: 'create-request',
    environment: {
      CONFIGURED_TABLES_TABLE_NAME: tables.configuredTablesTable.tableName,
      RULESET_TABLE_NAME: tables.rulesetTable.tableName,
      ...sharedEnvironment,
    },
  });
  createRequestFn.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['sts:AssumeRole'],
      resources: assumeRoleArns,
    }),
  );
  tables.grantTable.grantWriteData(createRequestFn);
  tables.configuredTablesTable.grantReadData(createRequestFn);
  tables.rulesetTable.grantReadData(createRequestFn);

  const createUnredactRequestFn = createConfiguredLambda(scope, options, {
    fnName: 'create-unredact-request',
    environment: sharedEnvironment,
  });
  tables.grantTable.grantReadWriteData(createUnredactRequestFn);

  const getRequestFn = createConfiguredLambda(scope, options, {
    fnName: 'get-request',
    environment: sharedEnvironment,
  });
  tables.grantTable.grantReadData(getRequestFn);

  const getNotificationsFn = createConfiguredLambda(scope, options, {
    fnName: 'get-notifications',
    environment: {
      NOTIFICATIONS_TABLE_NAME: tables.notificationTable.tableName,
      ...sharedEnvironment,
    },
  });
  tables.notificationTable.grantReadData(getNotificationsFn);

  const markNotificationsReadFn = createConfiguredLambda(scope, options, {
    fnName: 'mark-notifications-read',
    environment: {
      NOTIFICATIONS_TABLE_NAME: tables.notificationTable.tableName,
      ...sharedEnvironment,
    },
  });
  tables.notificationTable.grantReadWriteData(markNotificationsReadFn);

  const getConfiguredTablesFn = createConfiguredLambda(scope, options, {
    fnName: 'get-configured-tables',
    environment: {
      CONFIGURED_TABLES_TABLE_NAME: tables.configuredTablesTable.tableName,
      ...sharedEnvironment,
    },
  });
  tables.configuredTablesTable.grantReadData(getConfiguredTablesFn);

  const cancelRequestFn = createConfiguredLambda(scope, options, {
    fnName: 'cancel-request',
    environment: sharedEnvironment,
  });
  tables.grantTable.grant(cancelRequestFn, 'dynamodb:UpdateItem');

  const adminGetRequestFn = createConfiguredLambda(scope, options, {
    fnName: 'admin-get-request',
    environment: sharedEnvironment,
  });
  tables.grantTable.grantReadData(adminGetRequestFn);

  const adminApproveRequestFn = createConfiguredLambda(scope, options, {
    fnName: 'admin-approve-request',
    environment: {
      ...sharedEnvironment,
      REQUEST_STATUS_TOPIC_ARN: messaging.requestStatusTopic.topicArn,
      STAGE: options.stage,
    },
  });
  tables.grantTable.grantReadWriteData(adminApproveRequestFn);
  messaging.requestStatusTopic.grantPublish(adminApproveRequestFn);

  const adminRejectRequestFn = createConfiguredLambda(scope, options, {
    fnName: 'admin-reject-request',
    environment: {
      ...sharedEnvironment,
      REQUEST_STATUS_TOPIC_ARN: messaging.requestStatusTopic.topicArn,
      STAGE: options.stage,
    },
  });
  tables.grantTable.grantReadWriteData(adminRejectRequestFn);
  messaging.requestStatusTopic.grantPublish(adminRejectRequestFn);

  const adminRevokeRequestFn = createConfiguredLambda(scope, options, {
    fnName: 'admin-revoke-request',
    environment: {
      ...sharedEnvironment,
      REQUEST_STATUS_TOPIC_ARN: messaging.requestStatusTopic.topicArn,
      STAGE: options.stage,
    },
  });
  tables.grantTable.grant(adminRevokeRequestFn, 'dynamodb:GetItem', 'dynamodb:UpdateItem');
  messaging.requestStatusTopic.grantPublish(adminRevokeRequestFn);

  const adminGetAuditLogFn = createConfiguredLambda(scope, options, {
    fnName: 'admin-get-audit-log',
    // One call can read up to 10 MB of entries, within the 29 seconds that API Gateway waits.
    timeout: cdk.Duration.seconds(25),
    memorySize: 512,
    environment: {
      AUDIT_LOGS_TABLE_NAME: tables.auditTable.tableName,
      ...sharedEnvironment,
    },
  });
  tables.auditTable.grant(adminGetAuditLogFn, 'dynamodb:Query');

  const adminCreateRulesetFn = createConfiguredLambda(scope, options, {
    fnName: 'admin-create-ruleset',
    environment: {
      RULESET_TABLE_NAME: tables.rulesetTable.tableName,
      ...sharedEnvironment,
    },
  });
  adminCreateRulesetFn.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['sts:AssumeRole'],
      resources: assumeRoleArns,
    }),
  );
  tables.rulesetTable.grantWriteData(adminCreateRulesetFn);

  const adminGetRulesetFn = createConfiguredLambda(scope, options, {
    fnName: 'admin-get-ruleset',
    environment: {
      RULESET_TABLE_NAME: tables.rulesetTable.tableName,
      ...sharedEnvironment,
    },
  });
  tables.rulesetTable.grantReadData(adminGetRulesetFn);

  const adminDeleteRulesetFn = createConfiguredLambda(scope, options, {
    fnName: 'admin-delete-ruleset',
    environment: {
      RULESET_TABLE_NAME: tables.rulesetTable.tableName,
      ...sharedEnvironment,
    },
  });
  // Removes a scope by updating the snapshot, and never deletes items, so that the history stays.
  tables.rulesetTable.grant(adminDeleteRulesetFn, 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem');

  const adminCreateConfiguredTableFn = createConfiguredLambda(scope, options, {
    fnName: 'admin-create-configured-table',
    environment: {
      CONFIGURED_TABLES_TABLE_NAME: tables.configuredTablesTable.tableName,
      ...sharedEnvironment,
    },
  });
  adminCreateConfiguredTableFn.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['sts:AssumeRole'],
      resources: assumeRoleArns,
    }),
  );
  tables.configuredTablesTable.grantWriteData(adminCreateConfiguredTableFn);

  const adminDeleteConfiguredTableFn = createConfiguredLambda(scope, options, {
    fnName: 'admin-delete-configured-table',
    environment: {
      CONFIGURED_TABLES_TABLE_NAME: tables.configuredTablesTable.tableName,
      PII_SUGGESTIONS_TABLE_NAME: tables.piiSuggestionsTable.tableName,
      ...sharedEnvironment,
    },
  });
  tables.configuredTablesTable.grantWriteData(adminDeleteConfiguredTableFn);
  tables.piiSuggestionsTable.grantWriteData(adminDeleteConfiguredTableFn);

  const adminUpdatePiiDetectionFn = createConfiguredLambda(scope, options, {
    fnName: 'admin-update-pii-detection',
    environment: {
      CONFIGURED_TABLES_TABLE_NAME: tables.configuredTablesTable.tableName,
      PII_SUGGESTIONS_TABLE_NAME: tables.piiSuggestionsTable.tableName,
      PII_SCAN_QUEUE_URL: messaging.piiScanQueue.queueUrl,
      ...sharedEnvironment,
    },
  });
  tables.configuredTablesTable.grantReadWriteData(adminUpdatePiiDetectionFn);
  tables.piiSuggestionsTable.grantWriteData(adminUpdatePiiDetectionFn);
  messaging.piiScanQueue.grantSendMessages(adminUpdatePiiDetectionFn);

  const adminGetPiiSuggestionsFn = createConfiguredLambda(scope, options, {
    fnName: 'admin-get-pii-suggestions',
    environment: {
      CONFIGURED_TABLES_TABLE_NAME: tables.configuredTablesTable.tableName,
      PII_SUGGESTIONS_TABLE_NAME: tables.piiSuggestionsTable.tableName,
      ...sharedEnvironment,
    },
  });
  tables.configuredTablesTable.grantReadData(adminGetPiiSuggestionsFn);
  tables.piiSuggestionsTable.grantReadData(adminGetPiiSuggestionsFn);

  const { createSessionFn, getSessionFn, deleteSessionFn, recordSessionActivityFn } = createSessionLambdas(scope, {
    ...options,
    sessionsTable: tables.sessionsTable,
  });

  const lambdas = {
    piiDetectorFn,
    piiScanDispatcherFn,
    piiScanWorkerFn,
    getRecordFn,
    issueTrackingAuditWorkerFn,
    websocketConnectFn,
    websocketAuthorizerFn,
    websocketDisconnectFn,
    requestStatusEmailWorkerFn,
    getAccountsFn,
    getTablesFn,
    createRequestFn,
    createUnredactRequestFn,
    getRequestFn,
    getNotificationsFn,
    markNotificationsReadFn,
    getConfiguredTablesFn,
    cancelRequestFn,
    adminGetRequestFn,
    adminApproveRequestFn,
    adminRejectRequestFn,
    adminRevokeRequestFn,
    adminGetAuditLogFn,
    adminCreateRulesetFn,
    adminGetRulesetFn,
    adminDeleteRulesetFn,
    adminCreateConfiguredTableFn,
    adminDeleteConfiguredTableFn,
    adminUpdatePiiDetectionFn,
    adminGetPiiSuggestionsFn,
    createSessionFn,
    getSessionFn,
    deleteSessionFn,
    recordSessionActivityFn,
  };

  // The session guard runs inside every business route's Lambda.
  for (const route of REST_ROUTES) {
    if (route.policy !== 'session') continue;

    allowSessionCheck(lambdas[REST_LAMBDA_KEYS[route.functionName]], projectName, tables.sessionsTable);
  }

  return lambdas;
}

export function createRequestStatusNotificationWorker(
  scope: Construct,
  options: CreateRequestStatusNotificationWorkerOptions,
): lambda.IFunction {
  const stack = cdk.Stack.of(scope);

  const requestStatusNotificationWorkerFn = createConfiguredLambda(scope, options, {
    fnName: 'request-status-notification-worker',
    environment: {
      NOTIFICATIONS_TABLE_NAME: options.tables.notificationTable.tableName,
      WEBSOCKET_CONNECTIONS_TABLE_NAME: options.tables.websocketConnectionTable.tableName,
      WEBSOCKET_ENDPOINT: options.websocketEndpoint,
      COGNITO_CLIENT_ID: options.cognitoClientId,
    },
    timeout: cdk.Duration.seconds(30),
  });
  options.messaging.requestStatusNotificationQueue.grantConsumeMessages(requestStatusNotificationWorkerFn);
  options.tables.notificationTable.grantWriteData(requestStatusNotificationWorkerFn);
  options.tables.websocketConnectionTable.grantReadWriteData(requestStatusNotificationWorkerFn);
  allowSessionCheck(requestStatusNotificationWorkerFn, options.projectName, options.tables.sessionsTable);
  requestStatusNotificationWorkerFn.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['execute-api:ManageConnections'],
      resources: [
        `arn:${stack.partition}:execute-api:${stack.region}:${stack.account}:${options.websocketApi.apiId}/${options.stage}/POST/@connections/*`,
      ],
    }),
  );
  requestStatusNotificationWorkerFn.addEventSource(
    new lambdaEventSources.SqsEventSource(options.messaging.requestStatusNotificationQueue, {
      batchSize: 5,
      reportBatchItemFailures: true,
    }),
  );

  return requestStatusNotificationWorkerFn;
}
