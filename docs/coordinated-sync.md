# Coordinated synchronization

The previous startup, reconnect, manual, sign-in and replay paths could each launch a refresh. Replay often followed a successful packet and two save paths could mark a directly fetched packet usable. Increment 4 routes Trip work through one coordinator and removes both direct writes. Increment 3 still owns cookies, renewal coordination and the sign-in identity transition. The original production incident remains unattributed. The earlier WebKit parking restart failure remains a physical-device acceptance case.

## Execution and status

Startup reads and projects the selected local packet before remote work starts. The coordinator joins equivalent requests and aborts obsolete reads when scope changes. Manual sync, a selection or a pending mutation requests work immediately. A mutation arriving during a flight requests a follow-up pass. Sign-in hands off its tracked intent. Foreground, restored pages, recovery and connectivity signals consult the five-minute freshness window. A visible online instance can retry a transient failure after five and thirty seconds. A 429 defaults to five minutes. Definitive rejection suppresses automatic recovery for that scope. There is no periodic background timer.

Eligible writes use the existing serialized replayer before packet retrieval. Protected reads authenticate at the server. Pending writes additionally verify identity. Packet validation checks Trip, perspective and projection inputs. Required artifacts download serially, with a 30-second packet budget and 45 seconds per artifact. A matching verified local version or checksum avoids the download. Optional and external access retain their existing Door behavior.

Each attempt reserves a per-Trip ticket before retrieval. Reservation only allocates a sequence number. IndexedDB compares that sequence with the highest committed ticket for the Trip and advances the watermark atomically with the verified candidate. A failed, cancelled or abandoned reservation cannot veto another verified result. Tombstones and the live identity/selection guard still take precedence. Packet, bytes, selection and verification time commit together. Earlier verified bytes are archived on replacement for other cached perspectives. The interaction owner can defer visual adoption. On release the client reads the currently committed packet and reapplies local overlays. Journey continues projecting from its own clock.

Sync details shows connectivity, packet age, last verification time, pending changes and current failure or adoption state. Diagnostics keeps the last twenty attempt records with trigger, scope, start and finish, typed failures, request correlations, artifact counts, commit time and adoption outcome. History persistence is best effort.

## Cost, compatibility and rollback

The production JavaScript bundle measured about 74 kB gzip versus 72.12 kB on Increment 3. An unchanged verified ticket costs zero artifact requests. Preparation looks up each required ticket by its cache key and checks a previous generation if needed. Changed generations consume additional storage until Trip deletion. Device latency and storage pressure need staging measurements. The existing IndexedDB version, packet format and server infrastructure remain compatible. An older client can read the canonical artifact and packet but cannot enforce the new commit fence. Close older contexts when rolling back. Keep the deterministic operational Knowledge create handler while queued upgraded writes remain. Older ambiguous creates carrying an error are retained for review.

## Increment 5 physical iPhone checklist

1. Upgrade with a verified ticket and queued edit. Cold-open in airplane mode. Check Journey time, ticket presentation and retained edits.
2. Restore cellular after five minutes. Tap Sync while the automatic attempt runs. Check one packet request and reuse of unchanged tickets.
3. Suspend and restore Safari and the installed PWA during renewal and during an artifact download. Switch Wi-Fi to cellular. Verify bounded recovery and the previous ticket on failure.
4. Hold Door or an unsaved editor open across commit. Confirm its contents and scroll position. Close it and check adoption, pending overlays and the verified timestamp.
5. Clear parking offline, force-quit, reopen twice and reconnect. Confirm ordered replay, one capture and a cleared current state.
6. Switch perspectives or sign out during preparation. Delete a test Trip in a second context. Confirm the obsolete work cannot replace the selected view or resurrect the Trip.


## Scheduling restrictions

Manual Sync and local edits may override ordinary freshness and transient backoff. A definitive authentication rejection pauses automatic attempts until authentication recovers. A 429 has precedence over all synchronization triggers. The device stores the latest absolute Retry-After deadline in its existing IndexedDB settings store (atomic maximum across writers). Each protected fetch checks it before dispatch, including identity, mutation and renewal requests. Local projection, editing and queue persistence continue. The coarse limit covers Porter’s protected API in one browser storage partition. Separate PWA partitions and requests already dispatched can each encounter their own 429. Login and explicit sign-out remain independent.

Delay-seconds and HTTP dates are supported. Malformed or absent headers use five minutes. One timer retains the latest requested scope and wakes only while eligible; foreground or connectivity restoration reevaluates after suspension. Long deadlines use bounded timer segments. After the second retry fails, the sequence is exhausted. Lifecycle signals and queued edits cannot restart it. Sync details exposes the deadline. Startup and selection may open local data during a restriction; their network boundary observes the shared limit.

The new watermark uses an additional settings key per Trip, and rate limiting uses one timestamp per partition. The network-boundary check adds one local settings read per protected fetch. Neither change adds remote calls or requires a schema migration. Previously reserved sequence numbers remain monotonic on upgrade. Mixed-version windows cannot provide the new guarantees until updated.


## Recovery sequence ownership

One coordinator owns one sequence per selected Trip, perspective, view and authentication generation in this running page. The initial execution has ordinal zero. A transient failure advances the next ordinal, with at most two retries. Both timer callbacks and incoming intents use the same next ordinal. Joining a running attempt returns its promise. Deferred mutations stay in the durable queue. An edit arriving during a successful attempt can request a follow-up pass. After failure it shares the remaining recovery budget.

One timer belongs to that sequence. Replacement, navigation or authentication invalidation cancels it. Suspension or loss of connectivity leaves its next ordinal available to the next eligible wake. After exhaustion even expiry of Retry-After, an online event, session recovery, new mutations or repeated foreground notifications cannot arm a timer for that scope. Sync details offers manual Sync. Manual Sync or the explicit Retry button starts a fresh bounded sequence; repeated taps during an active request join it. A different selection, a newly accepted login or a new page lifetime also owns a new sequence. Successful completion ends recovery and restores normal freshness handling. The budget is in memory; the shared server deadline and mutation queue survive reload. Every protected fetch continues checking that deadline even in a newly opened context.
