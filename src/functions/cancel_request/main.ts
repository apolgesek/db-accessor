import { ConditionalCheckFailedException, DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { base64urlDecode } from '../../shared/base64url';
import { notPending } from '../../shared/request-conflicts';
import { APIResponse } from '../../shared/response';
import { withSession } from '../../shared/session-guard';
import { toAppUsername } from '../../shared/username';
import { requestSchema } from './request-schema';

class LambdaHandler {
  constructor(private readonly ddbClient: DynamoDBClient) {}

  async handle(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
    const result = requestSchema.validate({ sk: base64urlDecode(event.pathParameters?.id ?? '') });

    if (result.error) {
      return APIResponse.error(400, 'Invalid request');
    }

    const claims = event.requestContext?.authorizer?.claims ?? {};

    try {
      await this.ddbClient.send(
        new UpdateItemCommand({
          TableName: process.env.GRANTS_TABLE_NAME,
          // The partition key is the caller's own, so nobody can reach the request of someone else.
          Key: {
            pk: { S: `USER#${toAppUsername(claims.username)}` },
            sk: { S: result.value.sk },
          },
          UpdateExpression: 'SET #status = :cancelled, #cancelledAt = :cancelledAt REMOVE #gsiPendingPk, #gsiPendingSk',
          ConditionExpression: '#status = :pending',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#cancelledAt': 'cancelledAt',
            '#gsiPendingPk': 'gsiPendingPk',
            '#gsiPendingSk': 'gsiPendingSk',
          },
          ExpressionAttributeValues: {
            ':pending': { S: 'PENDING' },
            ':cancelled': { S: 'CANCELLED' },
            ':cancelledAt': { S: new Date().toISOString() },
          },
          // Tells a decided request from a missing one, for which the condition fails too.
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }),
      );
    } catch (err) {
      if (!(err instanceof ConditionalCheckFailedException)) throw err;

      return err.Item ? notPending() : APIResponse.error(404, 'Request not found');
    }

    return APIResponse.success(200, { cancelled: true });
  }
}

const handlerInstance = new LambdaHandler(new DynamoDBClient({ region: process.env.AWS_REGION }));
export const lambdaHandler = withSession(handlerInstance.handle.bind(handlerInstance));
