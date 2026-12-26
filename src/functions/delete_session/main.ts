import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handleSessionInvalidation } from '../../shared/session-http';
import { createSessionService, SessionService } from '../../shared/session-service';

// DELETE /session: explicit logout ends the browser login session for good, whatever state it is in.
export class LambdaHandler {
  constructor(private readonly sessionService: SessionService) {}

  async handle(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
    return handleSessionInvalidation(event, (claims) => this.sessionService.invalidate(claims));
  }
}

const handlerInstance = new LambdaHandler(createSessionService());
export const lambdaHandler = handlerInstance.handle.bind(handlerInstance);
