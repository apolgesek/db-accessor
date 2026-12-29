import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  GetItemCommand,
  UpdateItemCommand,
  UpdateItemCommandOutput,
} from '@aws-sdk/client-dynamodb';
import { SNSClient } from '@aws-sdk/client-sns';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { isAdmin } from '../../shared/auth';
import { EntityRequest, RevokedBy } from '../../shared/entity-request';
import { grantPolicy } from '../../shared/grant-policy';
import { grantNotActive } from '../../shared/request-conflicts';
import { toEventRequest } from '../../shared/request-status-event';
import {
  RequestStatusEventPublisher,
  SnsRequestStatusEventPublisher,
} from '../../shared/request-status-event-publisher';
import { APIResponse } from '../../shared/response';
import { withSession } from '../../shared/session-guard';
import { toAppUsername } from '../../shared/username';
import { requestSchema } from './request-schema';

class LambdaHandler {
  constructor(
    private readonly ddbClient: DynamoDBClient,
    private readonly eventPublisher: RequestStatusEventPublisher,
  ) {}

  async handle(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
    const claims = event.requestContext?.authorizer?.claims ?? {};

    if (!isAdmin(claims)) {
      return APIResponse.error(403, 'Forbidden');
    }

    const result = requestSchema.validate(JSON.parse(event.body || '{}'));

    if (result.error) {
      return APIResponse.error(400, 'Invalid request');
    }

    const { pk, sk, comment } = result.value;
    const key = { pk: { S: pk }, sk: { S: sk } };
    const response = await this.ddbClient.send(
      new GetItemCommand({ TableName: process.env.GRANTS_TABLE_NAME, Key: key, ConsistentRead: true }),
    );

    if (!response.Item) {
      return APIResponse.error(404, 'Record not found');
    }

    const now = Date.now();
    const request = unmarshall(response.Item) as EntityRequest;

    if (!grantPolicy.isActive(request, now)) {
      return grantNotActive();
    }

    const revokedAt = new Date(now).toISOString();
    // Holds its own comment, as the request's `comment` is that of the approval.
    const revokedBy: RevokedBy = { role: 'ADMIN', username: toAppUsername(claims.username), revokedAt, comment };
    let updated: UpdateItemCommandOutput;

    try {
      updated = await this.ddbClient.send(
        new UpdateItemCommand({
          TableName: process.env.GRANTS_TABLE_NAME,
          Key: key,
          UpdateExpression: 'SET #status = :revoked, #revokedBy = :revokedBy',
          ConditionExpression: '#status = :approved',
          ExpressionAttributeNames: { '#status': 'status', '#revokedBy': 'revokedBy' },
          ExpressionAttributeValues: {
            ':approved': { S: 'APPROVED' },
            ':revoked': { S: 'REVOKED' },
            ':revokedBy': { M: marshall(revokedBy) },
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return grantNotActive();
      throw err;
    }

    await this.eventPublisher.publish({
      version: 1,
      eventType: 'RequestRevoked',
      status: 'REVOKED',
      decidedAt: revokedAt,
      actor: { role: 'ADMIN', username: revokedBy.username },
      request: toEventRequest(request, comment),
      stage: process.env.STAGE,
    });

    return APIResponse.success(200, unmarshall(updated.Attributes ?? {}));
  }
}

const handlerInstance = new LambdaHandler(
  new DynamoDBClient({ region: process.env.AWS_REGION }),
  new SnsRequestStatusEventPublisher(new SNSClient({ region: process.env.AWS_REGION })),
);
export const lambdaHandler = withSession(handlerInstance.handle.bind(handlerInstance));
