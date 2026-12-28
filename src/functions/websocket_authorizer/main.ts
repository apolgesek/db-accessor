import {
  APIGatewayAuthorizerResult,
  APIGatewayRequestAuthorizerEvent,
  APIGatewayRequestAuthorizerEventV2,
} from 'aws-lambda';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { JwtParseError } from 'aws-jwt-verify/error';
import { getGroups } from '../../shared/auth';
import { admitRequest } from '../../shared/session-http';
import { createSessionService, SessionService } from '../../shared/session-service';

type AuthorizerEvent = APIGatewayRequestAuthorizerEvent | APIGatewayRequestAuthorizerEventV2;

const createVerifier = () =>
  CognitoJwtVerifier.create({
    userPoolId: getRequiredEnv('COGNITO_USER_POOL_ID'),
    tokenUse: 'access',
    clientId: getRequiredEnv('COGNITO_CLIENT_ID'),
  });

let verifier: ReturnType<typeof createVerifier> | undefined;

// Lets a notification connection open only for the access token of an active browser login session. Never extends it.
export class LambdaHandler {
  constructor(private readonly sessionService: Pick<SessionService, 'admit'>) {}

  async handle(event: AuthorizerEvent): Promise<APIGatewayAuthorizerResult> {
    const methodArn = 'methodArn' in event ? event.methodArn : event.routeArn;
    const requestId = event.requestContext?.requestId;
    const startedAt = Date.now();

    try {
      const token = getBearerToken(event);
      if (!token) return createPolicy('anonymous', 'Deny', methodArn);

      const claims = await getVerifier().verify(token);
      if (!claims.username) throw new Error('JWT missing username');

      const admission = await admitRequest({ claims, requestId }, this.sessionService);
      if ('refusal' in admission) return createPolicy('anonymous', 'Deny', methodArn);

      const username = admission.claims.userId;

      return {
        ...createPolicy(username, 'Allow', methodArn),
        context: {
          username,
          sub: claims.sub,
          groups: getGroups(claims).join(','),
          // Under their claim names, so that connect can repeat the session check on them.
          token_use: claims.token_use,
          client_id: claims.client_id,
          origin_jti: claims.origin_jti,
        },
      };
    } catch (error) {
      logFailure(error, requestId, startedAt);
      return createPolicy('anonymous', 'Deny', methodArn);
    }
  }
}

function getBearerToken(event: AuthorizerEvent): string {
  const authorization = getQueryStringParameter(event, 'token');

  if (!authorization) return '';

  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return (match?.[1] ?? authorization).trim();
}

function getVerifier() {
  verifier ??= createVerifier();
  return verifier;
}

// A parse error's message is left out: it can quote the decoded token.
function logFailure(error: unknown, requestId: string | undefined, startedAt: number): void {
  const reason = error instanceof JwtParseError ? 'JWT unreadable' : error instanceof Error ? error.message : 'unknown';
  const latencyMs = Date.now() - startedAt;
  console.warn(JSON.stringify({ operation: 'authorizeConnection', outcome: 'failed', reason, requestId, latencyMs }));
}

function createPolicy(principalId: string, effect: 'Allow' | 'Deny', resource: string): APIGatewayAuthorizerResult {
  return {
    principalId,
    policyDocument: {
      Version: '2012-10-17',
      Statement: [
        {
          Action: 'execute-api:Invoke',
          Effect: effect,
          Resource: resource,
        },
      ],
    },
  };
}

function getQueryStringParameter(event: AuthorizerEvent, name: string): string | undefined {
  const params = event.queryStringParameters ?? {};
  const key = Object.keys(params).find((paramName) => paramName.toLowerCase() === name.toLowerCase());
  return key ? params[key] : undefined;
}

function getRequiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

const handlerInstance = new LambdaHandler(createSessionService());
export const lambdaHandler = handlerInstance.handle.bind(handlerInstance);
