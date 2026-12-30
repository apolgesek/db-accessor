import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { isAdmin } from '../../shared/auth';
import { APIResponse } from '../../shared/response';
import { withSession } from '../../shared/session-guard';
import { AuditReader, DynamoDbAuditReader, InvalidCursorError } from './audit-reader';
import { requestSchema } from './request-schema';

class LambdaHandler {
  constructor(private readonly auditReader: AuditReader) {}

  async handle(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
    const claims = event.requestContext?.authorizer?.claims ?? {};

    if (!isAdmin(claims)) {
      return APIResponse.error(403, 'Forbidden');
    }

    const result = requestSchema.validate(event.queryStringParameters ?? {});

    if (result.error) {
      return APIResponse.error(400, 'Invalid request');
    }

    const { limit, cursor, ...filter } = result.value;

    try {
      return APIResponse.success(200, await this.auditReader.list(filter, { limit, cursor }));
    } catch (err) {
      if (err instanceof InvalidCursorError) return APIResponse.error(400, 'Invalid request');
      throw err;
    }
  }
}

const handlerInstance = new LambdaHandler(
  new DynamoDbAuditReader(
    new DynamoDBClient({ region: process.env.AWS_REGION }),
    process.env.AUDIT_LOGS_TABLE_NAME ?? '',
  ),
);
export const lambdaHandler = withSession(handlerInstance.handle.bind(handlerInstance));
