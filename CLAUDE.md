# Repository Guide

## Scope and navigation

Work from the repository root unless noted. Backend services and application CDK belong here. Siblings `db-accessor-ui` and `db-accessor-infra` own the UI and shared edge/DNS/certificates/frontend hosting.

- `src/functions/<snake_case>/main.ts`: Lambda entrypoints; colocated schemas and tests.
- `src/shared/`: contracts, key helpers, authentication, path grammar, and AWS utilities.
- Browser login sessions: `src/shared/session-policy.ts` (pure rules), `session-store.ts` (DynamoDB; reads are retried, writes never), `session-service.ts`, `session-http.ts` (shared claims, coded errors, logs without tokens or session IDs), and `session-guard.ts` (`withSession`, the check in front of every business REST handler). `websocket_authorizer` and `websocket_connect` check the session through `session-http.ts`, and `request_status_notification_worker` checks it through the service before every send. Tests inject a clock and `src/shared/testing/in-memory-session-store.ts`.
- `infra/lib/`: `stack.ts` assembles resources; `lambda-functions.ts` wires Lambdas/env/IAM; `rest-api.ts` builds REST methods from the CDK-free route table `src/shared/rest-routes.ts` (add routes there); `dynamodb-tables.ts` and `messaging.ts` define storage/queues.
- `infra/lib/lambda-factory.ts`: maps kebab-case function names to snake_case folders and bundles `lambdaHandler` exports.
- `GLOSSARY.md`: domain terms (browser login session, idle deadline, qualifying activity, record-access grant, …). Use them and avoid the listed alternatives.
- `docs/operations.md`: release order and rollback limits, alarms and what to do about them, and the session API contract shared with the UI. Update it when any of them changes; new alarms go in `infra/lib/operational-alarms.ts`.
- `docs/adr/`: accepted architecture decisions; follow them rather than re-deciding. Feature specs and tickets live in GitHub Issues (see Agent skills); a spec does not authorize implementation on its own.

## Verification

Root and `infra/` have separate npm packages/lockfiles. Install dependencies with `npm ci` where needed; Lambda bundling also needs root dependencies.

| Check | Repository root | From `infra/` |
| --- | --- | --- |
| Type-check | `npm run compile` | `npm run build` |
| Unit tests | `npm run unit` | `npm test` |
| Focused tests | `npx jest src/functions/<folder> --runInBand` | `npx jest test/<file>.test.ts --runInBand` |
| Lint | `npm run lint` (includes infra TypeScript) | — |
| Synthesize | — | `npm run synth` |

- Root `npm test` combines compile and unit tests, excluding infra. Both TypeScript builds use `noEmit`; CDK bundles Lambdas.
- Synth requires `STAGE=dev|prod` and `infra/config/<stage>/idp/saml-metadata.xml`. PowerShell, from `infra/`: `$env:STAGE='dev'; npm run synth`.
- Start with affected tests; shared behavior changes need root test/lint, CDK changes also need infra build/test/synth. Documentation-only edits need diff/content checks.

## Code conventions

- Use `LambdaHandler`, constructor injection, and `export const lambdaHandler = handlerInstance.handle.bind(handlerInstance)`.
- Business REST handlers (route policy `session`) export `withSession(handlerInstance.handle.bind(handlerInstance))` instead. `rest-routes.test.ts` fails for an unwrapped one, and `lambda-functions.ts` gives each its sessions-table read access and environment from the route table. The guard answers an uncaught exception with a generic 500 and logs its name and stack frames, not its message, which can quote record keys or form data.
- HTTP handlers use colocated Joi `request-schema.ts` and shared `APIResponse.success/error`; validation failures return `400, 'Invalid request'`. Internal Lambda/SQS handlers follow their event contracts.
- Admin handlers enforce shared `isAdmin` even with API authorization. They refuse non-administrators with 403: the UI takes a 401 without a session code for the end of the login. Use shared `toAppUsername`; `USERNAME_PREFIX` must be defined (empty is valid).
- Use `interface` for implemented behavior contracts and `type` for DTOs/value objects. Keep LF line endings and existing formatting.
- Prefer `Boolean(value)` over `!!value` when converting values to booleans.
- Write evergreen comments: what the code alone cannot tell a future reader (intent, constraints, non-obvious reasons). Put the history of a change (an earlier bug, a rejected alternative, a decision reached in conversation) in the commit message or PR description.

## Data and access boundaries

