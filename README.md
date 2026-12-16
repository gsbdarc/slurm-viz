# GSB Slurm Statistics

Web dashboard for visualizing Slurm cluster job data on Stanford GSB's **Yen** servers and on
**Sherlock**, powered by [Redivis](https://redivis.com). A toggle in the header switches the whole
dashboard between the two clusters.

**Live site:** https://gsbdarc.github.io/slurm-viz/

## Features

- **Overview** (Yen only) — how big the cluster was and how that changed, how busy each node pool
  was against the capacity actually up, users per period (returning and new), a list of node, QOS
  and outage changes, and the QOS limits in force. See [Cluster config](#cluster-config) below
- **Jobs** — browse, filter, and sort job records; view submission timelines and queue wait times
- **Cluster** — partition utilization, CPU usage, and node counts
- **Users** — top users by CPU hours, job count, and EC2 cost; usage over time
- **Groups** — top PI groups by CPU hours and job count (Sherlock only — see below)
- **Crankiness** (Yen only) — how often users have a bad week: starved of their fair share, stuck on
  outages, out of memory, giving up, or losing jobs to the system
- **EC2 equivalent cost** — every job priced as the cheapest EC2 instance that fits its requested
  CPU / RAM / GPU, billed for elapsed time (Yen only — see below)
- Date range presets (7d / 30d / 90d / 1y / All) and custom date selection
- Filter by node (e.g. `yen-gpu4`, `sh03-08n27`) and by group across all tabs, plus partition, user,
  and job state

Panels are driven by per-cluster feature flags in
[`frontend/src/lib/clusters.js`](frontend/src/lib/clusters.js), which is the single place a
cluster's table, column names, dedup keys, and capabilities are declared. Adding a third cluster
should mean adding an entry there and nothing else.

## EC2 cost estimates

Shown for **Yen only.** Sherlock isn't billed by the hour, so an EC2-equivalent figure would answer a
question nobody is asking there.

Costs are an **estimate for comparison, not a quote.** Each job is matched to the cheapest instance
in a hardcoded catalog (`c6i` / `m6i` / `r6i` / `x2idn` / `g5` / `p4d` / `p5`) that satisfies its
`NCPUS`, `ReqMem`, and GPU count from `AllocTRES`, then charged that instance's full on-demand rate
for the job's elapsed time with AWS's 60-second minimum. GPU jobs are only matched to GPU instances.

The figure **excludes** storage, data transfer, networking, and idle capacity, and assumes perfect
bin-packing of one job per instance with no reserved-capacity or savings-plan discounts.

Prices are **hardcoded** in [`frontend/src/lib/ec2.js`](frontend/src/lib/ec2.js) — on-demand Linux,
us-west-2 — with a `PRICING_AS_OF` date. They do not update themselves; re-check them against
[AWS on-demand pricing](https://aws.amazon.com/ec2/pricing/on-demand/) periodically and bump the
date. That file is the single source of truth: the job table prices rows in JS and the SQL
aggregates use a `CASE` generated from the same catalog, so the two cannot drift.

## Authentication

All data access runs in the browser via the [redivis-js](https://www.npmjs.com/package/redivis) library. Each user authenticates independently through a Redivis OAuth popup — no backend or shared credentials.

## Development

```bash
cd frontend
npm install
npm run dev
```

Open http://localhost:5173 in your browser.

## Deployment

Test, build, and deploy to GitHub Pages:

```bash
cd frontend
npm run smoke
npm run build
npx gh-pages -d dist
```

**Don't skip `npm run smoke`.** A clean build only proves the code compiles; it never runs a
page. The smoke test renders every tab on every cluster with made-up data, no Redivis login needed,
and exits non-zero if any of them crashes. It exists because on 2026-09-22 a clean build took the
live site down until #12. If it fails, don't deploy.

It checks that pages *render*, not that their numbers are right. When you add a tab or a query,
add it to `smoke/render.jsx` or `smoke/mock-query.js`; the test fails on a query it has no data for.

## Data sources

All tables live in
[`StanfordGSBSandbox/slurm_stats`](https://redivis.com/StanfordGSBSandbox/datasets/slurm_stats) on
Redivis.

| | Yen (`yen_sacct_dump`) | Sherlock (`sherlock_sacct_dump`) |
|---|---|---|
| Source | `sacct`, job *accounting* | `sacct`, job *accounting* |
| Rows per job | one per daily pull it overlaps | one per daily pull it overlaps |
| Terminal states | `COMPLETED` / `FAILED` / `TIMEOUT` … | the same |
| Elapsed time | `ElapsedRaw`, final | `ElapsedRaw`, final |
| Usage (memory, CPU, GPU) | jobs submitted from 2026-01-22 | jobs finished from 2026-04-01 |
| History from | 2024-08 | 2025-12-24 |
| Scope | whole cluster | GSB work (see below) |
| PI group | not recorded | `Account` |
| Cluster config (size, QOS, outages) | `yen_cluster_config` | none |

The squeue-snapshot Sherlock view (`sherlock_squeue_dump`) was removed on 2026-12-15, once the sacct
view had replaced it. Its table and collector are untouched.

Every dump records a job more than once, so every query first collapses it to one row per job
with a `ROW_NUMBER()` CTE. The partition and ordering keys differ per cluster and carry their
reasoning in `clusters.js`. All of them end in `TO_JSON_STRING(t)` to force a **total order**:
without it, `ROW_NUMBER` breaks ties arbitrarily and a job's reported runtime changes between
identical queries.

### Sherlock

Since 2026-10-10 ([#14](https://github.com/gsbdarc/slurm-viz/issues/14)), the Sherlock view reads
`sherlock_sacct_dump`. The Yen's sacct pipeline
([gsbdarc/slurm-stats-yens](https://github.com/gsbdarc/slurm-stats-yens)) writes it nightly at 17:30
from Sherlock's scrontab, so the Sherlock view works like the Yen's: real end states, final
runtimes, and memory, CPU and GPU usage. What differs:

- **Scope is GSB work, not the whole cluster.** A job is included if its user is in `sh_s-gsb`, if
  its user has Yen access, or if it was charged to one of 13 GSB PI accounts. Because the rule
  about Yen access is literal, every Sherlock job by someone who can log in to the Yens is in,
  whatever account it was charged to. Filter by group to see one PI's work.
- **History starts 2025-12-24.** Sherlock keeps about six months of job records. Everything earlier
  was already purged when the backfill ran on 2026-10-09.
- **Usage starts with jobs that finished on or after 2026-04-01.** Sherlock purges job *steps*, which
  carry the usage figures, on schedule at six months, while the job records themselves are purged
  late. Earlier jobs have states and runtimes but blank usage columns. Blank means unknown, not
  zero.
- **No GPU memory %, for now.** That needs each node's GPU memory as the denominator, and the
  node-to-model map for Sherlock hasn't been built yet (`sinfo -o "%N %f"`). GPU counts and peak GPU
  utilization are shown.
- **Jobs cancelled before they ever became eligible are not recorded.** These are jobs that were
  held, or blocked on a dependency that never cleared. A date-range `sacct` never returns them. They
  were 2–7% of the jobs squeue saw each month, and they used no resources. The Yen has the same
  blind spot.
- **Partition lists show up as "(never placed)".** Until a job starts, Slurm records every partition
  it was eligible for (`gsb,maggiori,normal`), and a job cancelled before it started keeps that list
  for good. No started job carries a list (0 of 511,935), so the 57 distinct lists are folded into
  one label instead of each appearing as a partition. The jobs still count everywhere.
- **No EC2 cost**, as above.

### Unique users over time

The Users tab's weekly (or daily or monthly) chart counts each user **once per period**, under the
segment where they used the most CPU-hours. Ties go to the segment with more jobs, then to
alphabetical order. The segment is the group on Sherlock and the partition on the Yen. So a bar's
height is that period's true count of unique users. The old chart counted a user in every partition
they touched: on Sherlock its stacks reached 85–110 a week, against 31–36 actual users. The top 8
segments are shown, and the rest are grouped into "Other".

### Groups (Sherlock only)

On Sherlock the PI group is the Slurm `Account` a job was charged to. It gets a tab of its own,
and a filter in the shared bar that narrows every other tab. September 2026 had 24 accounts: the
13 GSB PI accounts, plus others that Yen users charged.

`Account` is not strictly a function of user. As of 2026-10-10, 4 of 119 users had charged two
accounts (10,594 of 518,686 rows). The Groups tab is exact, because it groups by account. The Users
tab shows one account per user, so those 4 appear under one of their two.

The Yen's dump has no usable group (`Account` and `Group` are constant there), so the tab and the
filter don't appear on the Yen.

### Cluster config

`yen_cluster_config` is a Redivis **file-index table** of JSON files (schema
`slurm-cluster-config/1`), one per change. The newest file is current and holds the whole history:

- `periods`: node settings (CPUs, memory, GPUs) and partition settings over time, each in force
  from its `from` until the next. Back to 2023-09 from snapshots of DST's Slurm config history,
  then from `scontrol`.
- `cluster_tres`: slurmdbd's own record of the cluster's total size each time it changed (from
  2026-01-22), used to date node changes and to cross-check `periods`.
- `qos` and `qos_changes`: QOS limits now, and slurmdbd's change log of them (from 2026-01-22).
- `outages`: node down / drained / rebooting events from slurmdbd. An outage is cut short at the
  first job that started on the node after it began, because slurmdbd sometimes leaves one open
  after the node is back (yen15: recorded down 2026-09-24 to 11-16, but ran jobs from 09-24 17:12).

The Overview and Crankiness tabs read it to get capacity hour by hour. Without it they fall back to
fixed capacities in `clusters.js` and say so.

It is built on the Yen by `~/slurm-qos-etl/cluster_config/run.sh` (owner: astorer): `dump.sh` reads
`sacctmgr` and `scontrol`, `build_cluster_config.py` merges that into the previous JSON, and
`publish_cluster_config.py` uploads the result only if its MD5 differs from the newest file in
Redivis. The build is deterministic, so an unchanged cluster writes nothing. History is merged,
never replaced, so a second slurmdbd wipe would not lose it.

### Derived columns

Notes on the columns the dashboard derives:

- Requested memory is parsed with its unit suffix. sacct's `ReqMem` also carries the older per-CPU
  (`4Gc`) / per-node (`64Gn`) scope markers; a `c` value is multiplied by `NCPUS` to get the job's
  total request, and a bare number is read as raw bytes.
- GPU counts come from `gres/gpu=N` in `AllocTRES` (typed forms like `gres/gpu:a30=N` also match).
  The TRES column is resolved by probing the table's schema, so the dashboard still loads — with
  GPU counts of zero — if the dump lacks one.
- `NodeList` stores compact ranges (`yen-gpu[1-3]`, `sh02-01n[02-04,06-13,15]`), so a node cannot be
  matched with `=` or `LIKE`: `LIKE '%yen-gpu4%'` also matches `yen-gpu40`, and nothing matches a
  node hidden inside a range. The filter builds a predicate from the node name in SQL, unnesting the
  bracket bodies so the range comparison is arithmetic rather than textual, and reproducing Slurm's
  zero-padding rule (the width comes from the range's low bound, so `n[5-12]` yields `n5`…`n12` but
  `n[05-12]` yields `n05`…`n12`).

  The node picker's list is therefore only a *suggestion*: filtering never consults it, so a node it
  does not offer still filters correctly if you type the name.
