import {
  DynamoDBClient,
  GetItemCommand,
  QueryCommand,
  QueryCommandInput,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { getStsSession } from '../../shared/get-sts-session';
import { APIResponse } from '../../shared/response';
import { withSession } from '../../shared/session-guard';
import {
  ACTIVE_RULESET_SK,
  getRulesetHistoryKeys,
  getRulesetScopeKey,
  getRulesetSnapshotPk,
} from '../../shared/ruleset';
import {
  describeTableKeys,
  invalidKey,
  reduceKey,
  reduceKeyPrefix,
  toKeyValue,
  toRecordKey,
} from '../../shared/table-keys';
import { requestSchema } from './request-schema';
import { isAdmin } from '../../shared/auth';

class LambdaHandler {
  constructor(private readonly ddbClient: DynamoDBClient) {}

  async handle(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
    const claims = event.requestContext?.authorizer?.claims ?? {};

    if (!isAdmin(claims)) {
      return APIResponse.error(403, 'Forbidden');
    }

    const body = JSON.parse(event.body || '{}');
    const result = requestSchema.validate(body);

    if (result.error) {
      return APIResponse.error(400, 'Invalid request');
    }

    const creds = await getStsSession(result.value.accountId, result.value.region);
    const targetDbClient = new DynamoDBClient({
      region: result.value.region,
      credentials: creds,
    });
    const { region, accountId, table, ruleset, pkOperator, skOperator, version } = result.value;
    const tableKeys = await describeTableKeys(targetDbClient, table);

    if (!tableKeys) {
      return APIResponse.error(400, 'Invalid table');
    }

    const { partitionKey, sortKey } = tableKeys;
    const reducedPk = (pkOperator === 'BEGINS_WITH' ? reduceKeyPrefix : reduceKey)(partitionKey, result.value.targetPk);

    if (!reducedPk.valid) {
      return invalidKey(reducedPk);
    }

    const reducedSk =
      sortKey && result.value.targetSk
        ? (skOperator === 'BEGINS_WITH' ? reduceKeyPrefix : reduceKey)(sortKey, result.value.targetSk)
        : undefined;

    if (reducedSk && !reducedSk.valid) {
      return invalidKey(reducedSk);
    }

    const targetPk = reducedPk.value;
    const targetSk = reducedSk ? reducedSk.value : result.value.targetSk;

    if (pkOperator !== 'BEGINS_WITH') {
      if (sortKey && skOperator === 'EQUALS') {
        const resp = await targetDbClient.send(
          new GetItemCommand({
            TableName: table,
            Key: toRecordKey(tableKeys, { targetPk, targetSk }),
            ConsistentRead: false,
          }),
        );

        if (!resp.Item) {
          return APIResponse.error(404);
        }
      } else {
        const params: QueryCommandInput = {
          TableName: table,
          KeyConditionExpression: '#pk = :pk',
          ExpressionAttributeNames: { '#pk': partitionKey.name },
          ExpressionAttributeValues: { ':pk': toKeyValue(partitionKey, targetPk) },
          ConsistentRead: false,
        };

        if (sortKey && targetSk) {
          params.KeyConditionExpression = '#pk = :pk AND begins_with(#sk, :sk)';
          params.ExpressionAttributeNames = { ...params.ExpressionAttributeNames, '#sk': sortKey.name };
          params.ExpressionAttributeValues = {
            ...params.ExpressionAttributeValues,
            ':sk': toKeyValue(sortKey, targetSk),
          };
        }

        const resp = await targetDbClient.send(new QueryCommand(params));

        if (!resp.Items || resp.Items.length === 0) {
          return APIResponse.error(404);
        }
      }
    }

    const docClient = DynamoDBDocumentClient.from(this.ddbClient);
    const dateNow = Date.now();
    const createdAt = new Date(dateNow).toISOString();
    const scopeKey = getRulesetScopeKey(targetPk, targetSk, pkOperator, skOperator);
    const isNewScope = version == null;
    const nextVersion = (version ?? 0) + 1;

    const historyItem: Record<string, unknown> = {
      ...getRulesetHistoryKeys({ accountId, region, table, scopeKey }, dateNow),
      entityType: 'RULESET_HISTORY',
      createdAt,
      createdAtTimestamp: dateNow,
      accountId,
      region,
      table,
      targetPk,
      ruleset,
      scopeKey,
    };

    if (pkOperator) {
      historyItem['pkOperator'] = pkOperator;
    }

    if (targetSk) {
      historyItem['targetSk'] = targetSk;
      historyItem['skOperator'] = skOperator;
    }

    // Initialize the snapshot item and activeRulesets map before the transactional write.
    // This call is idempotent — all writes are guarded by if_not_exists.
    await docClient.send(
      new UpdateCommand({
        TableName: process.env.RULESET_TABLE_NAME,
        Key: {
          pk: getRulesetSnapshotPk(accountId, region, table),
          sk: ACTIVE_RULESET_SK,
        },
        UpdateExpression: `SET
          #entityType = if_not_exists(#entityType, :entityType),
          #accountId = if_not_exists(#accountId, :accountId),
          #region = if_not_exists(#region, :region),
          #table = if_not_exists(#table, :table),
          #activeRulesets = if_not_exists(#activeRulesets, :emptyActiveRulesets)`,
        ExpressionAttributeNames: {
          '#entityType': 'entityType',
          '#accountId': 'accountId',
          '#region': 'region',
          '#table': 'table',
          '#activeRulesets': 'activeRulesets',
        },
        ExpressionAttributeValues: {
          ':entityType': 'ACTIVE_RULESET',
          ':accountId': accountId,
          ':region': region,
          ':table': table,
          ':emptyActiveRulesets': {},
        },
      }),
    );

    const scopeConditionExpression = isNewScope
      ? 'attribute_not_exists(#activeRulesets.#scopeKey)'
      : '#activeRulesets.#scopeKey.#version = :expectedVersion';

    const updateExpressionAttributeNames: Record<string, string> = {
      '#updatedAt': 'updatedAt',
      '#activeRulesets': 'activeRulesets',
      '#scopeKey': scopeKey,
      ...(isNewScope ? {} : { '#version': 'version' }),
    };

    const updateExpressionAttributeValues: Record<string, unknown> = {
      ':updatedAt': createdAt,
      ':scope': {
        targetPk,
        ...(pkOperator ? { pkOperator } : {}),
        ...(targetSk ? { targetSk, skOperator } : {}),
        ruleset,
        updatedAt: createdAt,
        version: nextVersion,
      },
      ...(isNewScope ? {} : { ':expectedVersion': version }),
    };

    try {
      await docClient.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: process.env.RULESET_TABLE_NAME,
                Item: historyItem,
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            {
              Update: {
                TableName: process.env.RULESET_TABLE_NAME,
                Key: {
                  pk: getRulesetSnapshotPk(accountId, region, table),
                  sk: ACTIVE_RULESET_SK,
                },
                UpdateExpression: `SET #updatedAt = :updatedAt, #activeRulesets.#scopeKey = :scope`,
                ConditionExpression: scopeConditionExpression,
                ExpressionAttributeNames: updateExpressionAttributeNames,
                ExpressionAttributeValues: updateExpressionAttributeValues,
              },
            },
          ],
        }),
      );
    } catch (err) {
      if (err instanceof TransactionCanceledException) {
        const reasons = err.CancellationReasons ?? [];
        if (reasons.some((r) => r.Code === 'ConditionalCheckFailed')) {
          return APIResponse.error(409, 'Ruleset was modified by another user');
        }
      }

      throw err;
    }

    return APIResponse.success(201, { id: scopeKey });
  }
}

const handlerInstance = new LambdaHandler(new DynamoDBClient({ region: process.env.AWS_REGION }));
export const lambdaHandler = withSession(handlerInstance.handle.bind(handlerInstance));
