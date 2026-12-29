import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { APIGatewayProxyResult } from 'aws-lambda';
import { APIResponse } from './response';
import { ACTIVE_RULESET_SK, ActiveRulesetSnapshot, getRulesetSnapshotPk } from './ruleset';

// Undefined when the table never had a ruleset. A failed read throws, so that it is never taken for missing rules.
export async function loadActiveRulesets(
  ddbClient: DynamoDBClient,
  target: { accountId: string; region: string; table: string },
): Promise<ActiveRulesetSnapshot['activeRulesets'] | undefined> {
  const response = await DynamoDBDocumentClient.from(ddbClient).send(
    new GetCommand({
      TableName: process.env.RULESET_TABLE_NAME,
      Key: {
        pk: getRulesetSnapshotPk(target.accountId, target.region, target.table),
        sk: ACTIVE_RULESET_SK,
      },
      ConsistentRead: false,
    }),
  );

  return (response.Item as ActiveRulesetSnapshot | undefined)?.activeRulesets;
}

// The answer for a record that is not covered.
export function rulesetRequired(): APIGatewayProxyResult {
  return APIResponse.error(403, 'No ruleset covers this record', { code: 'RULESET_REQUIRED' });
}
