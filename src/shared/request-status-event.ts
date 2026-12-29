import { EntityRequest } from './entity-request';

const STATUS_BY_EVENT_TYPE = {
  RequestApproved: 'APPROVED',
  RequestRejected: 'REJECTED',
  RequestRevoked: 'REVOKED',
} as const;

export type RequestStatusEventType = keyof typeof STATUS_BY_EVENT_TYPE;
export type RequestStatusDecision = (typeof STATUS_BY_EVENT_TYPE)[RequestStatusEventType];

export type RequestStatusEvent = {
  version: 1;
  eventType: RequestStatusEventType;
  status: RequestStatusDecision;
  decidedAt: string;
  actor: {
    role: 'ADMIN';
    username: string;
  };
  request: Pick<
    EntityRequest,
    'pk' | 'sk' | 'accountId' | 'region' | 'table' | 'targetPk' | 'targetSk' | 'reason' | 'userId' | 'issueKey'
  > & {
    comment?: string | null;
  };
  stage?: string;
};

// Throws for anything but a known event, so that its queue retries it and finally keeps it for inspection.
export function parseRequestStatusEvent(body: string): RequestStatusEvent {
  const parsed = JSON.parse(body) as RequestStatusEvent;

  if (
    parsed.version !== 1 ||
    !parsed.status || // an unknown event type has no status either
    parsed.status !== STATUS_BY_EVENT_TYPE[parsed.eventType]
  ) {
    throw new Error('Unsupported request status event');
  }

  return parsed;
}

// `comment` is the one of the decision that the event is about.
export function toEventRequest(request: EntityRequest, comment: string): RequestStatusEvent['request'] {
  const { pk, sk, accountId, region, table, targetPk, targetSk, reason, userId, issueKey } = request;
  return { pk, sk, accountId, region, table, targetPk, targetSk, reason, userId, issueKey, comment };
}

export function getRequestIdFromSk(sk: string): string {
  return sk.split('#').at(-1) ?? sk;
}
