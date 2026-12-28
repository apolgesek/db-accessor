import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { OPERATIONAL_FAILURE_METRIC } from '../../src/shared/operational-metrics';

export interface OperationalAlarmsOptions {
  projectName: string;
  notificationDlq: sqs.IQueue;
  piiScanDlq: sqs.IQueue;
  piiScanWorkerFn: lambda.IFunction;
}

// Every alarm of the stack, and the topic they notify. Who receives them differs per environment, so subscriptions
// are made outside the stack; see `docs/operations.md`.
export function createOperationalAlarms(scope: Construct, options: OperationalAlarmsOptions): void {
  const { projectName } = options;
  const topic = new sns.Topic(scope, `${projectName}-operational-alarms-topic`, {
    topicName: `${projectName}-operational-alarms`,
  });
  new cdk.CfnOutput(scope, 'OperationalAlarmsTopicArn', { value: topic.topicArn });

  const notify = new cloudwatchActions.SnsAction(topic);
  const alarms = [
    createOperationalFailureAlarm(scope, projectName),
    createNotificationDlqAlarm(scope, projectName, options.notificationDlq),
    ...createPiiScanAlarms(scope, options),
  ];
  alarms.forEach((alarm) => alarm.addAlarmAction(notify));
}

// Alarms on any operational failure the Lambdas record in the project's metric namespace.
function createOperationalFailureAlarm(scope: Construct, projectName: string): cloudwatch.Alarm {
  return new cloudwatch.Alarm(scope, `${projectName}-operational-failures-alarm`, {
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

// Alarms while status notifications that ran out of retries wait in the DLQ.
function createNotificationDlqAlarm(scope: Construct, projectName: string, dlq: sqs.IQueue): cloudwatch.Alarm {
  return new cloudwatch.Alarm(scope, `${projectName}-request-status-notification-dlq-alarm`, {
    alarmName: `${projectName}-request-status-notification-dlq-visible`,
    metric: dlq.metricApproximateNumberOfMessagesVisible(),
    threshold: 1,
    evaluationPeriods: 1,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    // SQS stops publishing metrics for an inactive queue, which says nothing about whether it was emptied.
    treatMissingData: cloudwatch.TreatMissingData.IGNORE,
  });
}

function createPiiScanAlarms(scope: Construct, options: OperationalAlarmsOptions): cloudwatch.Alarm[] {
  const { projectName, piiScanDlq, piiScanWorkerFn } = options;
  return [
    new cloudwatch.Alarm(scope, `${projectName}-pii-scan-dlq-alarm`, {
      alarmName: `${projectName}-pii-scan-dlq-visible`,
      metric: piiScanDlq.metricApproximateNumberOfMessagesVisible(),
      threshold: 1,
      evaluationPeriods: 1,
    }),
    new cloudwatch.Alarm(scope, `${projectName}-pii-scan-worker-errors-alarm`, {
      alarmName: `${projectName}-pii-scan-worker-errors`,
      metric: piiScanWorkerFn.metricErrors(),
      threshold: 1,
      evaluationPeriods: 1,
    }),
  ];
}
