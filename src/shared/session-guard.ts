import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { APIResponse } from './response';
import { NO_STORE, refuseUnlessAdmitted } from './session-http';
import { createSessionService, SessionService } from './session-service';

type RestHandler = (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;

// Marks guarded handlers, so a test can tell that every business route's handler is one.
const SESSION_GUARDED = Symbol('sessionGuarded');

// Runs a business REST handler only while the caller's browser login session is active. Never extends it.
export function withSession(
  handler: RestHandler,
  sessionService: Pick<SessionService, 'admit'> = createSessionService(),
): RestHandler {
  const guarded: RestHandler = async (event) => {
    const startedAt = Date.now();
    try {
      const refusal = await refuseUnlessAdmitted(event, (claims) => sessionService.admit(claims));
      if (refusal) return refusal;

      const response = await handler(event);
      return { ...response, headers: { ...response.headers, ...NO_STORE.headers } };
    } catch (err) {
      logException(event, err, startedAt);
      return APIResponse.error(500, 'Internal server error', NO_STORE);
    }
  };
  return Object.assign(guarded, { [SESSION_GUARDED]: true });
}

export function isSessionGuarded(handler: unknown): boolean {
  return typeof handler === 'function' && SESSION_GUARDED in handler;
}

// The message is left out: it can quote record keys or form data, as JSON.parse errors do.
function logException(event: APIGatewayProxyEvent, err: unknown, startedAt: number): void {
  const stack = err instanceof Error ? (err.stack ?? '') : '';
  console.error(
    JSON.stringify({
      operation: 'guardedRequest',
      outcome: 'failed',
      reason: err instanceof Error ? err.name : typeof err,
      requestId: event.requestContext?.requestId,
      latencyMs: Date.now() - startedAt,
      stack: stack.split('\n').filter((line) => /^\s+at /.test(line)),
    }),
  );
}
