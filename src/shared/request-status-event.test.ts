import { parseRequestStatusEvent } from './request-status-event';

describe('parseRequestStatusEvent', () => {
  test.each([
    ['RequestApproved', 'APPROVED'],
    ['RequestRejected', 'REJECTED'],
    ['RequestRevoked', 'REVOKED'],
  ])('accepts %s', (eventType, status) => {
    const event = { version: 1, eventType, status };

    expect(parseRequestStatusEvent(JSON.stringify(event))).toEqual(event);
  });

  test.each([
    ['another version', { version: 2, eventType: 'RequestApproved', status: 'APPROVED' }],
    ['an unknown type', { version: 1, eventType: 'RequestCancelled', status: 'CANCELLED' }],
    ['a status of another type', { version: 1, eventType: 'RequestRevoked', status: 'APPROVED' }],
    ['an unknown type without a status', { version: 1, eventType: 'RequestCancelled' }],
    ['the name of a built-in property', { version: 1, eventType: 'toString' }],
  ])('refuses %s', (_, event) => {
    expect(() => parseRequestStatusEvent(JSON.stringify(event))).toThrow('Unsupported request status event');
  });
});
