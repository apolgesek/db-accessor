import { RequestStatusDecision } from './request-status-event';

export type RequestNotification = {
  type: 'REQUEST_STATUS_CHANGED';
  id: string;
  userId: string;
  status: RequestStatusDecision;
  requestId: string;
  requestPk: string;
  requestSk: string;
  accountId: string;
  region: string;
  table: string;
  targetPk: string;
  targetSk?: string;
  reason: string;
  comment?: string | null;
  createdAt: string;
  actorUsername: string;
  readAt?: string;
};
