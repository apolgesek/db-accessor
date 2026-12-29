import { APIGatewayProxyResult } from 'aws-lambda';
import { APIResponse } from './response';

// The answers when a request is not, or no longer, in the state that an action needs.

export function notPending(): APIGatewayProxyResult {
  return APIResponse.error(409, 'Request is no longer pending', { code: 'NOT_PENDING' });
}

export function grantNotActive(): APIGatewayProxyResult {
  return APIResponse.error(409, 'Grant not active', { code: 'GRANT_NOT_ACTIVE' });
}
