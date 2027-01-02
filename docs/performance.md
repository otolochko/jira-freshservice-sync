# Performance

How Sync Hub behaves with 10,000, 100,000 and 1,000,000 linked pairs, how that was measured, and what it means for the
choice of a storage backend. The numbers are from one run on 2027-01-02 (application 3.1.0, commit `d726a2a` with the pages of
JFSHD-227). The sweeps and the resync were measured again on the same day ([§6.4](#64-polling-sweep-and-resync)).
[§8](#8-what-was-made-faster) compares the numbers with earlier versions.

- [1. Summary](#1-summary)
- [2. Running the benchmark](#2-running-the-benchmark)
- [3. Method](#3-method)
- [4. Data set](#4-data-set)
- [5. Environment](#5-environment)
- [6. Results](#6-results)
- [7. What limits a large installation](#7-what-limits-a-large-installation)
- [8. What was made faster](#8-what-was-made-faster)
- [9. What this means for the storage backend](#9-what-this-means-for-the-storage-backend)
- [10. Limits of these numbers](#10-limits-of-these-numbers)

## 1. Summary

SQLite runs inside the server process, and every query blocks its event loop: HTTP requests, polling and all queue slots
wait until it returns. So the question for each operation is how long it blocks and how much memory it takes.

| Links | Verdict |
| ---: | --- |
| 10,000 | Works well. No regular block is longer than 0.1 s. |
| 100,000 | Works well. The sweep of a rule with 50,000 pairs takes 1.8 s for the open pairs and 4.8 s for all, but blocks the server for only 0.05 s at a time while the disk keeps up ([§6.4](#64-polling-sweep-and-resync)). Longer blocks: the chart of an open Queue page (0.2 s every 10 seconds), counting the daily statistics for an open Overview page (0.3 s about every 15 seconds), saving such a rule with a changed mapping (0.5 s) or deleting it (4.1 s), and an HTTP 429 with 200,000 waiting jobs (1.4 s). |
| 1,000,000 | Works, with long pauses. While an Overview page is open, counting the daily statistics blocks the server for 3.2 s about once a minute, or for 7.1 s when the charts show 90 days. The sweep of all pairs of a rule with 500,000, once a day by default, takes 67 s, and its slowest page blocked the server for 3.1 s ([§6.4](#64-polling-sweep-and-resync)). Saving such a rule with a changed mapping blocks it for 5.1 s, deleting it for 121 s, and an HTTP 429 with 2,000,000 waiting jobs for 15 s. |

- **The sync path does not depend on the size.** Claiming and completing a job takes 0.73 ms, finding a pair 0.06 ms,
  saving one 0.10 ms and queueing 100 changed records 1.6 ms, with 10,000 links as with 1,000,000, also with two million
  jobs waiting.
- **What grows are a few reads that go through all links, jobs or log entries.** Most of it is query shape, not a limit of
  SQLite: indexes brought the health report at 1,000,000 links from 13 s to 0.08 s, and reading the links of a rule in pages made
  its sweep possible at all ([§8](#8-what-was-made-faster)).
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

The full run takes about 28 minutes, 6 of them to create the databases, and needs 40 GB of free disk space;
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
  writes gets its own copy of the database, which is on the disk and in the file cache before the case starts.
- **Samples.** The first run of a case warms the caches and is not counted. Then it repeats for 3 seconds, at least 3
  and at most 300 times, or once when a run takes over 20 seconds. A case that changes what it measures (parking, sweeps,
  resync) runs once per copy, on up to three copies. The tables give the median, and in parentheses the 95th percentile,
  which is the slowest sample when there are fewer than 20.
- **Longest stall.** Polling is asynchronous, so its cases also report the longest time the event loop did not turn in any run.
  Everything else is one synchronous block, as long as the case takes (`Overview open for 16 s` and `Queue page refresh`
  are several requests, each a block of its own).
- **Memory** is the peak resident size of the process (`VmHWM`). An idle process with an open database takes about 120 MB.

On 2026-12-31 a second run with 10,000 and 100,000 links gave the same medians: the typical difference was 1%. The cases that write
much (parking, discovery, sweeps, resync) differed by up to 36%, because they wait for the disk; all others by at most 8%.

Repeat a number that looks wrong before you look for a reason. A case that writes copies the database for each run, and an SSD that
wrote many gigabytes in a row can be several times slower for a while ([§6.4](#64-polling-sweep-and-resync)).

In the Overview case the clock of the API moves 4 seconds with each refresh, so the daily statistics are counted as often as for a
real page.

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
| 10,000 | 184 MB | 195 MB |
| 100,000 | 927 MB | 1,031 MB |
| 1,000,000 | 7,824 MB | 8,875 MB |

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
| claim and complete one job | 0.73 (0.95) | 0.73 (0.95) | 0.73 (0.91) |
| claim and complete one job (backlog) | 0.73 (1.0) | 0.73 (1.1) | 0.73 (0.98) |
| idle claim (nothing due) | 0.08 (0.09) | 0.08 (0.09) | 0.08 (0.09) |
| queue a discovery page of 100 new records | 1.6 (42) | 1.6 (17) | 1.6 (40) |
| queue 250 waiting sweep records | 0.87 (1.1) | 0.96 (1.1) | 0.98 (1.4) |
| queue a discovery page of 100 waiting records | 0.69 (0.88) | 0.65 (0.86) | 0.68 (0.84) |
| rate limit parks the waiting jobs | 173 (175) | 1,442 (1,664) | 15,169 (16,794) |
| Queue page refresh | 114 (116) | 190 (198) | 244 (253) |

The samples above 10 ms while queueing are checkpoints of the write-ahead log: with automatic checkpoints off there were none.

### 6.2 Inbox and dashboard

| Case | 10,000 | 100,000 | 1,000,000 |
| --- | ---: | ---: | ---: |
| `GET /api/health/details` | 13 (15) | 23 (24) | 78 (88) |
| `GET /api/health/details` (backlog) | 15 (16) | 35 (36) | 190 (206) |
| `GET /api/inbox` | 15 (17) | 26 (29) | 89 (105) |
| `GET /api/inbox?view=groups` | 17 (18) | 34 (37) | 170 (175) |

| Case | 10,000 | 100,000 | 1,000,000 |
| --- | ---: | ---: | ---: |
| `GET /api/stats` | 0.93 (1.1) | 12 (14) | 116 (119) |
| `GET /api/stats` (backlog) | 1.4 (1.6) | 18 (20) | 183 (206) |
| `GET /api/integrations` | 0.97 (1.3) | 4.1 (4.7) | 40 (42) |
| `GET /api/integrations` (backlog) | 2.4 (2.7) | 20 (21) | 211 (216) |
| count the daily statistics, 14 days | 18 (19) | 261 (263) | 3,168 (3,179) |
| `GET /api/stats/daily?days=14` | 0.20 (0.31) | 0.21 (0.28) | 0.21 (0.47) |
| `GET /api/stats/queue-hourly` | 94 (96) | 158 (171) | 160 (174) |
| `GET /api/logs/runs?limit=5` | 2.3 (3.3) | 2.3 (3.1) | 2.3 (3.3) |
| log search, text without a match | 6.9 (7.4) | 27 (28) | 27 (29) |
| `GET /api/metrics` | 13 (14) | 30 (31) | 138 (142) |
| Overview open for 16 s | 107 (110) | 359 (400) | 613 (4,011) |

`Overview open for 16 s` is what one open Overview page requests in that time: four times the statistics, the daily
statistics and the recent activity, once the health report and the rules. Its share of the event loop is 1% with 10,000
links, 2% with 100,000 and 9% with 1,000,000. The daily statistics are counted once for all open pages and then reused
([§8](#8-what-was-made-faster)), and the row of `GET /api/stats/daily` shows an answer from the reused count. With 1,000,000
links only one of four such windows has a count: the median shows a window without one, the 95th percentile the one with it, and
the share covers all four. On every other page a visible dashboard still requests the statistics every 4 seconds and the health
report every 16.

### 6.3 Links

| Case | 10,000 | 100,000 | 1,000,000 |
| --- | ---: | ---: | ---: |
| `GET /api/links` first page | 2.1 (2.7) | 2.1 (3.0) | 7.5 (8.7) |
| `GET /api/links` deep page | 2.2 (3.3) | 3.7 (4.6) | 25 (26) |
| `GET /api/links` one rule | 1.3 (2.1) | 2.5 (3.1) | 15 (17) |
| link search, exact key | 8.1 (9.0) | 69 (71) | 665 (671) |
| link search, ticket number | 15 (16) | 135 (139) | 1,303 (1,306) |
| link search, no match | 7.4 (7.9) | 66 (68) | 641 (645) |
| `GET /api/links` needs attention | 2.1 (3.1) | 6.6 (7.7) | 72 (74) |
| link lookup by key and by ticket | 0.06 (0.11) | 0.06 (0.11) | 0.06 (0.11) |
| save a link | 0.09 (0.19) | 0.10 (0.20) | 0.10 (0.20) |

### 6.4 Polling, sweep and resync

| Case | 10,000 | longest stall | 100,000 | longest stall | 1,000,000 | longest stall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| polling pass, no changes | 9.3 (20) | 20 | 9.3 (20) | 21 | 9.3 (20) | 28 |
| discovery of 1,000 changed tickets | 99 (105) | 30 | 152 (193) | 89 | 110 (189) | 71 |
| sweep of the largest rule, active pairs | 246 (247) | 48 | 1,827 (1,863) | 42 | 26,484 (26,484) | 181 |
| sweep of the largest rule, all pairs | 509 (511) | 39 | 4,767 (4,782) | 53 | 66,554 (66,554) | 3,123 |
| resync of the largest rule | 270 (295) | 68 | 3,202 (3,234) | 57 | 48,007 (48,007) | 166 |
| save of the largest rule, a status row changed | 51 (62) | 62 | 486 (492) | 492 | 5,067 (5,159) | 5,159 |

The largest rule has 5,000, 50,000 and 500,000 pairs. A sweep covers both directions, one after the other. The sweep and the
resync read and queue 500 pairs in one step and then give the event loop a turn, so the longest stall is that of the slowest page.
The save of a rule reads all its pairs in one step when a mapping changed, and none of them otherwise. Provider time is not
included.

How long the slowest page takes depends on the disk. A checkpoint of the write-ahead log waits until the changed blocks of the
database file are written. It follows almost every page of a resync, every second page of a sweep of all pairs and every tenth of a
sweep of the open pairs. Without checkpoints a resync of 50,000 pairs took 1.5 s instead of 3.2 s.

The table shows runs in which the disk kept up; with 1,000,000 links it did so only in part. Every run starts with a new copy of the
database, and after some tens of gigabytes written in a row the SSD of this laptop becomes several times slower for a while.
In the full run of [§2](#2-running-the-benchmark), after the other cases, the sweeps of 50,000 pairs took 2.6
and 8.3 s and the resync 6.0 s, with stalls of 0.1 s.
Of 30 runs in a row with 100,000 links, ten of each of these three, 24 had no stall above 0.07 s. The
other 6, three sweeps of all pairs and three resyncs, took 14 to 20 s, with a stall of 2.4 to 3.4 s.
The version before JFSHD-227 took 20 s for the sweep of all pairs in that state, 17 s of it in one block.

### 6.5 Memory

Peak resident memory in MB. All other cases stay between 116 and 301 MB at every size.

| Case | 10,000 | 100,000 | 1,000,000 |
| --- | ---: | ---: | ---: |
| `GET /api/links` needs attention | 175 | 180 | 173 |
| sweep of the largest rule, active pairs | 166 | 204 | 202 |
| sweep of the largest rule, all pairs | 168 | 197 | 198 |
| resync of the largest rule | 145 | 237 | 247 |
| save of the largest rule, a status row changed | 229 | 214 | 214 |

A link takes about 10 KB while it is loaded, and a page of 500 about 5 MB. What the cases take above an idle process is mostly the
metadata of pages that Node.js has not freed yet.

When the file does not fit into memory, reads that go through a table wait for the disk. The same 1,000,000 links with 2 GB
for the process and its file cache, on an NVMe disk:

| Case | File in memory | 2 GB |
| --- | ---: | ---: |
| claim and complete one job | 0.73 | 0.71 |
| `GET /api/health/details` | 78 | 85 |
| `GET /api/stats` | 116 | 116 |
| count the daily statistics, 14 days | 3,168 | 3,182 |
| `GET /api/stats/daily?days=14` | 0.21 | 0.23 |
| `GET /api/links` first page | 7.5 | 7.5 |
| link search, no match | 641 | 14,009 |
| `GET /api/links` needs attention | 72 | 71 |
| sweep of the largest rule, active pairs | 26,484 | 46,352 |

The link search reads the rows of all links, and a sweep the rows of the links of its rule. The longest stall of that sweep was
0.1 s.

The daily statistics read 1.3 GB of log entries and their indexes, which just fits: on 2026-12-31 two of six runs took 15 and 17 s.

```bash
dd if=.artifacts/bench/links-1000000-steady.db iflag=nocache count=0    # drop the file from the cache
systemd-run --user --scope -p MemoryMax=2G -p MemorySwapMax=0 node scripts/bench.mjs --reuse --links 1000000 --only 'stats$|daily|details$|first page|no match|one job$|needs attention|active pairs'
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
| Saving a rule with a changed mapping | Reads and parses every link of the rule in one step, because nothing may come between it and the save. It also writes those that an old version left without mapping signatures | `SyncEngine.initializeMappingSignatures` |
| Link search | Reads the row of every link ([§6.3](#63-links)) | `listSyncLinks` with `q` |
| Deleting a rule with many links | One transaction deletes its links, everything recorded for them and its jobs ([§8.3](#83-the-links-of-a-rule-in-pages-jfshd-227)) | `deleteIntegration` |
| Health report and *Needs attention* with many flagged links | They read and parse every link that misses a record or needs a review, for example after the loss of a large project ([§8.1](#81-indexes-jfshd-225)) | `listFlaggedSyncLinks`, `listSyncLinks` with `attention` |
| HTTP 429 with a large backlog | One statement moves every waiting job of the site; each new 429 moves them again | `parkQueueJobsForConnections` |
| Chart of an open Queue page | One query every 10 seconds reads the jobs that finished in the last 24 hours | `getQueueHourlyStats` |
| Daily statistics (Overview) | One count reads all log entries of its period. All dashboards share it, but it runs again about once a minute | `getDailyStats` |

## 8. What was made faster

### 8.1 Indexes (JFSHD-225)

JFSHD-225 added four [indexes](database.md#4-indexes): two in the order of the links list, for all rules and for one, one with the
few links that have a flag the health report looks for, and one on the status and type of the queue jobs. The waiting and failed
jobs of a rule are counted and deleted by their `integration_id` column instead of their JSON payload. Milliseconds, the run of
2026-12-31 against the run of 2027-01-01:

| Case | 100,000 before | after | 1,000,000 before | after |
| --- | ---: | ---: | ---: | ---: |
| `GET /api/health/details` | 1,380 | 23 | 12,923 | 77 |
| `GET /api/health/details` (backlog) | 1,470 | 34 | 13,788 | 187 |
| `GET /api/inbox` | 1,386 | 27 | 12,946 | 90 |
| `GET /api/inbox?view=groups` | 1,398 | 35 | 13,098 | 167 |
| `GET /api/metrics` | 108 | 30 | 218 | 134 |
| `GET /api/integrations` (backlog) | 152 | 20 | 1,600 | 211 |
| `GET /api/links` first page | 79 | 2.1 | 760 | 7.8 |
| `GET /api/links` deep page | 2,228 | 3.6 | 32,092 | 26 |
| `GET /api/links` one rule | 59 | 2.4 | 556 | 14 |
| rate limit parks the waiting jobs | 1,410 | 1,170 | 20,798 | 17,052 |
| Overview open for 16 s | 2,530 | 1,176 | 26,476 | 14,096 |

What they cost, with 100,000 links, in milliseconds and in pages of 4 KB written to the write-ahead log:

| Write | before | after | pages before | after |
| --- | ---: | ---: | ---: | ---: |
| claim and complete one job | 0.71 | 0.71 | 23.1 | 23.0 |
| queue 100 new records | 1.8 | 1.8 | 175.3 | 168.3 |
| queue 250 sweep records | 7.2 | 7.5 | 380.5 | 375.8 |
| save a link | 0.12 | 0.17 | 5.4 | 12.8 |

- **A queue job costs what it did.** `idx_queue_status_type` took the place of `idx_queue_claim`. Only the walk over the priority
  tiers used that one, and `idx_queue_fair` starts with the two columns the walk needs. Parking writes one index less per job.
- **Saving a link takes 0.05 ms longer**, or 0.17 ms with the checkpoints that its pages cause. A sync saves the link a few
  times per record, next to provider requests that take hundreds of milliseconds.
- **Deleting a large rule takes longer.** Deleting one with 50,000 links and 100,000 jobs took 4.0 s instead of 3.2 s:
  SQLite reads the metadata of each link to know whether the index of the flagged links holds it.
- **The first start after the upgrade creates the indexes before the port opens.** It took
  1.7 s with 100,000 links and 16 s with 1,000,000, or 2.6 s and 36 s when the file was not in the cache. Most
  of it is reading the metadata of every link. The file grew by 21 MB and 141 MB. The process took up to 94 MB and 197 MB
  of memory: the sort does not use a temporary file ([why](database.md#2a-schema-version-transaction-and-busy-timeout)).

Two limits of these indexes:

- Every flagged link is still read and parsed, so the health report is fast while few links have a flag. With 50,000 of 100,000
  links flagged, as after the loss of a large project, reading them takes 0.75 s, or 1.7 s when the file is not in the cache.
- An index makes a page fast, not a read of everything. In index order each row comes from another place of the file: reading
  all 100,000 links that way took 5.5 s instead of 1.4 s when the file was not in the cache.

One query was changed without a new index. When polling finds a changed record that already waits for a sweep, it raises the
waiting job. SQLite looked for that job by its status and priority instead of its key and walked the whole backlog for each
record: a page of 100 such records took 0.14 s with 20,000 jobs waiting, 2.6 s with 200,000 and 27 s with
2,000,000. By the key it takes 0.7 ms at every size.

### 8.2 One count of the daily statistics (JFSHD-226)

The daily statistics were counted again every 4 seconds for each open Overview. Now all dashboards share one count, which the
server keeps for 50 times the time it took, for a minute at most and never past midnight UTC (JFSHD-226). A shorter chart period gets
the last days of a longer count. A count of 18 ms with 10,000 links still runs at each refresh, one of 261 ms with 100,000
about every 15 seconds, and one of 3.2 s with 1,000,000 about once a minute, however many dashboards are open. Milliseconds, both versions
on databases with the same rows:

| Case | 100,000 before | after | 1,000,000 before | after |
| --- | ---: | ---: | ---: | ---: |
| `GET /api/stats/daily?days=14` | 264 | 0.21 | 3,279 | 0.21 |
| Overview open for 16 s | 1,174 | 359 | 13,446 | 613, with a count 4,011 |

The count itself did not become faster. Grouping the entries by run first, instead of counting distinct runs, took about 0.3 s
longer with 1,000,000 links. Counting only today takes 0.2 s just after midnight UTC and about twice as long at the end of the day, so
keeping the finished days is the next step if that pause matters. Two things change a finished day: the retention purge, and a later
entry of a run that failed on it, mostly from a retry.

### 8.3 The links of a rule in pages (JFSHD-227)

The sweep, the resync and the save of a rule loaded all links of the rule with their metadata in one step, and the *Needs attention*
filter the links of all rules. Milliseconds, both versions on the same databases. Before, a resync and a save were one block, and a
sweep two, one for each direction:

| Case | 100,000 before | after | longest stall | 1,000,000 before | after | longest stall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| sweep of the largest rule, active pairs | 2,450 | 1,827 | 42 | out of memory | 26,484 | 181 |
| sweep of the largest rule, all pairs | 5,692 | 4,767 | 53 | out of memory | 66,554 | 3,123 |
| resync of the largest rule | 1,567 | 3,202 | 57 | out of memory | 48,007 | 166 |
| save of the largest rule, a status row changed | 826 | 486 | 492 | out of memory | 5,067 | 5,159 |
| `GET /api/links` needs attention | 2,052 | 6.6 | 6.6 | out of memory | 72 | 72 |

| Peak memory, MB | 100,000 before | after | 1,000,000 before | after |
| --- | ---: | ---: | ---: | ---: |
| sweep of the largest rule, active pairs | 1,058 | 204 | out of memory | 202 |
| sweep of the largest rule, all pairs | 1,059 | 197 | out of memory | 198 |
| resync of the largest rule | 600 | 237 | out of memory | 247 |
| save of the largest rule, a status row changed | 1,063 | 214 | out of memory | 214 |
| `GET /api/links` needs attention | 2,056 | 180 | out of memory | 173 |

- **The sweep and the resync** read 500 links, queue them and give the event loop a turn. The resync takes longer in total than
  before, because each page is a transaction of its own with a checkpoint after it. Its request still answers when every pair is
  queued.
- **A save that changes no mapping** reads no link. Switching the rule with 50,000 pairs on or off takes 3 ms instead of 0.9 s.
- **A save with a changed mapping** stays one step: the links get the signatures of the rule as it was before the save, so nothing
  may come in between. When links of an old version still lack them, the save also writes all links. With 50,000 pairs that takes
  5.3 s and 194 MB instead of 9.1 s and 1,784 MB.
- **The *Needs attention* filter** reads the links with a flag in their metadata, through the index of the health report and a new
  one for unfinished work, and those with a reserved comment, attachment or sub-task.

What the new index costs:

- **The first start after the upgrade** creates it before the port opens: 0.6 s with 100,000 links and 10 s with 1,000,000, or up to
  3.5 s and 11 s when the file was not in the cache. It reads the metadata of every link. The file hardly grows.
- **Saving a link** did not become slower. It went from 0.17 to 0.09 ms, because its two statements are now prepared once and not for
  each link; the index takes back about 0.01 ms of that.
- **Deleting the rule with 50,000 links** and its 100,000 jobs took 4.1 s instead of 3.9 s, and deleting one with 500,000
  links and 1,000,000 jobs 121 s instead of 105 s (one run each).

## 9. What this means for the storage backend

Input for the decision on a PostgreSQL backend (JFSHD-131):

- **Size alone is no reason to change the storage now.** The part that must keep up with the sync does so at every size
  measured, and the providers allow far fewer jobs than the queue can handle.
- **The slow reads should be fixed first, whatever the storage.** PostgreSQL would run the same scans. An asynchronous driver
  would keep the event loop free during a slow query. That is a real difference, but a slow query then is still slow for its
  caller. This point is reasoning, not a measurement: no other database was benchmarked.
- **Several server replicas, high availability and tenants remain reasons for a shared database.** This benchmark says nothing
  about them, and the database is only half of that work: Sync Hub allows one server process per database because the pair locks,
  the rate-limit pauses, the polling scheduler and the startup recovery live in the process. They would have to move out as well.

The next step suggested by the numbers is parking without moving every job (JFSHD-228). The indexes (JFSHD-225), one count of the
daily statistics for all dashboards (JFSHD-226) and the links of a rule in pages (JFSHD-227) came first. Measure again after each.

## 10. Limits of these numbers

- One laptop and freshly written files. Compare the sizes with each other rather than the milliseconds with another machine; a
  virtual server with slow storage loses more than this one when the file does not fit into memory.
- One request at a time, without a network or a browser. Sync jobs with real provider traffic, several dashboards and debug
  traces compete for the same event loop.
- The data set is a model. Longer descriptions make every read of whole links slower and larger; other shares of open pairs and
  other log volumes shift the results.
- Not measured: backups, the hourly retention purge, historical migration, the size of the debug trace file.
