import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { OPERATIONAL_FAILURE_METRIC } from '../../src/shared/operational-metrics';

export interface OperationalAlarmsOptions {
  projectName: string;
  notificationDlq: sqs.IQueue;
  issueTrackingAuditDlq: sqs.IQueue;
  piiScanDlq: sqs.IQueue;
  piiScanWorkerFn: lambda.IFunction;
}

// Every alarm of the stack. They have no actions on purpose: they only show their state in CloudWatch. What to do
// about each is in `docs/operations.md`.
export function createOperationalAlarms(scope: Construct, options: OperationalAlarmsOptions): void {
  createOperationalFailureAlarm(scope, options.projectName);
  createDlqAlarm(scope, `${options.projectName}-request-status-notification-dlq`, options.notificationDlq);
  createDlqAlarm(scope, `${options.projectName}-issue-tracking-audit-dlq`, options.issueTrackingAuditDlq);
  createPiiScanAlarms(scope, options);
}

// Alarms on any operational failure the Lambdas record in the project's metric namespace.
function createOperationalFailureAlarm(scope: Construct, projectName: string): void {
  new cloudwatch.Alarm(scope, `${projectName}-operational-failures-alarm`, {
    alarmName: `${projectName}-operational-failures`,
    metric: new cloudwatch.Metric({
      namespace: projectName,
      metricName: OPERATIONAL_FAILURE_METRIC,
      statistic: cloudwatch.Stats.SUM,
      period: cdk.Duration.minutes(5),
    }),
    threshold: 1,
    evaluationPeriods: 1,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });
}

// Alarms while messages that ran out of retries wait in the DLQ.
function createDlqAlarm(scope: Construct, dlqName: string, dlq: sqs.IQueue): void {
  new cloudwatch.Alarm(scope, `${dlqName}-alarm`, {
    alarmName: `${dlqName}-visible`,
    metric: dlq.metricApproximateNumberOfMessagesVisible(),
    threshold: 1,
    evaluationPeriods: 1,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    // SQS stops publishing metrics for an inactive queue, which says nothing about whether it was emptied.
    treatMissingData: cloudwatch.TreatMissingData.IGNORE,
  });
}

function createPiiScanAlarms(scope: Construct, options: OperationalAlarmsOptions): void {
  const { projectName, piiScanDlq, piiScanWorkerFn } = options;
  new cloudwatch.Alarm(scope, `${projectName}-pii-scan-dlq-alarm`, {
    alarmName: `${projectName}-pii-scan-dlq-visible`,
    metric: piiScanDlq.metricApproximateNumberOfMessagesVisible(),
    threshold: 1,
    evaluationPeriods: 1,
  });
  new cloudwatch.Alarm(scope, `${projectName}-pii-scan-worker-errors-alarm`, {
    alarmName: `${projectName}-pii-scan-worker-errors`,
    metric: piiScanWorkerFn.metricErrors(),
    threshold: 1,
    evaluationPeriods: 1,
  });
}
