import { rejectionFor, RevokedSessionRecord, SessionClaims, SessionRecord } from '../session-policy';
import { SessionStore, SessionUnavailableError } from '../session-store';

// Test double with the same write conditions as the DynamoDB store.
export class InMemorySessionStore implements SessionStore {
  readonly records = new Map<string, SessionRecord>();
  unavailable = false;

  async create(record: SessionRecord): Promise<boolean> {
    if (this.unavailable) throw new SessionUnavailableError();
    if (this.records.has(record.sessionId)) return false;

    this.records.set(record.sessionId, { ...record });
    return true;
  }

  async get(sessionId: string): Promise<SessionRecord | undefined> {
    if (this.unavailable) throw new SessionUnavailableError();
    const record = this.records.get(sessionId);
    return record && { ...record };
  }

  async extend(claims: SessionClaims, now: number, idleExpiresAt: number): Promise<SessionRecord | undefined> {
    if (this.unavailable) throw new SessionUnavailableError();
    const record = this.records.get(claims.sessionId);
    if (!record || rejectionFor(record, claims, now) || record.idleExpiresAt >= idleExpiresAt) return undefined;

    const extended = { ...record, idleExpiresAt, revision: record.revision + 1 };
    this.records.set(claims.sessionId, extended);
    return { ...extended };
  }

  async invalidate(revoked: RevokedSessionRecord): Promise<void> {
    if (this.unavailable) throw new SessionUnavailableError();
    const record = this.records.get(revoked.sessionId);
    if (record && record.ownerSub !== revoked.ownerSub) return;

    this.records.set(revoked.sessionId, { ...revoked, ...record, revision: (record?.revision ?? 0) + 1 });
  }
}
