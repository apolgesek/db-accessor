import { test } from '@jest/globals';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { DbAccessorStack } from '../lib/stack';

test('lets the status email worker send to any recipient, but only from its own address', () => {
  const template = Template.fromStack(
    // Skips Lambda bundling so the template synthesizes without esbuild.
    new DbAccessorStack(new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } }), 'Test', {
      projectName: 'db-accessor',
      stage: 'dev',
      domain: 'example.com',
      hostedZoneName: 'example.com',
    }),
  );

  template.hasResourceProperties('AWS::IAM::Policy', {
    PolicyDocument: {
      Statement: Match.arrayWith([
        {
          Effect: 'Allow',
          Action: 'ses:SendEmail',
          Resource: {
            'Fn::Join': [
              '',
              [
                'arn:',
                { Ref: 'AWS::Partition' },
                ':ses:',
                { Ref: 'AWS::Region' },
                ':',
                { Ref: 'AWS::AccountId' },
                ':identity/*',
              ],
            ],
          },
          Condition: { StringEquals: { 'ses:FromAddress': 'noreply@example.com' } },
        },
      ]),
    },
  });
});
