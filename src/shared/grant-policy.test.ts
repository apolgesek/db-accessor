import { EntityRequest } from './entity-request';
import { grantPolicy } from './grant-policy';

const EXPIRY = Date.parse('2026-01-01T12:00:00.000Z');

describe('grant policy', () => {
  test('a grant expires its duration in hours after the administrator approval', () => {
    expect(grantPolicy.expiresAt(approvedGrant())).toBe(EXPIRY);
  });

  test.each([
    ['just before its expiry', EXPIRY - 1, true],
    ['exactly at its expiry', EXPIRY, false],
    ['just after its expiry', EXPIRY + 1, false],
  ])('an approved grant %s', (_moment, now, active) => {
    expect(grantPolicy.isActive(approvedGrant(), now)).toBe(active);
  });

  test.each(['PENDING', 'REJECTED', 'CANCELLED', 'REVOKED'] as const)(
    'a %s request is not active, whatever its approvals say',
    (status) => {
      expect(grantPolicy.isActive({ ...approvedGrant(), status }, EXPIRY - 1)).toBe(false);
    },
  );

  test.each([[undefined], [[]]])('without an administrator approval there is no expiry and no access', (approvedBy) => {
    const request = { ...approvedGrant(), approvedBy };

    expect(grantPolicy.expiresAt(request)).toBeNull();
    expect(grantPolicy.isActive(request, EXPIRY - 1)).toBe(false);
  });
});

function approvedGrant(): EntityRequest {
  return {
    status: 'APPROVED',
    duration: 2,
    approvedBy: [{ role: 'ADMIN', username: 'admin-1', approvedAt: '2026-01-01T10:00:00.000Z' }],
  } as EntityRequest;
}
