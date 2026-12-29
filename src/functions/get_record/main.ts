import { DynamoDBClient, GetItemCommand, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { loadActiveRulesets, rulesetRequired } from '../../shared/active-rulesets';
import { base64urlDecode } from '../../shared/base64url';
import { EntityRequest } from '../../shared/entity-request';
import { getStsSession } from '../../shared/get-sts-session';
import { grantPolicy } from '../../shared/grant-policy';
import { IssueTrackingAuditEvent } from '../../shared/issue-tracking-audit-event';
import { APIResponse } from '../../shared/response';
import { withSession } from '../../shared/session-guard';
import { resolveCoverage } from '../../shared/ruleset';
import { describeTableKeys, hasReducedKeys, TableKeys, toRecordKey } from '../../shared/table-keys';
import { toAppUsername } from '../../shared/username';
import { recordToJson } from './record-json';
import { DEFAULT_REDACTION, PathPatternRedactor } from './redactor';

interface IIssueTrackingAuditPublisher {
  publish(event: IssueTrackingAuditEvent): Promise<void>;
}

export class SqsIssueTrackingAuditPublisher implements IIssueTrackingAuditPublisher {
  constructor(
    private readonly sqsClient: SQSClient,
    private readonly queueUrl?: string,
  ) {}

  async publish(event: IssueTrackingAuditEvent): Promise<void> {
    if (!this.queueUrl) {
      console.warn('Issue tracking audit queue URL is not configured');
      return;
    }

    await this.sqsClient.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(event),
      }),
    );
  }
}

class LambdaHandler {
  constructor(
    private readonly ddbClient: DynamoDBClient,
    private readonly issueTrackingAuditPublisher: IIssueTrackingAuditPublisher,
  ) {}

  async handle(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
    const claims = event.requestContext?.authorizer?.claims ?? {};
    const username = toAppUsername(claims.username);
    const pathParams = event.pathParameters || {};
    const getItemResponse = await this.ddbClient.send(
      new GetItemCommand({
        TableName: process.env.GRANTS_TABLE_NAME,
        Key: {
          pk: { S: `USER#${username}` },
          sk: { S: base64urlDecode(pathParams.id as string) },
        },
        ConsistentRead: true, // a revoked grant must not give access any more
      }),
    );

    if (!getItemResponse.Item) {
      return APIResponse.error(404);
    }

    const item = unmarshall(getItemResponse.Item) as EntityRequest;

    if (!grantPolicy.isActive(item, Date.now())) {
      return APIResponse.error(404);
    }

    const coverage = resolveCoverage(await loadActiveRulesets(this.ddbClient, item), item);

    if (!coverage.covered) {
      return rulesetRequired();
    }

    const unredactPaths = item.unredactRequests?.flatMap((r) => r.paths) ?? [];
    const maskRuleset = coverage.paths.filter((path) => !unredactPaths.includes(path));

    const creds = await getStsSession(item.accountId, item.region);
    const targetDbClient = new DynamoDBClient({
      region: item.region,
      credentials: creds,
    });

    const tableKeys = await describeTableKeys(targetDbClient, item.table);

    if (!tableKeys) {
      return APIResponse.error(400, 'Invalid table');
    }

    // Only a table that was created again with other keys gets here. The rulesets were matched on a text that may not be
    // the one spelling of its key, so the record could be returned with too little redaction.
    if (!hasReducedKeys(tableKeys, item)) {
      return APIResponse.error(400, 'The keys of the table have changed. Create a new request.');
    }

    const accessor = new RecordAccessor(targetDbClient);
    const record = await accessor.getRecord(item, tableKeys, maskRuleset);
    const openedAt = new Date();

    await this.ddbClient.send(
      new PutItemCommand({
        TableName: process.env.AUDIT_LOGS_TABLE_NAME,
        Item: {
          userId: { S: item.userId },
          createdAt: { N: openedAt.getTime().toString() },
          table: { S: item.table },
          targetPk: { S: item.targetPk },
          targetSk: { S: item.targetSk || 'N/A' },
        },
      }),
    );
    await this.publishIssueTrackingAuditEvent(item, openedAt);

    return APIResponse.success(200, { item: record, maskRuleset, request: item });
  }

  private async publishIssueTrackingAuditEvent(item: EntityRequest, openedAt: Date): Promise<void> {
    const requestId = item.sk.split('#').at(-1) ?? '';
    const issueKey = item.issueKey;

    try {
      await this.issueTrackingAuditPublisher.publish({
        version: 1,
        eventType: 'RECORD_ACCESSED',
        issueKey,
        userId: item.userId,
        requestId,
        table: item.table,
        targetPk: item.targetPk,
        targetSk: item.targetSk || 'N/A',
        accountId: item.accountId,
        region: item.region,
        stage: process.env.STAGE,
        dateTime: openedAt.toISOString(),
      });
    } catch (err) {
      console.warn('Failed to enqueue issue tracking audit event', {
        issueKey,
        requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

class RecordAccessor {
  constructor(private readonly targetDbClient: DynamoDBClient) {}

  // Undefined when the record does not exist.
  async getRecord(
    request: EntityRequest,
    tableKeys: TableKeys,
    maskRuleset: string[],
  ): Promise<Record<string, unknown> | undefined> {
    const resp = await this.targetDbClient.send(
      new GetItemCommand({
        TableName: request.table,
        Key: toRecordKey(tableKeys, request),
        ConsistentRead: false,
      }),
    );

    if (!resp.Item) return undefined;

    const item = recordToJson(resp.Item);
    return new PathPatternRedactor(maskRuleset, DEFAULT_REDACTION).redact(item);
  }
}

const handlerInstance = new LambdaHandler(
  new DynamoDBClient({ region: process.env.AWS_REGION }),
  new SqsIssueTrackingAuditPublisher(
    new SQSClient({ region: process.env.AWS_REGION }),
    process.env.ISSUE_TRACKING_AUDIT_QUEUE_URL,
  ),
);
export const lambdaHandler = withSession(handlerInstance.handle.bind(handlerInstance));
