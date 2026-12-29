import { DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { isAdmin } from '../../shared/auth';
import { APIResponse } from '../../shared/response';
import {
  ACTIVE_RULESET_SK,
  ActiveRulesetSnapshot,
  getRulesetHistoryKeys,
  getRulesetSnapshotPk,
} from '../../shared/ruleset';
import { withSession } from '../../shared/session-guard';
import { toAppUsername } from '../../shared/username';
import { requestSchema } from './request-schema';

// Removes one active scope of a table. Which records this blocks, and which paths it stops redacting, depends on all
// scopes of the table. The caller therefore passes the snapshot's `updatedAt` as it was when they decided, and any
// change since then refuses the removal. A scope's own `version` would not do: it starts again when a removed scope is
// created anew.
class LambdaHandler {
  constructor(private readonly ddbClient: DynamoDBClient) {}

  async handle(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
    const claims = event.requestContext?.authorizer?.claims ?? {};

    if (!isAdmin(claims)) {
      return APIResponse.error(403, 'Forbidden');
    }

    const result = requestSchema.validate(event.queryStringParameters || {});

    if (result.error) {
      return APIResponse.error(400, 'Invalid request');
    }

    const { accountId, region, table, scopeKey, updatedAt: loadedAt } = result.value;
    const docClient = DynamoDBDocumentClient.from(this.ddbClient);
    const snapshotKey = { pk: getRulesetSnapshotPk(accountId, region, table), sk: ACTIVE_RULESET_SK };
    const response = await docClient.send(
      new GetCommand({ TableName: process.env.RULESET_TABLE_NAME, Key: snapshotKey, ConsistentRead: true }),
    );
    const snapshot = response.Item as ActiveRulesetSnapshot | undefined;
    const scope = snapshot?.activeRulesets?.[scopeKey];

    if (!scope) {
      return APIResponse.error(404, 'Ruleset not found');
    }

    if (snapshot.updatedAt !== loadedAt) {
      return modifiedMeanwhile();
    }

    const { targetPk, pkOperator, targetSk, skOperator, ruleset } = scope;
    const dateNow = Date.now();
    const removedAt = new Date(dateNow).toISOString();

    try {
      await docClient.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: process.env.RULESET_TABLE_NAME,
                Item: {
                  ...getRulesetHistoryKeys({ accountId, region, table, scopeKey }, dateNow),
                  entityType: 'RULESET_HISTORY',
                  action: 'REMOVED',
                  removedBy: toAppUsername(claims.username),
                  createdAt: removedAt,
                  createdAtTimestamp: dateNow,
                  accountId,
                  region,
                  table,
                  scopeKey,
                  targetPk,
                  ...(pkOperator ? { pkOperator } : {}),
                  ...(targetSk ? { targetSk, skOperator } : {}),
                  ruleset,
                },
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            {
              Update: {
                TableName: process.env.RULESET_TABLE_NAME,
                Key: snapshotKey,
                UpdateExpression: 'SET #updatedAt = :updatedAt REMOVE #activeRulesets.#scopeKey',
                ConditionExpression: '#updatedAt = :loadedAt AND attribute_exists(#activeRulesets.#scopeKey)',
                ExpressionAttributeNames: {
                  '#updatedAt': 'updatedAt',
                  '#activeRulesets': 'activeRulesets',
                  '#scopeKey': scopeKey,
                },
                ExpressionAttributeValues: { ':updatedAt': removedAt, ':loadedAt': loadedAt },
              },
            },
          ],
        }),
      );
    } catch (err) {
      if (
        err instanceof TransactionCanceledException &&
        (err.CancellationReasons ?? []).some((reason) => reason.Code === 'ConditionalCheckFailed')
      ) {
        return modifiedMeanwhile();
      }

      throw err;
    }

    return APIResponse.success(200, { deleted: true });
  }
}

function modifiedMeanwhile(): APIGatewayProxyResult {
  return APIResponse.error(409, 'Rulesets of this table were modified by another user');
}

const handlerInstance = new LambdaHandler(new DynamoDBClient({ region: process.env.AWS_REGION }));
export const lambdaHandler = withSession(handlerInstance.handle.bind(handlerInstance));
