import { DeleteItemCommand, DynamoDBClient, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';
import {
  ApiGatewayManagementApiClient,
  GoneException,
  PostToConnectionCommand,
} from '@aws-sdk/client-apigatewaymanagementapi';
import { SQSBatchResponse, SQSEvent, SQSRecord } from 'aws-lambda';
import { errorSummary } from '../../shared/error-summary';
import { recordOperationalFailure } from '../../shared/operational-metrics';
import { RequestNotification } from '../../shared/request-notification';
import { getRequestIdFromSk, RequestStatusEvent } from '../../shared/request-status-event';
import { createSessionService, SessionService } from '../../shared/session-service';

// A connection without both a session and its owner never receives notifications.
type Connection = { connectionId: string; sessionId?: string; ownerSub?: string };

export class DynamoDbNotificationStore {
  constructor(
    private readonly ddbClient: DynamoDBClient,
    private readonly notificationsTableName = process.env.NOTIFICATIONS_TABLE_NAME,
    private readonly connectionsTableName = process.env.WEBSOCKET_CONNECTIONS_TABLE_NAME,
  ) {}

  async save(notification: RequestNotification): Promise<void> {
    if (!this.notificationsTableName) throw new Error('NOTIFICATIONS_TABLE_NAME is not configured');

    await this.ddbClient.send(
      new PutItemCommand({
        TableName: this.notificationsTableName,
        Item: {
          id: { S: notification.id },
          userId: { S: notification.userId },
          type: { S: 'REQUEST_STATUS_CHANGED' },
          status: { S: notification.status },
          requestId: { S: notification.requestId },
          requestPk: { S: notification.requestPk },
          requestSk: { S: notification.requestSk },
          accountId: { S: notification.accountId },
          region: { S: notification.region },
          table: { S: notification.table },
          targetPk: { S: notification.targetPk },
          targetSk: { S: notification.targetSk ?? '' },
          reason: { S: notification.reason },
          comment: { S: notification.comment ?? '' },
          createdAt: { S: notification.createdAt },
          actorUsername: { S: notification.actorUsername },
        },
      }),
    );
  }

  async listConnections(userId: string): Promise<Connection[]> {
    if (!this.connectionsTableName) throw new Error('WEBSOCKET_CONNECTIONS_TABLE_NAME is not configured');

    const response = await this.ddbClient.send(
      new QueryCommand({
        TableName: this.connectionsTableName,
        IndexName: 'gsiUserId',
        KeyConditionExpression: '#userId = :userId',
        ExpressionAttributeNames: {
          '#userId': 'userId',
        },
        ExpressionAttributeValues: {
          ':userId': { S: userId },
        },
      }),
    );

    return (response.Items ?? []).flatMap((item) =>
      item.connectionId?.S
        ? [{ connectionId: item.connectionId.S, sessionId: item.sessionId?.S, ownerSub: item.ownerSub?.S }]
        : [],
    );
  }

  async deleteConnection(connectionId: string): Promise<void> {
    if (!this.connectionsTableName) throw new Error('WEBSOCKET_CONNECTIONS_TABLE_NAME is not configured');

    await this.ddbClient.send(
      new DeleteItemCommand({
        TableName: this.connectionsTableName,
        Key: {
          connectionId: { S: connectionId },
        },
      }),
    );
  }
}

// Single attempt: an SDK retry would send again without a fresh session check. SQS retries the record instead.
export function createWebSocketClient(): ApiGatewayManagementApiClient {
  return new ApiGatewayManagementApiClient({
    region: process.env.AWS_REGION,
    endpoint: process.env.WEBSOCKET_ENDPOINT,
    maxAttempts: 1,
  });
}

export class WebSocketNotifier {
  constructor(private readonly client: ApiGatewayManagementApiClient) {}

  async send(connectionId: string, notification: RequestNotification): Promise<void> {
    await this.client.send(
      new PostToConnectionCommand({
        ConnectionId: connectionId,
        Data: Buffer.from(
          JSON.stringify({
            type: 'REQUEST_STATUS_CHANGED',
            notification,
          }),
        ),
      }),
    );
  }
}

// Stores a status notification for its user and sends it to those of the user's connections whose browser login
// session is active.
export class LambdaHandler {
  constructor(
    private readonly store: DynamoDbNotificationStore,
    private readonly websocketNotifier: WebSocketNotifier,
    private readonly sessionService: Pick<SessionService, 'admit'>,
  ) {}

  async handle(event: SQSEvent): Promise<SQSBatchResponse> {
    const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];

    for (const record of event.Records) {
      const startedAt = Date.now();
      try {
        await this.processRecord(record);
      } catch (error) {
        log('notify', 'failed', record.messageId, startedAt, errorSummary(error));
        recordOperationalFailure('notify');
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }

    return { batchItemFailures };
  }

  private async processRecord(record: SQSRecord): Promise<void> {
    const event = parseRequestStatusEvent(record.body);
    const requestId = getRequestIdFromSk(event.request.sk);
    const createdAt = event.decidedAt;
    const notification: RequestNotification = {
      type: 'REQUEST_STATUS_CHANGED',
      id: `${createdAt}#${requestId}`,
      userId: event.request.userId,
      status: event.status,
      requestId,
      requestPk: event.request.pk,
      requestSk: event.request.sk,
      accountId: event.request.accountId,
      region: event.request.region,
      table: event.request.table,
      targetPk: event.request.targetPk,
      targetSk: event.request.targetSk,
      reason: event.request.reason,
      comment: event.request.comment,
      createdAt,
      actorUsername: event.actor.username,
    };

    await this.store.save(notification);

    const connections = await this.store.listConnections(event.request.userId);
    // Every destination finishes before a failed one fails the record, which SQS then retries as a whole.
    const deliveries = await Promise.allSettled(
      connections.map((connection) => this.deliver(connection, notification, record.messageId)),
    );
    const failed = deliveries.find((delivery) => delivery.status === 'rejected');
    if (failed) throw failed.reason;
  }

  private async deliver(connection: Connection, notification: RequestNotification, messageId: string): Promise<void> {
    const startedAt = Date.now();
    try {
      const reason = await this.rejectionFor(connection, notification.userId);
      if (reason) {
        log('deliver', 'skipped', messageId, startedAt, { reason });
        return;
      }

      await this.sendToConnection(connection.connectionId, notification);
    } catch (error) {
      log('deliver', 'failed', messageId, startedAt, errorSummary(error));
      throw error;
    }
  }

  // Why the connection may not receive notifications right now, or undefined when its session is active.
  private async rejectionFor({ sessionId, ownerSub }: Connection, userId: string): Promise<string | undefined> {
    if (!sessionId || !ownerSub) return 'CONNECTION_WITHOUT_SESSION';

    const clientId = process.env.COGNITO_CLIENT_ID;
    if (!clientId) throw new Error('COGNITO_CLIENT_ID is not configured');

    const decision = await this.sessionService.admit({ sessionId, ownerSub, clientId, userId });
    return decision.ok ? undefined : decision.code;
  }

  private async sendToConnection(connectionId: string, notification: RequestNotification): Promise<void> {
    try {
      await this.websocketNotifier.send(connectionId, notification);
    } catch (error) {
      if (error instanceof GoneException) {
        await this.store.deleteConnection(connectionId);
        return;
      }

      throw error;
    }
  }
}

function parseRequestStatusEvent(body: string): RequestStatusEvent {
  const parsed = JSON.parse(body) as RequestStatusEvent;

  if (
    parsed.version !== 1 ||
    (parsed.eventType !== 'RequestApproved' && parsed.eventType !== 'RequestRejected') ||
    (parsed.status !== 'APPROVED' && parsed.status !== 'REJECTED')
  ) {
    throw new Error('Unsupported request status event');
  }

  return parsed;
}

// `notify` covers one SQS record, `deliver` one of its destinations. Carries no session IDs and nothing of the
// notification.
function log(
  operation: 'notify' | 'deliver',
  outcome: 'skipped' | 'failed',
  messageId: string,
  startedAt: number,
  details: { reason: string; stack?: string[] },
): void {
  const write = outcome === 'failed' ? console.warn : console.info;
  write(JSON.stringify({ operation, outcome, messageId, latencyMs: Date.now() - startedAt, ...details }));
}

const handlerInstance = new LambdaHandler(
  new DynamoDbNotificationStore(new DynamoDBClient({ region: process.env.AWS_REGION })),
  new WebSocketNotifier(createWebSocketClient()),
  createSessionService(),
);
export const lambdaHandler = handlerInstance.handle.bind(handlerInstance);
