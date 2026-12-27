# Student startup benchmark

From the project root with server dependencies installed, run

    node server/load-local.js

This starts a temporary Express process on loopback. Each synthetic returning
student requests their profile, todos and section A timetable in parallel.
An open succeeds only when all three requests succeed. The test uses the
application's JWT verification, rate limiting, middleware and route handlers.
The database is stubbed and a synthetic 28-day workbook replaces Google.
The script does not accept an external target.

## Local reference run

With a fresh shared IP quota, 50 of 51 simultaneous opens completed.
Three requests returned HTTP 429. Other API activity consumes the same
150-request quota per 15 minutes, so fewer users may complete on campus Wi-Fi.

With separate simulated IPs, a warm timetable cache and fresh HTTP connections,
the final run produced these results. Each level includes three bursts.

| Simultaneous opens | Completed across bursts | Slowest burst p95 |
|---:|---:|---:|
| 5 | 15/15 | 38 ms |
| 10 | 30/30 | 58 ms |
| 25 | 75/75 | 124 ms |
| 50 | 150/150 | 235 ms |
| 75 | 225/225 | 316 ms |
| 100 | 300/300 | 463 ms |
| 150 | 450/450 | 577 ms |
| 200 | 600/600 | 779 ms |
| 300 | 900/900 | 1,088 ms |
| 400 | 1,200/1,200 | 1,853 ms |
| 500 | 1,500/1,500 | 2,239 ms |

The stop rule is any burst exceeding 2 seconds at the 95th percentile of
successful opens or fewer than 99% of opens completing across the three bursts.
The first miss was latency. The server did not crash. Earlier exploratory runs
that reused connections had inconsistent transport failures at 75 and 300
opens. The client and server share one machine, so these results include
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
longer run. Report attendance separately because the relay serializes fetches.
