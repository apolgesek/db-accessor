import * as path from 'path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { lambdaFolderName } from './lambda-name';
import { REST_ROUTES } from './rest-routes';
import { createSessionEvent, sessionClaims } from './testing/session-events';
import { sessionItem } from './testing/session-records';

describe('administrator routes', () => {
  beforeAll(() => {
    process.env.COGNITO_CLIENT_ID = 'web-client';
    process.env.USERNAME_PREFIX = 'external-idp_';
    // The guard's session store reads its table name when a handler module loads.
    process.env.SESSIONS_TABLE_NAME = 'sessions';
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Not 401: the UI takes one without a code for the end of the login and signs the user out.
  test.each(REST_ROUTES.filter((route) => route.path.startsWith('/admin/')))(
    'answers 403 to a requester with an active session on $method $path',
    async ({ functionName }) => {
      const send = jest
        .spyOn(DynamoDBClient.prototype, 'send')
        .mockImplementation(async () => ({ Item: sessionItem() }));
      const { lambdaHandler } = jest.requireActual<{
        lambdaHandler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;
      }>(path.join(__dirname, '..', 'functions', lambdaFolderName(functionName), 'main.ts'));

      const result = await lambdaHandler(createSessionEvent(sessionClaims()));

      expect(result.statusCode).toBe(403);
      expect(JSON.parse(result.body)).toEqual({ message: 'Forbidden' });
      expect(send).toHaveBeenCalledTimes(1); // the session check
    },
  );
});
