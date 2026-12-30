# db-accessor

db-accessor controls temporary access to database records. These terms describe its browser access boundary and record-access permissions.

## Language

### Browser access

**Browser login session**:
One completed application login, including a silent SSO re-entry, shared by every tab of the browser profile that uses it. Separate browser profiles, browsers, and devices have separate browser login sessions.
_Avoid_: User session, account session, tab session

**Idle deadline**:
The server-recorded moment at which a browser login session expires unless qualifying activity is accepted first. Only the backend moves it, and only forward.
_Avoid_: Local timer, token expiry

**Qualifying activity**:
A keydown, click, or tap inside the application window, or Continue on the expiry warning, that the backend accepts while the browser login session is still active. API requests, background work, incoming notifications, and authentication maintenance are never qualifying activity on their own.
_Avoid_: Any traffic, heartbeat, API activity

**Expiry warning**:
The notice shown during the final two minutes before the idle deadline, with a live countdown and a Continue action.
_Avoid_: Timeout popup, idle modal

**Timeout logout**:
The end of a browser login session because the backend confirmed its idle deadline has passed.
_Avoid_: Auto-logout, session kill

**Explicit logout**:
The end of a browser login session because the user chose to sign out, regardless of its idle deadline.
_Avoid_: Sign-off, local logout

**Login expiry**:
The end of a browser login session because its login reached the 12-hour maximum and can no longer renew authentication, regardless of qualifying activity.
_Avoid_: Timeout logout, token expiry

**Locked tab**:
A tab that cannot confirm whether its browser login session is still active, so it withholds protected content and use until the backend answers, without ending the session for other tabs.
_Avoid_: Grace period, suspended session

### Record access

**Record-access grant**:
Permission to access records within an approved scope for its own validity period. Qualifying activity extends a browser login session, never a record-access grant.
_Avoid_: Login permission, session extension

**Cancelled request**:
A request that its requester withdrew while it was pending. It never gave access.
_Avoid_: Deleted request, withdrawn grant

**Revoked grant**:
A record-access grant that an administrator ended before it expired, with a comment for the requester. The approval stays recorded.
_Avoid_: Rejected grant, cancelled grant

**Ruleset scope**:
The keys a ruleset applies to: one partition key or a prefix of it, optionally narrowed by a sort key or its prefix. Only string keys have prefixes. An empty partition key prefix covers the whole table.
_Avoid_: Ruleset filter, ruleset target

**Reduced key**:
The one spelling of a record key, by its type in the table: `5` for the number entered as `05` or `5.0`. Requests and ruleset scopes hold only reduced keys, so that every spelling gets the same redaction.
_Avoid_: Normalized key, canonical key

**Covered record**:
A record that at least one active ruleset scope matches, even one without rules. Only covered records can be requested and returned.
_Avoid_: Configured record, protected record

**Unredact request**:
A requester's request to see named redacted paths of a record, within an active record-access grant. It never extends the grant.
_Avoid_: Unmask request

**Audit entry**:
The permanent note that a user read a record under a record-access grant, without field values. Every read leaves one, also when the record does not exist.
_Avoid_: Access log line, audit event

**Audit log**:
All audit entries, readable by administrators.
_Avoid_: Access history, activity log
