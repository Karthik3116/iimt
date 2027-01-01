# Student startup benchmark

From the project root with server dependencies installed, run

    node server/load-local.js

This starts a temporary Express process on loopback. Each synthetic returning
student requests their profile, todos and section A timetable in parallel.
An open succeeds only when all three requests succeed. The test uses the
application's JWT verification, rate limiting, middleware and route handlers.
The database is stubbed and a synthetic 28-day workbook replaces Google.
The script does not accept an external target.

## Campus Wi-Fi limits

Google sign-in permits 200 distinct verified college Google accounts per public
IP in a rolling hour. Signing in again refreshes the existing account's slot.
The server returns HTTP 429 and a Retry-After header for a new account when all
slots are occupied. Existing sessions remain valid. Both Node deployments must
use the same MongoDB database and JWT secret to share this limit.

Each signed-in student gets 150 API requests per 15 minutes per Node process,
shared across their sessions. Anonymous requests retain the IP limit. A separate
guard blocks Google sign-in after 100 failed verifications per IP per hour on
that process. The student and failed-attempt counters reset on process restart.

Run `node --test server/studentLimits.test.js` for quota checks. Set
`MONGO_LIMIT_TEST_PORT` to a disposable local MongoDB port to include the
two-client admission test. It creates and removes its own temporary collection.

## Local reference run

All 200 returning students on one simulated IP completed all three requests
(600 successes, no HTTP 429 responses). The 95th percentile was 1,144 ms.
This exercise uses existing student sessions and excludes Google verification.

With separate simulated IPs, a warm timetable cache and fresh HTTP connections,
the final run produced these results. Each level includes three bursts.

| Simultaneous opens | Completed across bursts | Slowest burst p95 |
|---:|---:|---:|
| 5 | 15/15 | 34 ms |
| 10 | 30/30 | 49 ms |
| 25 | 75/75 | 126 ms |
| 50 | 150/150 | 244 ms |
| 75 | 225/225 | 351 ms |
| 100 | 300/300 | 518 ms |
| 150 | 450/450 | 664 ms |
| 200 | 600/600 | 876 ms |
| 300 | 900/900 | 1,328 ms |
| 400 | 1,200/1,200 | 1,755 ms |
| 500 | 1,500/1,500 | 1,526 ms |

The stop rule is any burst exceeding 2 seconds at the 95th percentile of
successful opens or fewer than 99% of opens completing across the three bursts.
Neither threshold was crossed in this run. The client and server share one
machine, so these results include
load-generator overhead and cannot be used as a Render capacity rating.

## Measuring deployment capacity

Use a separate staging API with matching compute, an isolated test database
with comparable data sizes and indexes, and a separate client host. Keep
production routing, scheduled jobs, mail, and real Google and OLT services out
of this environment. Use synthetic sessions and a simulated attendance relay.
Measure cold startup and cached traffic separately. Keep the shared-IP case
as a separate test of the campus experience.

Measure realistic sessions including reading time and navigation. Increase
concurrency in steps, holding each for five minutes. Record successful sessions,
HTTP 429 and 5xx counts, p95 latency, CPU, memory, database wait time and
load-generator saturation. Stop on a threshold miss. Repeat between the last
passing and first failing levels and verify the highest passing level over a
longer run. Report attendance separately because the relay has its own queue.
