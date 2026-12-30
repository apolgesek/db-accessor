# Operations

## Releasing browser login sessions

The backend refuses requests without an active browser login session, and the UI cannot start without the session routes. An environment that has neither yet gets them in three steps:

1. **Backend `v0.42.0`**: the session routes, without enforcement. The UI that is already deployed keeps working.
2. **UI `v0.18.3` or later**: starts and follows sessions. Release it soon after step 1, which also shortens access tokens to 15 minutes; an older UI can sign users out when it renews them.
3. **Backend `v0.44.0` or later**: refuses REST requests and WebSocket connections without an active session. Tabs still running an older UI are refused until they reload.

Any other order locks users out: the UI first shows "Your session could not be started" to everyone, and enforcement first refuses every request of the old UI.

Production releases of the backend run through the "Deploy to Prod" workflow, which takes the release tag. The UI repository deploys to dev only, and its `config.json` holds dev addresses, so it needs a production deployment before step 2.

### Rolling back

- **Backend:** never go below `v0.44.0` once it is live. Older versions accept WebSocket connections without a session, and `v0.42.0` and older also accept REST requests without one. Fix forward, or leave the affected access unavailable.
- **UI:** never go back to a version without session support while the backend enforces sessions.

## Releasing the ruleset requirement

Records are returned only when an active ruleset scope covers them.

1. **UI** with whole-table and "no sensitive fields" scopes. Until step 2 the backend refuses a whole-table scope with 400.
2. **Backend** with the requirement. From here records without a covering scope are blocked, also for grants that are already approved.
3. Add rulesets for the configured tables that have none. Until then their records stay blocked.

Rolling the backend back below this version returns uncovered records unredacted again. Add the missing ruleset instead.

## Releasing number and binary keys

1. Before the release, look for ruleset scopes with a partition key prefix on tables that have a number or binary key. Earlier versions saved them without checking the keys.
2. Release the backend, then the UI.
3. Remove such a scope when its prefix is for a key that is not a string, or its sort key is not a reduced key, such as `5.0`. Add it again with the exact key. Until then it may not match, and its paths are not redacted in records that another scope covers.

## Releasing the audit log

CloudFormation adds at most one index to an existing table per update, so an environment that already has the audit logs table needs two backend releases:

1. The audit writer, which stores the keys of both indexes, and the index `gsiAccountRegionTable`.
2. The index `gsiAll`, and the audit reader with its route. Release it only when `gsiAccountRegionTable` of the table `<project>-<stage>-audit-logs` is `ACTIVE`.

A new environment can start with either step, because CloudFormation creates a table with all its indexes at once.

Entries from before step 1 hold no index keys, so neither index finds them. `gsiAll` also finds the entries written between the two releases.

Rolling the backend back below step 1 removes the index, and records read meanwhile leave entries that no index finds. Fix forward instead.

## Alarms

The alarms notify nobody, by choice. They show their state in CloudWatch (`eu-central-1`), so look there when something seems wrong.

| Alarm (after `<project>-<stage>-`) | Meaning | What to do |
| --- | --- | --- |
| `operational-failures` | A Lambda handled a failure that does not count as a Lambda error. The log line before the metric names the `operation`. | `notify`: a notification failed and SQS retries it; its log names the cause, which can also be the sessions table. Any other: the sessions table could not be used, and the request was answered with 503. See below. |
| `request-status-notification-dlq-visible` | A status notification failed three times. | Fix the cause in the logs of `request-status-notification-worker`, then redrive the DLQ to its source queue. Messages are kept for 14 days. |
| `issue-tracking-audit-dlq-visible` | The comment about an opened record could not be added to its Jira issue in three attempts. The record was opened, and the audit logs table has the entry. | Find the cause in the logs of `issue-tracking-audit-worker`: usually an issue that does not exist, a deactivated Jira site, or credentials that Jira refuses. Fix it, then redrive the DLQ to its source queue. Messages for an issue that does not exist fail again, so delete them or let them expire after 14 days. |
| `pii-scan-dlq-visible` | A PII scan task failed three times. | Fix the cause in the logs of `pii-scan-worker`, then redrive the DLQ. |
| `pii-scan-worker-errors` | A run of the PII scan worker failed. | Check its logs. SQS retries the task. |

Redriving a notification stores it again, so one that was already read becomes unread. It reaches only browsers whose session is active at that moment; others see it when they load their notifications.

### The sessions table is unavailable

Access fails closed: no request passes while the session cannot be checked, so a longer outage stops the whole application. Users see a locked page with Retry, or the setup error when they open the application. Nobody is signed out for it, but idle deadlines keep running.

1. Look for `"reason":"SESSION_UNAVAILABLE"` in the Lambda logs. One or two in isolation are a failed request, which the user can repeat.
2. For repeated failures check the table `<project>-<stage>-sessions` for throttling, the Lambda's permissions on it, and the AWS Health status of DynamoDB.
3. Do not remove the session check to restore access.

## Session API contract

Shared by this repository and `db-accessor-ui`. All routes need a Cognito access token of the web client; the session ID is its `origin_jti` claim. Answers carry `Cache-Control: no-store`.

| Route | Success | Effect |
| --- | --- | --- |
| `POST /session` | 201 created, 200 already active | Starts the session of a login once. Never extends it. |
| `GET /session` | 200 | Reports the session. Never extends it. |
| `POST /session/activity` | 200 | Moves the idle deadline to 15 minutes from now, never backward. |
| `DELETE /session` | 204 | Ends the session for good, whatever state it was in. |

The first three answer with `{ sessionId, serverNow, idleExpiresAt, revision }`. Times are epoch milliseconds, and `revision` grows with every change.

Session routes and business routes refuse with these codes in the body's `code`:

| Status | Code | Meaning | UI |
| --- | --- | --- | --- |
| 401 | `SESSION_EXPIRED` | The idle deadline passed. | Signs out: inactivity |
| 401 | `SESSION_REVOKED` | The user signed out. | Signs out: signed out |
| 401 | `SESSION_REQUIRED` | The login has no session. | Signs out: session ended |
| 401 | `LOGIN_REQUIRED` | Only a new login can start a session, or the token is not a web-client access token. | Signs out: session ended |
| 401 | none | API Gateway refused the token itself. | Signs out: sign-in expired, unless the token had expired and can still be renewed |
| 503 | `SESSION_UNAVAILABLE` | The session could not be checked. | Keeps the session; the request failed |

A business route must not answer 401 for any other reason, because the UI takes it for the end of the login. Missing permissions are 403.

`POST /request/{id}/unredact` also answers 409 `GRANT_NOT_ACTIVE` when the record-access grant is pending, rejected, revoked, or expired. It says nothing about the session: the UI keeps the login and tells the user to create a new request.

`PUT /admin/revoke-request` answers the same 409 when there is no active grant to revoke. `POST /request/{id}/cancel`, `PUT /admin/approve-request` and `PUT /admin/reject-request` answer 409 `NOT_PENDING` when the request was decided or cancelled meanwhile.

`POST /request` and `GET /record/{id}` answer 403 `RULESET_REQUIRED` when no active ruleset scope covers the record. Neither looks the record up first, so the answer does not tell whether it exists. The UI tells the user to ask an administrator for a ruleset.

`POST /request` and `POST /admin/create-ruleset` answer 400 `INVALID_KEY` when a key does not fit its type in the table: digits for a number, standard Base64 for binary. Rulesets also get it for a prefix of a key that is not a string. The UI shows `message`, which says what to enter.