- Reuse `src/shared/ruleset.ts`, `configured-table.ts`, and `pii-scan.ts` key helpers/contracts. Grant attributes are lowercase (`pk`, `sk`, `gsiPendingPk`, `gsiAllPk`); key formats live in `create_request/main.ts`.
- `src/shared/grant-policy.ts` is the only definition of an active record-access grant. Use it instead of comparing statuses, approval times, or durations in a handler.
- `resolveCoverage` in `src/shared/ruleset.ts` is the only definition of a covered record. `create_request` and `get_record` load the snapshot with `src/shared/active-rulesets.ts` and refuse uncovered records with 403 `RULESET_REQUIRED` before looking them up. `create_request` describes the target table first, for the types of its keys, which does not tell whether the record exists. A failed ruleset read must fail the request.
- `src/shared/table-keys.ts` is the only place that knows key types. Scopes match on the text of a key, so every key of a request or a ruleset scope is reduced there to its one spelling before it is matched or stored; otherwise `5.0` would avoid the redaction for `5`. `targetPk` and `targetSk` hold that text everywhere, and only calls to the target table use the typed key. Prefix scopes are for string keys.
- `src/shared/audit-entry.ts` is the only place that knows the attributes and index keys of an audit entry. `get_record` stores one for every read, also of a record that does not exist, before it answers; when that fails, the request fails. Entries hold paths, never field values, and are never changed: writes are conditional, and Lambdas get no update or delete access to the table. `admin_get_audit_log/audit-reader.ts` lists them; its cursors are valid only with the same filters.
- Removing a ruleset scope can block records or stop redacting paths, depending on the table's other scopes. `admin_delete_ruleset` therefore refuses with 409 unless the snapshot's `updatedAt` is the one the administrator saw, so every write that changes a scope must also set it.
- `get_record` resolves active ruleset scopes and unredact paths before redaction. Detector/redactor share `src/shared/path-pattern.ts` (`*`, `[]`, `[i]`, no `$` prefix); preserve compatibility.
- Shared `getStsSession` caches cross-account `DbAccessorAppRole` credentials. Scanning requires target-role `dynamodb:Scan` permission.
- STS role assumption always uses `eu-central-1`; DynamoDB clients still use the requested target region. `/accounts.regionsByAccount` lists enabled regions using each allowed account's role and requires target-role `ec2:DescribeRegions` on `*`. SSM supplies display names only.

## PII detection and suggestions

- Private synchronous `pii_detector`: pure `PiiDetectionEngine` coordinates `detectors/` classes owning aliases/validators. Keep AWS/scanning/persistence outside the engine. Contracts: `src/shared/pii-detection.ts`; envelope limits: `pii_detector/request-validator.ts`.
- Flow: enable API or daily dispatcher → FIFO SQS → `pii_scan_worker` → synchronous detector → latest suggestion snapshot. Configured tables opt in through the sparse `gsiPiiDetection` index; suggestions require manual ruleset creation and key-scope selection.
- Admin routes: `PUT /admin/configured-tables/pii-detection` and `GET /admin/configured-tables/pii-suggestions`. Scan/task/state contracts are in `src/shared/pii-scan.ts`; queue publication is in `pii-scan-task-publisher.ts`.
- Worker modules: `dynamodb-sampler.ts`, `observation-flattener.ts`, `pii-detector-client.ts`, `suggestion-aggregator.ts`; read their constants for budgets/batching. Sampling is bounded/approximate; injected randomness defaults to `Math.random`. Retries are not reproducible.
- Flatten low-level DynamoDB values; numeric sentinels preserve path-only classification without precision loss. Normalize arrays/sets to `[]`; skip unrepresentable keys/oversized observations. Suggestion paths obey the shorter ruleset path limit.
- Sample values are permitted only in memory and synchronous detector payloads. Do not put them or target record key values in SQS tasks, logs, persisted suggestions, or admin responses. Persist paths, entity types, evidence, counts, and scan metadata; count support once per sampled record.

## Workflow

- Keep changes focused and preserve unrelated work. Add focused regression coverage for shared path/key logic and request or scan state transitions.
- Do not commit, tag, deploy, or open PRs unless explicitly requested. Use conventional commit types `feat`, `fix`, `refactor`, or `chore`; CI infers semver labels from them.
- Use the PR description format below.
- Maintain this guide for durable command/convention changes. Prefer source pointers; omit task logs, test counts, and temporary workarounds. Mention updates in the final summary.

## Pull request descriptions

Use these three sections, in this order, for every PR. Keep descriptions concise and describe the final change for a reviewer who has not seen the conversation. Include a relevant architecture diagram in Summary when expanding the architecture. Report only checks actually performed; use "None" in Deployment notes when no additional steps are needed.

```markdown
## Summary

- Describe the change and its purpose, including user-visible behavior where applicable.
- Include relevant behavior or implementation decisions.

## Verification

- List checks performed and their results.
- State any relevant behavior that wasn't verified.

## Deployment notes

- List prerequisites, migrations, or configuration changes.
- Write "None" when no additional steps are needed.
```

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues for `apolgesek/db-accessor` via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` plus `docs/adr/`. See `docs/agents/domain.md`.

### Specs

A spec's "Implementation Decisions" must let a reader who has not seen the conversation understand the building blocks:

- Module map: each new or changed module's responsibility, public interface, and dependencies.
- Data schema: stored records, keys, and the conditions that guard writes.
- API contracts: routes or events, payloads, and error cases with their codes.
- Key interaction sequences, step by step, including failure and concurrency paths.
- A component diagram, plus sequence diagrams where an interaction spans more than two modules.

Describe modules by name and responsibility, not file paths. Include a state machine, type shape, or schema snippet when it states a decision more precisely than prose.
