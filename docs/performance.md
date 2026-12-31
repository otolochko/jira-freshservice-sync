# Performance

How Sync Hub behaves with 10,000, 100,000 and 1,000,000 linked pairs, how that was measured, and what it means for the
choice of a storage backend. The numbers are from one run on 2026-12-31 (application 3.0.0, commit `15c39ea`).

- [1. Summary](#1-summary)
- [2. Running the benchmark](#2-running-the-benchmark)
- [3. Method](#3-method)
- [4. Data set](#4-data-set)
- [5. Environment](#5-environment)
- [6. Results](#6-results)
- [7. What limits a large installation](#7-what-limits-a-large-installation)
- [8. What indexes alone change](#8-what-indexes-alone-change)
- [9. What this means for the storage backend](#9-what-this-means-for-the-storage-backend)
- [10. Limits of these numbers](#10-limits-of-these-numbers)

## 1. Summary

SQLite runs inside the server process, and every query blocks its event loop: HTTP requests, polling and all queue slots
wait until it returns. So the question for each operation is how long it blocks and how much memory it takes.

| Links | Verdict |
| ---: | --- |
| 10,000 | Works well. The longest regular block is 0.5 s (the daily sweep of a rule with 5,000 pairs). |
| 100,000 | Works, with pauses. Every open dashboard blocks the server for 1.4 s every 16 seconds, a rule with 50,000 pairs for 1.7 s per direction every 15 minutes and for 4.9 s once a day. |
| 1,000,000 | Not usable with the present code. One open Overview page asks for 26 s of work every 16 seconds, and the sweep of a rule with 500,000 pairs ends the server process: it runs out of memory. |

- **The sync path does not depend on the size.** Claiming and completing a job takes 0.7 ms, finding a pair 0.06 ms and
  queueing 100 changed records 1.6 ms, with 10,000 links as with 1,000,000, also with two million jobs waiting.
- **What grows are a few reads that go through all links, jobs or log entries**, and four places that load all links, or
  all links of a rule, into memory. Most of it is query shape, not a limit of SQLite: four indexes bring the health report
  at 1,000,000 links from 13 s to 0.08 s ([§8](#8-what-indexes-alone-change)).
- **The providers' request limits come first.** On the largest Freshservice plan without an add-on, the default 15-minute
  sweep can check at most 2,400 open pairs ([§7](#7-what-limits-a-large-installation)).

## 2. Running the benchmark

```bash
npm run bench                                        # build, then all cases with 10,000, 100,000 and 1,000,000 links
npm run bench -- --links 10000,100000                # smaller sizes only
npm run bench -- --links 100000 --only 'inbox|health'   # cases whose name matches a regular expression
npm run bench -- --only 'GET /api/inbox?view=groups'    # one case by its full name
npm run bench -- --reuse                             # keep the databases of an earlier run instead of creating them again
```

The full run takes about 30 minutes, 6 of them to create the databases, and needs 40 GB of free disk space;
10,000 and 100,000 links together take about 6 minutes. Databases and results go to `.artifacts/bench` (git-ignored) or
to `--dir`: `results-<start>.json` has every number (also the slowest sample and the time to open the database),
`results-<start>.md` the tables. Run it on an idle machine and never twice at the same time. No provider is contacted: the
connections point at `.invalid` hosts, and the poller gets stub clients.

`--reuse` creates databases older than 12 hours again, because some queries cover the last 24 hours. Leave it out after a change
of the schema or of the data set: opening a database applies the schema of the present code to it, new indexes included.

`npm test` runs every case once over 400 links (`scripts/bench.test.mjs`), so a change that breaks the benchmark fails CI.
It checks no timing.

| File | Content |
| --- | --- |
| `scripts/bench-seed.mjs` | Creates the databases |
| `scripts/bench-cases.mjs` | The cases and the sampling |
| `scripts/bench.mjs` | Command line, one process per case, report |

## 3. Method

- **The real code.** The cases call the compiled server code: `AppDatabase`, the API routes through Fastify's `inject`
  (authentication, validation and JSON included, no network) and `PollingService`. No query is copied into the benchmark.
- **One case at a time, each in its own process.** Peak memory and a crash belong to the case that caused them. A case that
  writes gets its own copy of the database.
- **Samples.** The first run of a case warms the caches and is not counted. Then it repeats for 3 seconds, at least 3
  and at most 300 times, or once when a run takes over 20 seconds. A case that changes what it measures (parking, sweeps,
  resync) runs once per copy, on up to three copies. The tables give the median, and in parentheses the 95th percentile,
  which is the slowest sample when there are fewer than 20.
- **Longest stall.** Polling is asynchronous, so its cases also report the longest time the event loop did not turn.
  Everything else is one synchronous block, as long as the case takes (`Overview open for 16 s` and `Queue page refresh`
  are several requests, each a block of its own).
- **Memory** is the peak resident size of the process (`VmHWM`). An idle process with an open database takes about 120 MB.

A second run with 10,000 and 100,000 links gave the same medians: the typical difference was 1%. The cases that write much
(parking, discovery, sweeps, resync) differed by up to 36%, because they wait for the disk; all others by at most 8%.

## 4. Data set

Everything but the dates is derived from the row number, so two runs create the same rows. The metadata of the links comes
from the server's own baseline builders. `ANALYZE` is not run, because the server never runs it.

| Per database | Rows |
| --- | --- |
| Rules | 10 enabled two-way rules on one Jira and one Freshservice connection; the largest owns half of the links |
| Links | 4.2 KB of metadata on average, most of it the description kept for both sides (300, 1,200 or 5,000 characters in the ratio 6:3:1); one fifth open, the rest closed; of about every 1,000 one misses a record, one needs a review and one has unfinished work |
| Comments, attachments | 3 and 0.5 per link |
| Log entries | 3 per link over 30 days, in 2 runs per link; 2% of the runs failed |
| Finished jobs | 20 per link, at most 300,000: the last 24 hours |
| Failed jobs | 1 per 100 links |
| Waiting jobs, `steady` | 205, a normal hour |
| Waiting jobs, `backlog` | Two more per link, as the daily sweep of all pairs queues them |

| Links | Database, steady | Database, backlog |
| ---: | ---: | ---: |
| 10,000 | 187 MB | 197 MB |
| 100,000 | 918 MB | 1,026 MB |
| 1,000,000 | 7,680 MB | 8,768 MB |

The sandbox links, whose descriptions are short, have 2.4 KB of metadata on average.

## 5. Environment

| | |
| --- | --- |
| Processor | 11th Gen Intel(R) Core(TM) i5-1135G7 @ 2.40GHz, 8 logical cores |
| Memory | 31 GB |
| Operating system | Linux 7.0.0-56-generic, ext4 on NVMe |
| Node.js | v22.24.0, heap limit 4,144 MB |
| SQLite | 3.54.1 (better-sqlite3 13.2.0) |

A laptop on mains power, otherwise idle, with the whole database in the file cache of the operating system. Section 6.5 shows
what happens when it does not fit.

## 6. Results

Milliseconds unless noted: median (95th percentile). *Backlog* marks the cases on the database with the waiting sweep.

### 6.1 Queue

| Case | 10,000 | 100,000 | 1,000,000 |
| --- | ---: | ---: | ---: |
| claim and complete one job | 0.73 (0.89) | 0.74 (0.96) | 0.72 (0.86) |
| claim and complete one job (backlog) | 0.73 (1.1) | 0.74 (1.0) | 0.74 (0.98) |
| idle claim (nothing due) | 0.08 (0.10) | 0.08 (0.10) | 0.08 (0.09) |
| queue a discovery page of 100 new records | 1.5 (17) | 1.6 (17) | 1.5 (40) |
| queue a sweep page of 250 waiting records | 1.1 (1.3) | 1.1 (1.3) | 1.2 (1.9) |
| rate limit parks the waiting jobs | 147 (151) | 1,410 (1,450) | 20,798 (20,798) |
| Queue page refresh | 119 (122) | 194 (207) | 266 (272) |

The samples above 10 ms while queueing are checkpoints of the write-ahead log: with automatic checkpoints off there were none.

### 6.2 Inbox and dashboard

| Case | 10,000 | 100,000 | 1,000,000 |
| --- | ---: | ---: | ---: |
| `GET /api/health/details` | 195 (197) | 1,380 (1,385) | 12,923 (12,966) |
| `GET /api/health/details` (backlog) | 200 (202) | 1,470 (1,486) | 13,788 (13,797) |
| `GET /api/inbox` | 203 (214) | 1,386 (1,390) | 12,946 (12,947) |
| `GET /api/inbox?view=groups` | 199 (203) | 1,398 (1,400) | 13,098 (13,109) |

| Case | 10,000 | 100,000 | 1,000,000 |
| --- | ---: | ---: | ---: |
| `GET /api/stats` | 1.0 (1.3) | 12 (13) | 116 (120) |
| `GET /api/stats` (backlog) | 1.6 (1.8) | 19 (20) | 189 (197) |
| `GET /api/integrations` | 1.2 (1.5) | 4.9 (5.5) | 48 (50) |
| `GET /api/integrations` (backlog) | 14 (15) | 152 (156) | 1,600 (1,608) |
| `GET /api/stats/daily?days=14` | 20 (21) | 268 (271) | 3,273 (3,290) |
| `GET /api/stats/queue-hourly` | 103 (108) | 172 (186) | 168 (174) |
| `GET /api/logs/runs?limit=5` | 2.4 (3.2) | 2.3 (3.2) | 2.3 (3.1) |
| log search, text without a match | 7.4 (8.3) | 27 (28) | 27 (28) |
| `GET /api/metrics` | 66 (68) | 108 (111) | 218 (222) |
| Overview open for 16 s | 297 (303) | 2,530 (2,542) | 26,476 (26,476) |

`Overview open for 16 s` is what one open Overview page requests in that time: four times the statistics, the daily
statistics and the recent activity, once the health report and the rules. Its share of the event loop is 2% with 10,000
links, 16% with 100,000 and 165% with 1,000,000. On every other page a visible dashboard still requests the statistics every 4
seconds and the health report every 16.

### 6.3 Link searches

| Case | 10,000 | 100,000 | 1,000,000 |
| --- | ---: | ---: | ---: |
| `GET /api/links` first page | 12 (13) | 79 (83) | 760 (760) |
| `GET /api/links` deep page | 118 (123) | 2,228 (2,268) | 32,092 (32,092) |
| `GET /api/links` one rule | 8.3 (9.1) | 59 (61) | 556 (560) |
| link search, exact key | 8.1 (9.0) | 68 (70) | 645 (649) |
| link search, ticket number | 15 (16) | 133 (137) | 1,253 (1,255) |
| link search, no match | 7.4 (8.1) | 65 (110) | 625 (634) |
| `GET /api/links` needs attention | 156 (190) | 2,197 (2,198) | out of memory |
| link lookup by key and by ticket | 0.06 (0.11) | 0.06 (0.11) | 0.06 (0.11) |

### 6.4 Polling, sweep and resync

| Case | 10,000 | longest stall | 100,000 | longest stall | 1,000,000 | longest stall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| polling pass, no changes | 9.3 (20) | 13 | 9.3 (21) | 18 | 9.3 (20) | 21 |
| discovery of 1,000 changed tickets | 99 (111) | 32 | 153 (160) | 77 | 101 (1,461) | 704 |
| sweep of the largest rule, active pairs | 310 (366) | 167 | 3,249 (3,250) | 1,693 | out of memory | out of memory |
| sweep of the largest rule, all pairs | 781 (977) | 498 | 9,731 (9,807) | 4,941 | out of memory | out of memory |
| resync of the largest rule | 235 (235) | 235 | 1,751 (1,756) | 1,751 | out of memory | out of memory |

The largest rule has 5,000, 50,000 and 500,000 pairs. A sweep covers both directions, one after the other, and each direction is
one block. So is the resync. Provider time is not included.

A sweep queues 250 pairs per transaction, and checkpoints of the write-ahead log between them take most of its time. Queueing
50,000 pairs in one direction took 2.1 to 4.2 s in repeated runs, because each checkpoint waits for the disk, but always 0.7 to
0.9 s without checkpoints or in one transaction. Reading the links before that takes another 0.7 to 0.9 s.

### 6.5 Memory

Peak resident memory in MB. All other cases stay between 118 and 210 MB at every size.

| Case | 10,000 | 100,000 | 1,000,000 |
| --- | ---: | ---: | ---: |
| `GET /api/links` needs attention | 590 | 2,073 | out of memory |
| sweep of the largest rule, active pairs | 213 | 1,060 | out of memory |
| sweep of the largest rule, all pairs | 221 | 1,072 | out of memory |
| resync of the largest rule | 181 | 599 | out of memory |

The links of a rule take about 10 KB each while they are loaded; the peak above that depends on when Node.js frees memory. The
process ends with "heap out of memory" at the heap limit of Node.js, 4,144 MB here. On a host with less memory the limit is
lower: with 560 MB the *Needs attention* filter fails at 100,000 links, while the sweep and the resync of 50,000 pairs still
work.

When the file does not fit into memory, reads that go through a table wait for the disk. The same 1,000,000 links with 2 GB
for the process and its file cache, on an NVMe disk:

| Case | File in memory | 2 GB |
| --- | ---: | ---: |
| claim and complete one job | 0.72 | 0.71 |
| `GET /api/health/details` | 12,923 | 17,009 |
| `GET /api/stats` | 116 | 117 |
| `GET /api/stats/daily?days=14` | 3,273 | 3,506 |
| `GET /api/links` first page | 760 | 13,832 |

The daily statistics read 1.3 GB of log entries and their indexes, which just fits: two of six runs took 15 and 17 s instead.

```bash
dd if=.artifacts/bench/links-1000000-steady.db iflag=nocache count=0    # drop the file from the cache
systemd-run --user --scope -p MemoryMax=2G -p MemorySwapMax=0 node scripts/bench.mjs --reuse --links 1000000 --only 'stats$|daily|details$|first page|one job$'
```

## 7. What limits a large installation

**Provider requests.** Checking an unchanged pair of a two-way rule reads its ticket at least once, and with comments its
conversations as well. Freshservice [allows](https://api.freshservice.com/) 50, 80, 140 or 160 ticket reads a
minute, depending on the plan (300 or 600 with an add-on), below the overall limit of 100 to 500 requests. At 160 a minute, with
nothing else reading tickets, a sweep takes at least:

| Links | Sweep of the open fifth (every 15 minutes by default) | Sweep of all pairs (once a day by default) |
| ---: | ---: | ---: |
| 10,000 | 13 minutes | 1 hour |
| 100,000 | 2.1 hours | 10 hours |
| 1,000,000 | 21 hours | 4.3 days |

A sweep that is not finished when the next one starts does no harm (waiting jobs are not queued twice), but the queue never
empties, and changes that only a sweep finds arrive later than the interval says. The queue itself could claim more than
1,000 jobs a second.

**Reads and memory in the server:**

| What | Why | Where |
| --- | --- | --- |
| Health report, Inbox | Search the metadata text of every link for two flags | `listFlaggedSyncLinks` |
| Health report, Inbox, metrics | Group every queue job by status and type | `getQueueJobGroups` |
| *Needs attention* filter | Reads and parses every link before it takes one page | `listSyncLinks` with `filter` |
| Sweep, resync, saving a rule | Read and parse every link of the rule at once, the sweep of the open pairs too. A sweep that ends the process is still due after the restart | `getSyncLinksByIntegration` |
| HTTP 429 with a large backlog | One statement moves every waiting job of the site; each new 429 moves them again | `parkQueueJobsForConnections` |
| Daily statistics (Overview, every 4 seconds) | Count 14 days of log entries again each time | `getDailyStats` |
| Synced issues | Sort all links for each page; a late page also carries the full rows it skips | `listSyncLinks` |
| Rules list with a large backlog | Reads the rule of every waiting and failed job from its JSON payload | `countWorkByIntegration` |

Saving a rule was not measured; it reads the links like the resync does (`SyncEngine.initializeMappingSignatures`).

## 8. What indexes alone change

The same code on a copy with four more indexes. They are an experiment, not part of the schema:

```sql
CREATE INDEX whatif_links_recent ON sync_links(last_synced_at IS NULL, last_synced_at DESC, id);
CREATE INDEX whatif_links_rule_recent ON sync_links(integration_id, last_synced_at IS NULL, last_synced_at DESC, id);
CREATE INDEX whatif_links_flagged ON sync_links(id)
  WHERE instr(metadata, '"missingRemote"') > 0 OR instr(metadata, '"creationRecoveryNeedsReview"') > 0;
CREATE INDEX whatif_queue_groups ON queue_jobs(status, type);
```

| Case | 100,000 now | with indexes | 1,000,000 now | with indexes |
| --- | ---: | ---: | ---: | ---: |
| `GET /api/links` first page | 79 | 2.1 | 760 | 7.7 |
| `GET /api/links` deep page | 2,228 | 3.5 | 32,092 | 22 |
| `GET /api/links` one rule | 59 | 2.4 | 556 | 15 |
| `GET /api/links` needs attention | 2,197 | 1,702 | out of memory | out of memory |
| `GET /api/health/details` | 1,380 | 23 | 12,923 | 79 |
| `GET /api/inbox` | 1,386 | 26 | 12,946 | 91 |
| `GET /api/metrics` | 108 | 29 | 218 | 139 |
| Overview open for 16 s | 2,530 | 1,176 | 26,476 | 13,999 |

What is left of the Overview is the daily statistics. Creating the four indexes took 17 s at 1,000,000 links. What they cost
on every write was not measured.

## 9. What this means for the storage backend

Input for the decision on a PostgreSQL backend (JFSHD-131):

- **Size alone is no reason to change the storage now.** The part that must keep up with the sync does so at every size
  measured, and the providers allow far fewer jobs than the queue can handle.
- **The slow reads should be fixed first, whatever the storage.** PostgreSQL would run the same scans, and the reads that load
  all links would fill the memory of the server just the same. An asynchronous driver would keep the event loop free during a
  slow query. That is a real difference, but a slow query then is still slow for its caller. This point is reasoning, not a
  measurement: no other database was benchmarked.
- **Several server replicas, high availability and tenants remain reasons for a shared database.** This benchmark says nothing
  about them, and the database is only half of that work: Sync Hub allows one server process per database because the pair locks,
  the rate-limit pauses, the polling scheduler and the startup recovery live in the process. They would have to move out as well.

The order suggested by the numbers: the indexes for the flags and the links list, cached daily statistics, then the
reads of whole rules and the *Needs attention* filter in pages with only the columns they need, and parking without moving
every job. Measure again after each.

## 10. Limits of these numbers

- One laptop and freshly written files. Compare the sizes with each other rather than the milliseconds with another machine; a
  virtual server with slow storage loses more than this one when the file does not fit into memory.
- One request at a time, without a network or a browser. Sync jobs with real provider traffic, several dashboards and debug
  traces compete for the same event loop.
- The data set is a model. Longer descriptions make every read of whole links slower and larger; other shares of open pairs and
  other log volumes shift the results.
- Not measured: backups, the hourly retention purge, historical migration, rule saves, the size of the debug trace file.
