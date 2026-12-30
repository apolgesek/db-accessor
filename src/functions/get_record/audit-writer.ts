import { DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { getAuditIndexKeys, NewAuditEntry } from '../../shared/audit-entry';
import { errorSummary } from '../../shared/error-summary';

const MAX_RETRIES = 5;

export interface AuditWriter {
  // Stores the entry without replacing another one: when the user already has an entry at `createdAt`, it is stored a
  // few milliseconds later. Throws when it could not be stored.
  write(entry: NewAuditEntry): Promise<void>;
}

export class DynamoDbAuditWriter implements AuditWriter {
  constructor(
    private readonly ddbClient: DynamoDBClient,
    private readonly tableName: string,
  ) {}

  async write(entry: NewAuditEntry): Promise<void> {
    for (let retry = 0; ; retry++) {
      try {
        return await this.putIfAbsent({ ...entry, createdAt: entry.createdAt + retry });
      } catch (err) {
        const isTaken = (err as { name?: string }).name === 'ConditionalCheckFailedException';
        if (isTaken && retry < MAX_RETRIES) continue;

        const { reason } = errorSummary(err);
        console.error(JSON.stringify({ operation: 'writeAuditEntry', outcome: 'failed', reason }));
        throw err;
      }
    }
  }

  private async putIfAbsent(entry: NewAuditEntry): Promise<void> {
    await this.ddbClient.send(
      new PutItemCommand({
        TableName: this.tableName,
        Item: marshall({ ...entry, ...getAuditIndexKeys(entry) }, { removeUndefinedValues: true }),
        ConditionExpression: 'attribute_not_exists(userId)',
      }),
    );
  }
}
