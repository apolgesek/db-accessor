import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { OPERATIONAL_FAILURE_METRIC } from '../../src/shared/operational-metrics';

// Alarms on any operational failure the Lambdas record in the project's metric namespace.
export function createOperationalFailureAlarm(scope: Construct, projectName: string): cloudwatch.Alarm {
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
export function createNotificationDlqAlarm(scope: Construct, projectName: string, dlq: sqs.IQueue): cloudwatch.Alarm {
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
