import { DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { refuseUnlessAdmitted } from '../../shared/session-http';
import { createSessionService, SessionService } from '../../shared/session-service';
import { toAppUsername } from '../../shared/username';

// Stores a notification connection bound to its browser login session. The session can end between the authorizer
// and this handler, so it is checked again here. Never extends it.
export class LambdaHandler {
  constructor(
    private readonly ddbClient: DynamoDBClient,
    private readonly sessionService: Pick<SessionService, 'admit'>,
  ) {}

  async handle(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
    const { connectionId, requestId } = event.requestContext;
    const claims = event.requestContext.authorizer ?? {}; // set by the WebSocket authorizer
    const userId = claims.username ? toAppUsername(claims.username) : '';

    if (!connectionId) {
      return { statusCode: 400, body: 'Missing connectionId' };
    }

    if (!userId) {
      return { statusCode: 400, body: 'Missing userId' };
    }

    const refusal = await refuseUnlessAdmitted({ claims, requestId }, (sessionClaims) =>
      this.sessionService.admit(sessionClaims),
    );
    if (refusal) return refusal;

    await this.ddbClient.send(
      new PutItemCommand({
        TableName: process.env.WEBSOCKET_CONNECTIONS_TABLE_NAME,
        Item: {
          connectionId: { S: connectionId },
          userId: { S: userId },
          sessionId: { S: claims.origin_jti },
          ownerSub: { S: claims.sub },
          connectedAt: { S: new Date().toISOString() },
          ttl: { N: Math.floor(Date.now() / 1000 + 86_400).toString() },
        },
      }),
    );

    return { statusCode: 200, body: 'Connected' };
  }
}

const handlerInstance = new LambdaHandler(
  new DynamoDBClient({ region: process.env.AWS_REGION }),
  createSessionService(),
);
export const lambdaHandler = handlerInstance.handle.bind(handlerInstance);
