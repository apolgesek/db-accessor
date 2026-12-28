import { AttributeValue } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { SessionRecord } from '../session-policy';

// The session of the login in `sessionClaims()`, active for five more minutes after `now`.
export function activeSessionRecord(now: number, overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: 'lineage-1',
    ownerSub: 'sub-1',
    clientId: 'web-client',
    userId: 'user-1',
    createdAt: now - 20 * 60_000,
    idleExpiresAt: now + 5 * 60_000,
    revision: 3,
    ttl: Math.floor(now / 1000) + 129_300,
    ...overrides,
  };
}

// The same session as a sessions-table item, on the real clock.
export function sessionItem(overrides: Partial<SessionRecord> = {}): Record<string, AttributeValue> {
  return marshall(activeSessionRecord(Date.now(), overrides));
}
