/**
 * Cluster registry — the only place a cluster's identity lives.
 *
 * Adding a third cluster should mean adding an entry here and nothing else. Everything downstream
 * (`redivis/queries.js`, the dashboards) reads the table name, the column mapping, the dedup keys,
 * and the feature flags from this file rather than hardcoding sacct's vocabulary.
 *
 * The clusters are not all the same *kind* of data, which is why `features` exists:
 *
 *   Yen       `yen_sacct_dump`       sacct   job accounting: terminal states, real runtimes
 *   Sherlock  `sherlock_sacct_dump`  sacct   the same, from 2026-10-09 (#14); GSB's slice of a
 *                                            shared cluster, so whole-cluster views are off
 *
 * The squeue-snapshot Sherlock view (`sherlock_squeue_dump`) was removed on 2026-12-15 once the
 * sacct view had replaced it. The table and its collector are untouched.
 */

/**
 * sacct CPU-time strings (`TotalCPU`): `MM:SS.mmm` under an hour, `[D-]HH:MM:SS` above it. The
 * seconds field may carry a fractional part, and a short job's value is *only* `MM:SS.mmm`, so a
 * parser that expects `HH:MM:SS` would read every one of those as 0.
 */
function slurmCpuTimeToSeconds(col) {
  return `(IFNULL(SAFE_CAST(REGEXP_EXTRACT(${col}, r'^(\\d+)-') AS INT64), 0) * 86400
 + CASE
     WHEN REGEXP_CONTAINS(${col}, r'^(?:\\d+-)?\\d+:\\d{2}:\\d{2}(?:\\.\\d+)?$')
       THEN SAFE_CAST(REGEXP_EXTRACT(${col}, r'(\\d+):\\d{2}:\\d{2}(?:\\.\\d+)?$') AS INT64) * 3600
          + SAFE_CAST(REGEXP_EXTRACT(${col}, r'(\\d{2}):\\d{2}(?:\\.\\d+)?$')      AS INT64) * 60
          + SAFE_CAST(REGEXP_EXTRACT(${col}, r'(\\d{2}(?:\\.\\d+)?)$')             AS FLOAT64)
     WHEN REGEXP_CONTAINS(${col}, r'^\\d+:\\d{2}(?:\\.\\d+)?$')
       THEN SAFE_CAST(REGEXP_EXTRACT(${col}, r'^(\\d+):') AS INT64) * 60
          + SAFE_CAST(REGEXP_EXTRACT(${col}, r'(\\d{2}(?:\\.\\d+)?)$') AS FLOAT64)
     ELSE NULL
   END)`;
}

const YEN_CPU_SECONDS = slurmCpuTimeToSeconds("`TotalCPU`");

