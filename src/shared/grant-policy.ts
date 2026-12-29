import { EntityRequest } from './entity-request';

const MS_IN_HOUR = 3_600_000;

// The only definition of when a record-access grant gives access: no AWS and no clock of its own; callers pass `now`
// in Unix ms.
export interface GrantPolicy {
  expiresAt(request: EntityRequest): number | null; // Unix ms; null without an administrator approval
  isActive(request: EntityRequest, now: number): boolean;
}

export const grantPolicy: GrantPolicy = {
  expiresAt(request) {
    const adminApproval = request.approvedBy?.find((approval) => approval.role === 'ADMIN');
    return adminApproval ? new Date(adminApproval.approvedAt).getTime() + request.duration * MS_IN_HOUR : null;
  },

  isActive(request, now) {
    const expiresAt = grantPolicy.expiresAt(request);
    return request.status === 'APPROVED' && expiresAt !== null && now < expiresAt;
  },
};
