import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  GetItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { EntityRequest, UnredactRequest } from '../../shared/entity-request';
import { grantPolicy } from '../../shared/grant-policy';
import { APIResponse } from '../../shared/response';
import { withSession } from '../../shared/session-guard';
import { toAppUsername } from '../../shared/username';
import { requestSchema } from './request-schema';

class LambdaHandler {
  constructor(private readonly ddbClient: DynamoDBClient) {}

  async handle(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
    const body = JSON.parse(event.body || '{}');
    const result = requestSchema.validate(body);

    if (result.error) {
      return APIResponse.error(400, 'Invalid request');
    }

    const claims = event.requestContext?.authorizer?.claims ?? {};
    const username = toAppUsername(claims.username);
    const decodedRequestId = atob(event.pathParameters?.id ?? '');
    const rootRequest = await this.ddbClient.send(
      new GetItemCommand({
        TableName: process.env.GRANTS_TABLE_NAME,
        Key: {
          pk: { S: `USER#${username}` },
          sk: { S: decodedRequestId },
        },
      }),
    );

    if (!rootRequest.Item) {
      return APIResponse.error(404, 'Root request not found');
    }

    const now = Date.now();
    if (!grantPolicy.isActive(unmarshall(rootRequest.Item) as EntityRequest, now)) {
      return grantNotActive();
    }

    const createdAt = new Date(now).toISOString();
    const requestId = `UNREDACT#${createdAt}`;
    const unredactRequest: UnredactRequest = {
      requestId,
      createdAt,
      reason: result.value.reason,
      paths: result.value.paths,
      approvalRequired: false, // for now we are not doing approvals for unredact requests, but keeping the field for future use
      approvedBy: [],
    };

    try {
      await this.ddbClient.send(
        new UpdateItemCommand({
          TableName: process.env.GRANTS_TABLE_NAME,
          Key: {
            pk: { S: `USER#${username}` },
            sk: { S: decodedRequestId },
          },
          // Appends to the list as it is stored now, so that simultaneous unredact requests are all kept.
          UpdateExpression: 'SET #unredactRequests = list_append(if_not_exists(#unredactRequests, :empty), :entry)',
          ConditionExpression: '#status = :approved',
          ExpressionAttributeNames: {
            '#unredactRequests': 'unredactRequests',
            '#status': 'status',
          },
          ExpressionAttributeValues: {
            ':empty': { L: [] },
            ':entry': { L: [{ M: marshall(unredactRequest) }] },
            ':approved': { S: 'APPROVED' },
          },
        }),
      );
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return grantNotActive();
      throw err;
    }

    return APIResponse.success(201, { id: requestId });
  }
}

function grantNotActive(): APIGatewayProxyResult {
  return APIResponse.error(409, 'Grant not active', { code: 'GRANT_NOT_ACTIVE' });
}

const handlerInstance = new LambdaHandler(new DynamoDBClient({ region: process.env.AWS_REGION }));
export const lambdaHandler = withSession(handlerInstance.handle.bind(handlerInstance));
