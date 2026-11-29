# Increment 3 session-storage decision

**Approved and implemented on PR #33.** Keep one opaque random Porter session handle in a Secure, HttpOnly, SameSite=Strict, host-only cookie. Move the provider refresh credential to an encrypted durable session record. The implementation and rollout requirements are described below.

## Findings

At 40d32fb the server converts network exceptions, provider failures, missing refresh cookies and owner mismatches to the same 401. The client prompts after a failed renewal based on the original resource response. getUser also maps provider errors to an authentication failure. The request wrapper shares one renewal promise within an instance. The login dialog releases interaction ownership and can start pending replay before identity verification and the explicit post-login launch. A failure of that identity request can skip the launch entirely.

The new browser test starts two same-origin windows in one context and a separate context seeded with its cookies. Two subsequent cookie generations reach the sibling window. The separate context keeps its original generation and cannot see the sibling's local storage change. This models the install boundary using harmless markers. It does not measure iPhone suspension or exercise production credentials. WebKit documents the initial cookie copy and subsequent isolation. Supabase documents exceptions for reuse within the configured interval and for the active token's parent. An installation asleep for multiple rotations can outlast both exceptions.

[WebKit installation behavior](https://webkit.org/blog/14787/webkit-features-in-safari-17-2/) · [Supabase session lifecycle](https://supabase.com/docs/guides/auth/sessions)

The original incident remains unattributed. The investigation found successful upstream grants near the incident. A later read-only project-wide aggregate for November 27 22:00 through November 28 22:00 UTC counted 23 Auth log entries and 254 edge entries. Those counts cannot identify a Porter device or its renewal outcome. Device diagnostics and correlated Porter/proxy logs remain outstanding. The available project connector does not expose the management Auth configuration. Record the deployed JWT expiry, rotation flag, reuse interval, maximum duration, inactivity timeout and single-session restriction from a sanitized settings export before rollout. The 30-day refresh cookie in Porter source describes browser retention only.

## Architecture and trade-offs

A browser lock can serialize requests in one storage partition. A short-lived in-process promise keyed by refresh credential can coalesce simultaneous calls but cannot bring a copied cookie up to date after days or a process restart. An independently authenticated session per installation is a lower-infrastructure alternative with a credential-entry step for the new installation. The durable-handle design supports both install-time continuity and independently signed-in sessions.

Store a digest of a high-entropy handle, deployment owner, encrypted provider credentials, issued/expiry times, revision and revocation state in a server-only store. Review key provisioning, rotation, backups, expiry cleanup and storage access before deployment. Serialize refresh per session across processes with a bounded lease and a fenced revision check. Recheck expiry after acquiring the lease. Persist rotation before acknowledging waiters. On uncertain provider completion, retry within bounded policy using the last committed generation and provider recovery semantics. Surface uncertainty explicitly if recovery cannot be confirmed. Refresh responses need no new browser session cookie. Sign-out revokes the handle before clearing its cookie, and invalidates in-flight completions. A copied handle shares that revocation scope. Fresh sign-ins get independent handles. Preserve owner checks on every protected request and the existing origin checks.

During migration, accept a valid legacy cookie pair once, serialize exchange and retire the legacy cookies after successful issuance. Design the exchange to tolerate a lost response and repeated migration from a copied jar. A stale pre-migration credential already rejected by the provider may require one sign-in. Rollback must retain a handle-aware reader or require reauthentication for migrated sessions. Keep TripPackets, tickets, mutation queues and projection independent throughout.

## Outcome and handoff contract for review

Classify access expiry, renewing, authenticated, definitive rejection, signed out, dependency failure, transport failure/timeout and rate limiting separately. Treat unrecognized upstream failures conservatively. Only a definitive rejection requests credentials. Bound each renewal and caller wait separately. Honor Retry-After and avoid automatic repeat submission of an uncertain mutation.

Record one sign-in intent ID as soon as credentials are accepted. Resolve owner identity before executing protected work. Manual Sync during handoff joins that intent. Expose accepted, identity verified, sync started, completed and failed stages, including identity-stage failures and retry eligibility. Carry the intent ID to the Increment 1 sync attempt. An artifact failure terminates the sync intent while preserving the authenticated outcome. Increment 4 can consume the intent and its completion promise independently of the login UI.

Allowlist trigger, request and renewal UUIDs, coarse result, retry count, wait/join result, backoff, cookie-presence booleans and handoff stage. Retain bounded sanitized history and a separate latest state. Keep credentials, handle digests, owner identifiers and travel payloads out of auth telemetry.

## Physical iPhone acceptance after implementation

1. Sign in in Safari. Install to Home Screen. Verify both surfaces can open a verified ticket and identify the same permitted owner.
2. Leave the installation suspended across multiple access lifetimes while Safari continues using the Trip. Force-quit and reopen. Verify local first paint, advancing Journey and automatic renewal.
3. Repeat in airplane mode with a queued edit. Restore Wi-Fi, then switch to cellular during renewal. Check that temporary failures preserve the ticket and edit, and recovery requires no extra credential entry.
4. Trigger simultaneous syncs, lose a renewal response and retry. Compare intent and renewal IDs across contexts. Sign out during renewal, reopen both contexts and confirm the reviewed revocation scope.
5. Sign in while pending work exists, immediately tap Sync and inject one artifact failure in staging. Verify one handoff, retained authenticated identity and successful retry. Repeat with a different account and check owner isolation.

## Implementation and rollout

The approved implementation uses Node's built-in SQLite on the existing single VPS. Use Node 22.13+ with node:sqlite or Node 24. All web workers must use the same local database file and key. The checked-in web service creates a private StateDirectory. Before a separately approved rollout, install the revised unit, provision /etc/porter/session.env with root-only permissions, and run systemd daemon-reload. Supply PORTER_SESSION_KEY as 32 random bytes encoded in base64. Supply PORTER_LEGACY_MIGRATION_UNTIL as a fixed ISO UTC cutoff within 30 days of rollout for the upgrade window. Missing or elapsed cutoff disables legacy exchange. Only the web service needs the session key. Keep the database outside release directories and off network filesystems.

The handle expires after 30 days from issuance. Provider session policy can end it earlier. A definitive refresh rejection erases stored credentials. An uncertain refresh keeps the previous encrypted state available for the next request. SQLite leases last 20 seconds and writes compare the lease owner. Cookie rotation is limited to login, legacy exchange and logout. Separate sign-ins issue separate handles. The encrypted payload includes the access and refresh credentials, bound to the deployment owner and handle digest with AES-256-GCM. Each write uses a fresh nonce.

Protect any database backup and key separately. Restoring an older session database can restore revoked handles or obsolete provider generations. For disaster recovery, key loss, or key replacement, start with an empty session database and require a new login. Retain the Trip and artifact caches. A rollback to the older server requires login again for migrated sessions. Use a handle-aware build for continuity. No Supabase migration or access-token lifetime change is required.

Browser cookie writers wait up to five seconds for the same-origin Web Lock. Login, logout and renewal fetches each have a separate 20-second deadline. If a suspended context retains the lock, renewal can use the cookie-preserving handle-only endpoint. Legacy cookie migration, login and logout require the lock when Web Locks are available. A caller cancelling its own wait leaves shared renewal available to other callers.

An accepted login, completed logout or corresponding cross-context notification supersedes the prior sign-in intent. The client drops deferred adoption, fences outstanding renders and replay dispatch, and records a superseded handoff. Manual Sync joins only the current intent.
