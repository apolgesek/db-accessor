import { Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';

export function createRequestStatusEmailPolicyStatement(stack: Stack, sourceEmail: string) {
  return new iam.PolicyStatement({
    effect: iam.Effect.ALLOW,
    actions: ['ses:SendEmail'],
    // SES also checks the recipient when their address is an identity of this account, as it must be while the account is
    // in the SES sandbox. So this covers every identity, and the condition limits the sender.
    resources: [stack.formatArn({ service: 'ses', resource: 'identity', resourceName: '*' })],
    conditions: {
      StringEquals: {
        'ses:FromAddress': sourceEmail,
      },
    },
  });
}
