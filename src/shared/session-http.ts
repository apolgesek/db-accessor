import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { recordOperationalFailure } from './operational-metrics';
import { APIResponse } from './response';
import { SessionClaims, SessionRejection } from './session-policy';
import { SessionDecision, SessionService } from './session-service';
import { SessionUnavailableError } from './session-store';
import { toAppUsername } from './username';

export const NO_STORE = { headers: { 'Cache-Control': 'no-store' } };

const REJECTION_MESSAGES: Record<SessionRejection, string> = {
  SESSION_REQUIRED: 'Session required',
  SESSION_EXPIRED: 'Session expired',
  SESSION_REVOKED: 'Session revoked',
  LOGIN_REQUIRED: 'Login required',
};

export type SessionOperation = 'establish' | 'observe' | 'recordActivity' | 'invalidate' | 'admit';

type SessionLog = (outcome: string, reason?: string) => void;

// The validated token's claims, however the caller's API Gateway authorizer passes them.
export type SessionRequest = { claims: Record<string, unknown>; requestId?: string };

export function restSessionRequest(event: APIGatewayProxyEvent): SessionRequest {
  return { claims: event.requestContext?.authorizer?.claims ?? {}, requestId: event.requestContext?.requestId };
}

// Session routes answered with the service's decision: a snapshot, or a coded rejection.
export async function handleSessionOperation(
  operation: Exclude<SessionOperation, 'invalidate' | 'admit'>,
  event: APIGatewayProxyEvent,
  decide: (claims: SessionClaims) => Promise<SessionDecision>,
  options: { logSuccess: boolean },
): Promise<APIGatewayProxyResult> {
  return withSessionClaims(operation, restSessionRequest(event), async (claims, log) => {
    const decision = await decide(claims);
    if (!decision.ok) {
      log('rejected', decision.code);
      return rejectionResponse(decision.code);
    }

    if (options.logSuccess) log(decision.created ? 'created' : 'returned');
    return APIResponse.success(decision.created ? 201 : 200, decision.snapshot, NO_STORE);
  });
}

// Logout is idempotent: 204 whatever state the session was in.
export async function handleSessionInvalidation(
  event: APIGatewayProxyEvent,
  invalidate: (claims: SessionClaims) => Promise<void>,
): Promise<APIGatewayProxyResult> {
  return withSessionClaims('invalidate', restSessionRequest(event), async (claims, log) => {
    await invalidate(claims);
    log('invalidated');
    return APIResponse.success(204, undefined, NO_STORE);
  });
}

// Business routes and WebSocket connections: the identity whose active session admits the request, or the response
// that refuses it.
export async function admitRequest(
  request: SessionRequest,
  sessionService: Pick<SessionService, 'admit'>,
): Promise<{ claims: SessionClaims } | { refusal: APIGatewayProxyResult }> {
  const result = await withSessionClaims('admit', request, async (claims, log) => {
    const decision = await sessionService.admit(claims);
    if (decision.ok) return { claims };

    log('rejected', decision.code);
    return rejectionResponse(decision.code);
  });
  return 'claims' in result ? result : { refusal: result };
}

// Shared by the session route handlers and every admission: claims, structured log, and store failures. Logs carry
// no tokens or session IDs.
async function withSessionClaims<T>(
  operation: SessionOperation,
  request: SessionRequest,
  respond: (claims: SessionClaims, log: SessionLog) => Promise<T>,
): Promise<T | APIGatewayProxyResult> {
  const startedAt = Date.now();
  const log: SessionLog = (outcome, reason) =>
    console.info(
      JSON.stringify({
        operation,
        outcome,
        reason,
        requestId: request.requestId,
        latencyMs: Date.now() - startedAt,
      }),
    );

  const claims = sessionClaimsFrom(request.claims, process.env.COGNITO_CLIENT_ID ?? '');
  if (!claims) {
    log('rejected', 'LOGIN_REQUIRED');
    return rejectionResponse('LOGIN_REQUIRED');
  }

  try {
    return await respond(claims, log);
  } catch (err) {
    if (!(err instanceof SessionUnavailableError)) throw err;

    log('unavailable', 'SESSION_UNAVAILABLE');
    recordOperationalFailure(operation);
    return APIResponse.error(503, 'Session unavailable', { ...NO_STORE, code: 'SESSION_UNAVAILABLE' });
  }
}

// Session identity from a validated web-client access token, or undefined when the token lacks it.
// There is no fallback identity from username, auth_time, or iat.
function sessionClaimsFrom(claims: Record<string, unknown>, webClientId: string): SessionClaims | undefined {
  const { token_use: tokenUse, client_id: clientId, sub, origin_jti: sessionId, username } = claims;
  if (
    !webClientId ||
    tokenUse !== 'access' ||
    clientId !== webClientId ||
    !isNonEmptyString(sub) ||
    !isNonEmptyString(sessionId)
  ) {
    return undefined;
  }

  return {
    sessionId,
    ownerSub: sub,
    clientId,
    userId: typeof username === 'string' ? toAppUsername(username) : '',
  };
}

function rejectionResponse(code: SessionRejection): APIGatewayProxyResult {
  return APIResponse.error(401, REJECTION_MESSAGES[code], { ...NO_STORE, code });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}