export const CLUSTERS = {
  yen: {
    id: "yen",
    label: "Yen",
    title: "Yen Cluster Slurm Statistics",

    organization: "StanfordGSBSandbox",
    dataset: "slurm_stats",
    table: "yen_sacct_dump",
    /**
     * Redivis file-index table of cluster-config JSON (`slurm-cluster-config/1`): node and
     * partition settings over time, cluster size, QOS limits and their change log, node outages.
     * Built daily on the Yen by `build_cluster_config.py`; a new file is added only when something
     * changed, and the newest file holds the full history.
     */
    clusterConfig: { table: "yen_cluster_config" },
    /** First submit month in the table (a backfill loaded 2025-08-21): the "All" date preset. */
    recordsStart: "2024-08-01",

    // Identity mapping: the canonical names the dashboards read *are* sacct's names.
    columns: {
      jobId: "JobID",
      jobName: "JobName",
      user: "User",
      partition: "Partition",
      state: "State",
      ncpus: "NCPUS",
      reqMem: "ReqMem",
      elapsed: "ElapsedRaw",
      submit: "Submit",
      start: "Start",
      end: "End",
      nodeList: "NodeList",
      // The dump now carries `Account` and `Group`, but both are constant on the Yens (`none` and
      // `operator` for every row, per #10), so neither is a usable grouping.
      group: null,
      // Submission provenance. `sacct --format=ALL` collects both, and the exporter keeps them.
      workDir: "WorkDir",
      submitLine: "SubmitLine",
    },

    /**
     * PARTITION — keyed on (JobID, Submit), not JobID alone. The Yen's JobID counter was reset to 1
     * in January 2026, and as of August 2026 it has climbed back into the range the pre-reset data
     * still occupies (434,400–1,030,357). Keying on JobID alone would silently discard one of any
     * two genuinely different jobs that land on the same ID, and the counter has ~595k previously
     * used IDs still ahead of it. `Submit` separates them: it is fixed at submission and the two
     * eras are ~a year apart, while snapshots of a single job all share it exactly.
     *
     * ORDER — a long-running job appears many times with a growing `ElapsedRaw`. For those rows
     * `End` is NULL and `Start`/`Submit` are identical, so ordering on those three alone is a total
     * tie and ROW_NUMBER picks arbitrarily; the same job would then report wildly different runtimes
     * (and therefore costs) from one query to the next. `End DESC NULLS LAST` prefers a finished
     * record over a mid-flight snapshot, `ElapsedRaw DESC` takes the freshest snapshot of a job
     * still running, and `TO_JSON_STRING` is a final deterministic key so byte-identical duplicates
     * can't reorder either.
     *
     * The usage keys come after every field the rest of the dashboard reads, so they only break ties
     * — but those ties are common since the #10 rebuild, which folds usage onto the job row: a job's
     * snapshots can agree on every timing field yet disagree on usage.
     *
     *   `MaxRSSBytes IS NULL`   Left to `TO_JSON_STRING`, 21k jobs landed on a usage-less row.
     *   CPU time, then MaxRSS,  Not the newest snapshot: a later pull can miss a step that finished
     *   both DESC              before its `-S` window, and the fold then totals only the steps it
     *                          saw. Job 562136_1's Sep 7 snapshot is short exactly its step 0's
     *                          26:21, against live sacct. Dropping a step can only lower the totals,
     *                          so the larger snapshot is the complete one. Newest-first
     *                          under-reported CPU for 89 jobs and memory for 52.
     *
     * Verified 2026-09-22 across all 1,257,975 jobs: all 603,151 jobs with usage on any row get it,
     * every one at its maximum CPU time and all but one at its maximum MaxRSS (that job's two
     * snapshots each miss a different step), and no job's elapsed, end, state, CPUs, memory or TRES
     * changed. Spot-checked 17 jobs against `sacct` on yen5: memory exact on all, CPU exact on all.
     *
     * Not `WHERE SnapshotKind = 'daily'`, as the exporter's docs suggest for usage work: the
     * `1-year-snapshot` rows are the only copy of Aug 2024–Aug 2025 (552 of 427,227 also appear in
     * daily rows), so that filter would delete the first year from every tab.
     *
     * Known edge: 154 JobIDs have rows whose `Submit` differs (by up to 39 days) — most likely
     * requeues. These are kept as separate jobs rather than collapsed.
     */
    dedup: {
      partition: "`JobID`, `Submit`",
      order:
        "`End` DESC NULLS LAST, `ElapsedRaw` DESC NULLS LAST, " +
        "`Start` DESC NULLS LAST, `MaxRSSBytes` IS NULL, " +
        `${YEN_CPU_SECONDS} DESC NULLS LAST, \`MaxRSSBytes\` DESC, ` +
        "`SnapshotDate` DESC NULLS LAST, TO_JSON_STRING(t)",
    },

    elapsedSecondsSql: "`ElapsedRaw`",

    /**
     * Column corrections applied inside the dedup CTE, replacing the raw value in place.
     *
     * `User`: two accounts were recorded with a stray trailing `@` (`mborrero@`, `mchyip@`) on 87
     * rows submitted 2025-08-12 – 2025-11-27, in both daily and snapshot pulls. Each shares its UID
     * with the clean name (`getent passwd 432571` → mborrero), so they are one person split across
     * two dropdown entries and two sets of per-user totals. Live sacct cannot show the originals —
     * they predate the January slurmdbd wipe — so the cause is unknown; a transient name-lookup
     * glitch on the cluster fits the window. Stripping the `@` merges them; no clean username
     * contains one.
     */
    cleanColumns: { User: "RTRIM(`User`, '@')" },

    /** sacct records a job's real end state, so every panel means what it says. */
    features: {
      ec2Cost: true,
      nodeFilter: true,
      jobStates: true,
      waitTimes: true,
      memory: true,
      gpus: true,
      groups: false,
      agentDetection: true,
      usage: true,
      crankiness: true,
      overview: true,
    },

    /**
     * The separately scheduled node sets, each the nodes in its `partitions`, used by the Overview
     * and Crankiness tabs. A job is in the GPU pool if it ran on `gpuPartition`, or is still waiting
     * on a partition list and asked for a GPU. Capacity changes hour by hour and comes from the
     * cluster-config JSON in `clusterConfig.table` (node settings over time, minus nodes that were
     * down or drained; see `lib/capacity.js`). It matters: the CPU pool was 2,432 CPUs until
     * 2026-12-03 and 3,008 from 12-14, so a fixed figure misjudges how busy the cluster was for
     * most of any window before that. CPUs are as Slurm counts them, i.e. hyperthreads, which is
     * also what AllocTRES reports.
     *
     * `fallback` is used only when that JSON can't be read: `scontrol show node` on 2026-12-15,
     * judged fixed over the whole window. The tabs say when it is in use.
     */
    pools: [
      {
        id: "cpu", label: "CPU nodes (normal, long, dev)", partitions: ["normal", "long", "dev"],
        fallback: { asOf: "2026-12-15", cpus: 3008, memMB: 14957160, gpus: 0 },
      },
      {
        id: "gpu", label: "GPU nodes", partitions: ["gpu"],
        fallback: { asOf: "2026-12-15", cpus: 448, memMB: 1545300, gpus: 14 },
      },
    ],
    gpuPartition: "gpu",

    /**
     * The Crankiness tab: how often users have a bad time, and whose fault it was.
     *
     * Waiting is judged against **fair share**, not raw queue time. Each hour, a pool's capacity is
     * split max-min fairly over the users with work running or eligible to run, measured on each
     * user's *dominant* resource (the largest of their CPU, memory and GPU shares). Someone with
     * 1,000 jobs queued who already holds a fair slice is waiting behind their own work, which is
     * not pain; someone below their slice who could start one more job within it is **starved**.
     *
     * Fair share is computed per pool (`pools` above), against the capacity the pool had that hour.
     *
     * `capReasons` / `nodeReasons` classify a wait by the job's `Reason`. On a job that started,
     * that is the last reason it was recorded as waiting, and it is informative: over 2026-11-15 to
     * 12-13, jobs whose reason was QOSMaxJobsPerUserLimit waited a median 3.75 days after becoming
     * eligible, jobs at ReqNodeNotAvail 3.2 days, and jobs with no reason 1 minute.
     *
     * `notWaitingReasons`: a job that never started and is held, blocked on a dependency or
     * throttled by its own array limit was never waiting for resources. Neither was one with
     * `Restarts` > 0 and no start: those are "launch failed requeued held" jobs, some pending since
     * May. Jobs that did start need no such rule: `Eligible` already moves past holds, array
     * throttles and dependencies (JobHeldUser jobs: median 3.6 days from submit to eligible).
     *
     * `maxPendingDays` caps how long a job that never started can count as waiting. One job has sat
     * in RESV_DEL_HOLD since 2026-09-18 with no reason recorded; without a cap it would mark its
     * owner starved for months. 30 days is longer than any real wait seen (24 days, 2026-11).
     */
    crankiness: {
      capReasons: "^(QOSMax|QOSGrp|AssocMax|AssocGrp|MaxCpuPerAccount|MaxJobsPerAccount)",
      nodeReasons: "^(ReqNodeNotAvail|NodeDown|PartitionDown|PartitionInactive|Reservation|ResvDeleted)",
      notWaitingReasons: [
        "JobHeldUser", "JobHeldAdmin", "Dependency", "DependencyNeverSatisfied", "BeginTime",
        "JobArrayTaskLimit",
      ],
      maxPendingDays: 30,
      // A user-week counts as a bad week if any one of these is met.
      //
      // `waitHours` applies to starved hours and to system waits alike, and the tab lets you change
      // it (`waitHoursOptions`). 24 is the default because lower bars flag almost everyone: over
      // 2026-11-15 to 12-13, 68% of active user-weeks had at least 4 starved hours, 47% at least 12,
      // 30% at least 24 and 17% at least 48. A day of being starved in a week is a bad week; four
      // scattered hours is a busy cluster.
      thresholds: {
        waitHours: 24,
        waitHoursOptions: [4, 12, 24, 48],
        oomMinSeconds: 3600, // an out-of-memory failure after running at least this long
        gaveUpMinMinutes: 60, // cancelled their own job after waiting at least this long
      },
      // Ended by the system rather than by the job or its owner.
      interruptedStates: ["NODE_FAIL", "BOOT_FAIL", "PREEMPTED"],
    },

    /**
     * What a job actually consumed, as opposed to what it asked for (#10). The exporter folds every
     * step's usage onto the job row, taking the peak across steps — `.batch` alone under-reports any
     * job that `srun`s its real work.
     *
     * NULL is not zero. Usage exists only for jobs submitted on or after `since`: slurmdbd was wiped
     * at the 2026-01-21 upgrade, so older rows can never be backfilled. Running and never-started
     * jobs are NULL too.
     *
     * Memory is measured against `ReqMemBytes`, the request as typed — which agrees exactly with the
     * `ReqMem` parse behind the Memory (GB) column (0 mismatches over 677,521 rows), so the % reads
     * against the number beside it. `AllocMemBytes` would be the enforced limit; ~4k jobs peak above
     * their request but only ~10 above their allocation, because Slurm rounds the allocation up to a
     * per-core minimum. So a Mem Used over 100% is real, not a bug.
     *
     * `presentSql` is the one test for "this row has usage", and CPU must be gated on it too:
     * `TotalCPU` is not NULL on rows without usage but `00:00:00` — on all 471,842 completed pre-
     * 2026 jobs, among others — so testing it directly would report 0% CPU for all of history.
     * Where usage is present, a zero `TotalCPU` is rare (102 of 536,161 completed) and genuine.
     */
    usage: {
      presentSql: "`MaxRSSBytes` IS NOT NULL",
      since: "2026-01-22",
      // The cutoff in words, for the shared tooltips and the Utilization note.
      sinceText: "finished jobs submitted on or after 2026-01-22",
      beforeText: "anything submitted before 2026-01-22",
      // Which date the cutoff is on, for the Utilization note: Yen gates on submit, Sherlock on end.
      sinceBasis: "were submitted",
      memUsedBytesSql: "`MaxRSSBytes`",
      memReqBytesSql: "`ReqMemBytes`",
      cpuSecondsSql: YEN_CPU_SECONDS,

      /**
       * GPU figures come from Slurm's NVML sampling (`gres/gpuutil`, `gres/gpumem`), every
       * `JobAcctGatherFrequency` = 30s. Both are **peaks, not averages**: `TRESUsageInTot` equalled
       * `TRESUsageInMax` on all 858 GPU steps checked on 2026-09-22, so `GPUUtil` is the busiest
       * 30s sample and `GPUMemBytes` the most GPU memory held. Both are summed over the job's GPUs,
       * hence the division by GPU count downstream. Slurm records no time-averaged utilization.
       *
       * `gpuMinSeconds`: a job shorter than one sampling interval is never sampled and reads 0 —
       * 3,317 of 3,320 sub-30s GPU jobs — so below it the columns are blank, not 0%.
       *
       * `gpuModels`: the GPU memory each node gives a job, from its `GPU_MEMORY` feature
       * (`sinfo -N -p gpu -o "%N %f"`). No job's peak exceeds its node's figure (checked per node,
       * Jan 22 – Sep 21). A job spanning two models has no single denominator and is left blank.
       */
      /**
       * A resized job is split by Slurm into two records under one JobID — the pre-resize one
       * closed as RESIZING, a new one opened with a new `Submit` — so it dedups to two rows. Every
       * step, and so all the CPU time, hangs off the first; the fold copies the same MaxRSS onto
       * both. Job 629511_2: 274% CPU on its 247s RESIZING record, 0% on the 1,222s COMPLETED one,
       * 46% over the whole job, and a 23 GiB peak on both under an enforced 12G limit. No per-row
       * figure is right, so usage is blanked on every record of a resized job: 95 jobs, 5 users,
       * since 2026-07-05. Each such job still counts as two jobs everywhere else; merging each chain
       * into one (summing elapsed and CPU time, taking the larger MaxRSS) would fix that too, but
       * touches the dedup every tab relies on, for 95 of 1.26M jobs, so it has not been done.
       *
       * `withinDays` stops a pre-reset job that reused the same JobID from matching: the eras are
       * a year apart, and no job runs past the 7-day `long` partition limit.
       */
      resized: { state: "RESIZING", withinDays: 7 },

      /**
       * CPU % above this is blanked. A cancelled job's recorded elapsed stops at the cancel, but its
       * steps keep burning CPU until their processes die — seconds, normally (922 of 931 cancelled
       * jobs in a week, none by over 60s), which is enough to push a sub-minute job past 100%. Rare
       * stragglers go further: 51587_204 was cancelled at 103s while its batch step ran to 794s,
       * reading 538%. 585 jobs Jan 22 – Sep 21, 531 of them cancelled. The 5% of headroom keeps
       * ordinary accounting jitter visible rather than hiding it.
       */
      cpuMaxPct: 105,

      gpuUtilSql: "`GPUUtil`",
      gpuMemBytesSql: "`GPUMemBytes`",
      gpuMinSeconds: 30,
      gpuModels: [
        { model: "A30", memGiB: 24, nodes: ["yen-gpu1"] },
        { model: "A40", memGiB: 48, nodes: ["yen-gpu2", "yen-gpu3"] },
        { model: "H200", memGiB: 141, nodes: ["yen-gpu4"] },
      ],
    },

    /**
     * Which AI coding agent submitted a job, or NULL for one a person typed.
     *
     * Every marker is a path the agent itself creates, so a match means the sbatch/srun was issued
     * from inside an agent session rather than by hand:
     *
     *   Claude Code  /tmp/claude-<uid>/<project>/<session-uuid>/scratchpad/...   session scratch
     *                ~/.claude/jobs/<hash>/ , ~/.claude/worktrees/<branch>/      job + worktree dirs
     *   Codex        ~/.codex/worktrees/<uuid>/ , /tmp/codex...                  worktree + scratch
     *
     * Measured over 60 days of this table: 409 jobs, 14 users — 387/13 Claude Code, 22/1 Codex.
     *
     * **Patterns are anchored on purpose.** A bare `claude` substring is unusable: a faculty project
     * here keeps results under `.../structure/claude/...`, and matching it would label ordinary GMM
     * econometrics as agent work. Requiring `/tmp/claude-` + digits, or a dotted `.claude/`, excludes
     * it — verified, 0 of that project's jobs match. Same reasoning for `codex`, where a bare match
     * would catch GPU reservations named `hold-a40-codex`.
     *
     * Gemini CLI is **not** covered: it has a module on this cluster but leaves no `.gemini/` path in
     * any of 142,702 jobs. The only `gemini` hits are human-written job *names*, which is the trap
     * below. Add a marker here if that changes.
     *
     * Job names are deliberately not a marker. One user prefixes theirs `claude_*`, which finds 425
     * jobs but only that one user; the path markers find 409 across 14, overlapping by just 10. A
     * naming convention measures who adopted the convention, not who used an agent.
     *
     * Undercounts by construction: an agent that submits a script living in the project tree, with
     * no scratch path on the command line, leaves no trace. Treat this as a floor, not a census.
     */
    agentDetection: {
      columns: ["workDir", "submitLine"],
      agents: [
        { label: "claude-code", pattern: "(/tmp/claude-[0-9]+/|[.]claude/)" },
        { label: "codex", pattern: "(/tmp/codex|[.]codex/)" },
      ],
    },

    /**
     * `ReqMem` carries a unit suffix and the older per-CPU (`4Gc`) / per-node (`64Gn`) scope
     * markers; a `c` value is multiplied by NCPUS. A bare number is raw bytes.
     */
    memory: { kind: "sacctReqMem" },

    /** Resolved against the live schema — dumps vary in which TRES column they carry. */
    tresColumnCandidates: ["AllocTRES", "ReqTRES", "ReqGRES"],

    /**
     * No `sampling` key: sacct is accounting, not sampling, so runtimes are final and the
     * survivorship-bias metrics would be meaningless here. Run against this table they read 95.5%
     * "single snapshot", which is only sacct recording a finished job once.
     *
     * No `partition.multiValued` either. Three of 1,064,366 Yen rows do carry a comma partition, and
     * canonicalising token order would merge the 8 distinct labels into 6 — arguably more correct,
     * but it would move the `Partitions` headline tile and reshape the pie. Yen parity is the
     * regression contract for the Sherlock work, so that is a deliberate follow-up.
     */

    nodeList: {
      // sacct writes "None assigned" (and plain "None") for jobs that never landed on a node.
      rejectValuePattern: "^None",
      rejectNamePattern: "^\\s*$|^None",
      namePattern: "^[A-Za-z][A-Za-z0-9._-]*$",
      maxTokens: 20000,
    },

    caveat: null,
  },

  sherlock: {
    id: "sherlock",
    label: "Sherlock",
    title: "Sherlock Slurm Statistics (GSB)",

    organization: "StanfordGSBSandbox",
    dataset: "slurm_stats",
    // Written by the same pipeline as the Yen's (gsbdarc/slurm-stats-yens, `sherlock` config):
    // nightly since 2026-10-09, backfilled to 2025-12-24.
    table: "sherlock_sacct_dump",
    /** Sherlock keeps about six months of accounting; the first dump reached back to here. */
    recordsStart: "2025-12-24",

    // The Yen's sacct names, plus the one column that differs in meaning.
    columns: {
      jobId: "JobID",
      jobName: "JobName",
      user: "User",
      partition: "Partition",
      state: "State",
      ncpus: "NCPUS",
      reqMem: "ReqMem",
      elapsed: "ElapsedRaw",
      submit: "Submit",
      start: "Start",
      end: "End",
      nodeList: "NodeList",
      workDir: "WorkDir",
      submitLine: "SubmitLine",
      // The Slurm account a job was charged to: on Sherlock, the PI group. Unlike squeue's unix
      // `Group`, it is not strictly a function of user. As of 2026-10-10, 4 of 119 users charged
      // two accounts (10,594 of 518,686 rows). The Groups tab is exact. The Users tab shows one
      // account per user (`MAX`), so those 4 are listed under one of their two.
      group: "Account",
    },

    /**
     * Same keys and ordering as the Yen, for the same reasons: a job that spans midnight is
     * pulled on each day it ran, and the last, most complete row has to win deterministically.
     * Sherlock's JobID counter has never been reset, but `Submit` costs nothing. Verified
     * 2026-10-10: 518,686 rows give 438,945 distinct (JobID, Submit), exactly the distinct
     * (JobID, DBIndex) count.
     */
    dedup: {
      partition: "`JobID`, `Submit`",
      order:
        "`End` DESC NULLS LAST, `ElapsedRaw` DESC NULLS LAST, " +
        "`Start` DESC NULLS LAST, `MaxRSSBytes` IS NULL, " +
        `${YEN_CPU_SECONDS} DESC NULLS LAST, \`MaxRSSBytes\` DESC, ` +
        "`SnapshotDate` DESC NULLS LAST, TO_JSON_STRING(t)",
    },

    elapsedSecondsSql: "`ElapsedRaw`",

    /**
     * No EC2 cost: Sherlock is not billed by the hour, so the Yen's EC2-equivalent figure would
     * answer a question nobody is asking here.
     */
    features: {
      ec2Cost: false,
      nodeFilter: true,
      jobStates: true,
      waitTimes: true,
      memory: true,
      gpus: true,
      groups: true,
      agentDetection: true,
      usage: true,

      // Scope is GSB's slice of a shared cluster, so fair share over it, or its size and how busy
      // it was, means nothing.
      crankiness: false,
      overview: false,
    },

    /**
     * Same columns and rules as the Yen (see there). What differs is the cutoff.
     *
     * Sherlock purges a job's *steps* on schedule at 6 months, but purges the job records
     * themselves late. Usage lives only on step rows, so the backfill (pulled 2026-10-09) has
     * states and runtimes back to 2025-12-24, but usage only for jobs that **finished** on or after
     * 2026-04-01: 0 of 2,213 jobs ending Mar 25–31, and 475 of 488 ending Apr 1. The cutoff is set
     * by end date, not submit date, so the wording says "finished".
     *
     * `gpuModels` is empty until the node → GPU-memory map is built from `sinfo -o "%N %f"` on
     * Sherlock. Until then, GPU memory % is hidden. GPU peak utilization needs no map and is shown.
     */
    usage: {
      presentSql: "`MaxRSSBytes` IS NOT NULL",
      since: "2026-04-01",
      sinceText: "jobs that finished on or after 2026-04-01",
      beforeText: "anything that finished before 2026-04-01",
      sinceBasis: "finished",
      memUsedBytesSql: "`MaxRSSBytes`",
      memReqBytesSql: "`ReqMemBytes`",
      cpuSecondsSql: YEN_CPU_SECONDS,
      // No RESIZING jobs on Sherlock as of 2026-10-10, but the guard costs nothing if one appears.
      // Sherlock's longest jobs run 7 days, the same as the Yen's `long` partition.
      resized: { state: "RESIZING", withinDays: 7 },
      cpuMaxPct: 105,
      gpuUtilSql: "`GPUUtil`",
      gpuMemBytesSql: "`GPUMemBytes`",
      gpuMinSeconds: 30,
      gpuModels: [],
    },

    /**
     * The Yen's markers, unchanged: they are paths the agents create, not anything site-specific.
     * 3,831 Claude Code and 2 Codex jobs in the table as of 2026-10-10.
     */
    agentDetection: {
      columns: ["workDir", "submitLine"],
      agents: [
        { label: "claude-code", pattern: "(/tmp/claude-[0-9]+/|[.]claude/)" },
        { label: "codex", pattern: "(/tmp/codex|[.]codex/)" },
      ],
    },

    memory: { kind: "sacctReqMem" },

    tresColumnCandidates: ["AllocTRES", "ReqTRES", "ReqGRES"],

    /**
     * sacct, like squeue, records every partition a job was eligible for until it is placed.
     * As of 2026-10-10, 1,638 rows carry a comma list, all of them jobs that never started
     * (1,614 CANCELLED, 24 PENDING), and 0 of 511,935 started jobs do. So a list carries no
     * information about where work ran, and the 57 distinct lists would each show up as a
     * "partition". They all fold into one label. The jobs stay in every count.
     */
    partition: { multiValued: true, unplacedLabel: "(never placed)" },

    nodeList: {
      // "None assigned" for the 6,752 rows that never landed on a node.
      rejectValuePattern: "^None",
      rejectNamePattern: "^\\s*$|^None",
      namePattern: "^sh[0-9]",
      maxTokens: 20000,
    },

    caveat:
      "Sherlock data comes from Slurm job accounting (sacct) and covers GSB work: members of " +
      "sh_s-gsb, anyone with Yen access, and jobs charged to GSB PI accounts. Groups are Slurm " +
      "accounts. History starts 2025-12-24, because Sherlock keeps about six months. Memory, CPU " +
      "and GPU usage start with jobs that finished on or after 2026-04-01. Jobs cancelled before " +
      "they ever became eligible to run are not recorded. They used no resources.",
  },
};

export const DEFAULT_CLUSTER = "yen";

export function getCluster(id) {
  return CLUSTERS[id] || CLUSTERS[DEFAULT_CLUSTER];
}

export const CLUSTER_LIST = Object.values(CLUSTERS);
