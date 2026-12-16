/**
 * Stand-in for `useRedivisQuery` during the smoke test: returns one canned result per cache-key
 * name, never loading, so every tab renders its full, data-populated branch.
 *
 * The rows are small but shaped like the real query results — including nulls where the dashboard
 * shows "—" — because the crashes worth catching live in the code that turns rows into charts,
 * summaries and table cells. They are not checked for correctness; the sacct comparisons in #10
 * and #11 do that.
 *
 * A tab asking for a key with no entry here fails the run loudly, so a new query cannot silently
 * render its empty branch and pass. Add a result below when you add a `ck(cluster, "name", …)`.
 */
const day = "2026-09-01";
const day2 = "2026-09-02";

const job = (id, extra = {}) => ({
  JobID: id, JobName: "j", User: "alice", Partition: "normal", State: "COMPLETED", NCPUS: 4,
  ElapsedRaw: 3600, Submit: `${day}T10:00:00`, Start: `${day}T10:01:00`, End: `${day}T11:01:00`,
  NodeList: "yen-gpu2", Agent: null, ReqMem_GB: 16, gpu_count: 1, wait_seconds: 60,
  mem_used_pct: 12.5, cpu_used_pct: 40, gpu_util_pct: 88, gpu_mem_pct: 30,
  ...extra,
});

const summary = {
  total_jobs: 120, unique_users: 3, unique_partitions: 2, total_ec2_cost_usd: 42,
  state_counts: { COMPLETED: 100, FAILED: 20 },
};

export const DATA = {
  summary,
  fsummary: summary,
  jobs: {
    jobs: [
      job("1"),
      // Blank usage and a sub-1% reading exercise the "—" and "<1%" paths.
      job("2", { mem_used_pct: null, cpu_used_pct: 0.4, gpu_count: 0, gpu_util_pct: null }),
    ],
    total: 2,
    total_ec2_cost_usd: 3,
  },
  timeline: { granularity: "day", data: [{ period: day, count: 70 }, { period: day2, count: 50 }] },
  wait: {
    granularity: "day",
    data: [{ period: day, avg_wait_minutes: 3, median_wait_minutes: 1, max_wait_minutes: 90 }],
  },
  filters: {
    users: ["alice", "bob"], partitions: ["normal", "gpu"], states: ["COMPLETED"], groups: ["g1"],
    nodes: ["yen-gpu2"], nodesTruncated: false,
  },
  cluster: {
    cpu_by_partition: [{
      Partition: "normal", job_count: 100, total_cpus: 400, cpu_hours: 400, avg_cpus_per_job: 4, avg_mem_gb: 16,
      avg_elapsed_seconds: 3600, avg_wait_seconds: 60, ec2_cost_usd: 30,
    }],
    partitions: { normal: 100, gpu: 20 },
    nodes_used: 5,
    nodes_truncated: false,
  },
  users: [
    {
      User: "alice", Group: "g1", job_count: 100, total_cpus: 400, total_elapsed: 360000,
      cpu_hours: 400, ec2_cost_usd: 30, total_wait_hours: 1, usage_jobs: 90, mem_weighted_pct: 40,
      mem_unused_gib_hours: 1000, cpu_weighted_pct: 55, cpu_idle_hours: 180, gpu_hours: 10,
      gpu_idle_hours: 2,
    },
    {
      // A user with no measured jobs: every usage column null or zero.
      User: "bob", Group: "g1", job_count: 20, total_cpus: 20, total_elapsed: 7200, cpu_hours: 2,
      ec2_cost_usd: 1, total_wait_hours: 0, usage_jobs: 0, mem_weighted_pct: null,
      mem_unused_gib_hours: 0, cpu_weighted_pct: null, cpu_idle_hours: 0, gpu_hours: 0,
      gpu_idle_hours: 0,
    },
  ],
  groups: [{ Group: "g1", job_count: 120, user_count: 2, total_cpus: 420, cpu_hours: 402, total_wait_hours: 1 }],
  usersPeriod: {
    granularity: "month",
    dimension: "partition",
    data: [
      { period: day, Segment: "normal", unique_users: 2 },
      { period: day, Segment: "gpu", unique_users: 1 },
    ],
  },
  agentSummaries: [
    { agent: "claude-code", job_count: 3, unique_users: 1, cpu_hours: 2, first_submit: day, last_submit: day2, ec2_cost_usd: 1 },
    { agent: null, job_count: 117, unique_users: 3, cpu_hours: 400, first_submit: day, last_submit: day2, ec2_cost_usd: 41 },
  ],
  agentsPeriod: {
    granularity: "month",
    data: [{ period: day, agent: "claude-code", job_count: 3, unique_users: 1 }],
  },
  agentUsers: [{ User: "alice", agent: "claude-code", job_count: 3, cpu_hours: 2, last_submit: day2 }],
  utilization: {
    summary: {
      jobs_in_range: 120, mem_jobs: 90, mem_median: 3.1, mem_weighted: 0.38,
      mem_unused_gib_hours: 1000, cpu_jobs: 88, cpu_median: 30, cpu_weighted: 0.6,
      cpu_idle_hours: 180, gpu_jobs: 5, gpu_util_median: 42, gpu_hours: 10, gpu_idle_hours: 2,
      gpu_mem_jobs: 5, gpu_mem_median: 6.8, gpu_mem_weighted: 0.6,
    },
    histogram: [
      { metric: "mem", bin: 0, jobs: 60 }, { metric: "mem", bin: 3, jobs: 30 },
      { metric: "cpu", bin: 4, jobs: 88 }, { metric: "gpu_util", bin: 9, jobs: 5 },
      { metric: "gpu_mem", bin: 0, jobs: 5 },
    ],
  },
  utilJobs: { jobs: [job("1")], total: 1 },
  overview: {
    unit: "week",
    load: [
      { day: "2026-08-30", pool: "cpu", cpu: 1800.5, mem_mb: 9e6, gpu: 0 },
      { day: "2026-08-30", pool: "gpu", cpu: 90, mem_mb: 3e5, gpu: 6.5 },
      { day: "2026-08-31", pool: "cpu", cpu: 2100, mem_mb: 1e7, gpu: 0 },
    ],
    users: [
      { period: "2026-08-23", users: 40, new_users: 2 },
      { period: "2026-08-30", users: 35, new_users: 0 },
    ],
    totals: { users: 52, new_users: 2, records_start: "2024-08-01", through: "2026-08-31" },
    // A small cluster config: one node added mid-range, a QOS change, and an outage taking out the
    // whole CPU pool, so the change list, outage tile and size chart all get rows.
    config: {
      file: "yen_cluster_config_20260901T0600.json",
      config: {
        schema: "slurm-cluster-config/1",
        cluster: "yen",
        periods: [
          {
            from: "2026-01-01T00:00:00", source: "git",
            nodes: { yen10: { cpus: 256, mem_mb: 1031580, gpus: 0 }, "yen-gpu1": { cpus: 64, mem_mb: 257360, gpus: 4 } },
            partitions: {
              normal: { nodes: ["yen10"], max_time: "2-00:00:00", qos: "normal" },
              gpu: { nodes: ["yen-gpu1"], max_time: "1-00:00:00", qos: "gpu" },
            },
          },
          {
            from: "2026-08-30T12:00:00", source: "scontrol",
            nodes: {
              yen10: { cpus: 256, mem_mb: 1031580, gpus: 0 },
              yen11: { cpus: 512, mem_mb: 1547470, gpus: 0 },
              "yen-gpu1": { cpus: 64, mem_mb: 257360, gpus: 4 },
            },
            partitions: {
              normal: { nodes: ["yen10", "yen11"], max_time: "2-00:00:00", qos: "normal" },
              gpu: { nodes: ["yen-gpu1"], max_time: "1-00:00:00", qos: "gpu" },
            },
          },
        ],
        cluster_tres: [{ from: "2026-01-22T00:00:00", to: null, cpu: 320, mem_mb: 1, gpu: 4, node: 2 }],
        qos: {
          normal: { priority: 0, max_tres_pu: { cpu: 1024, mem_mb: 3072000, gpu: 2 }, max_jobs_pu: 150, max_submit_pu: 1024, max_wall_min: null, grp_tres: {} },
          gpu: { priority: 300, max_tres_pu: { gpu: 4 }, max_jobs_pu: 5, max_submit_pu: 20, max_wall_min: 1440, grp_tres: {} },
        },
        qos_changes: [
          { time: "2026-01-22T11:54:32", action: "modify", qos: "normal", set: { max_tres_pu: { cpu: 512 }, max_jobs_pu: 100 } },
          { time: "2026-08-30T16:59:09", action: "modify", qos: "normal", set: { max_tres_pu: { cpu: 1024, mem_mb: 3072000, gpu: 2 }, max_jobs_pu: 150 } },
        ],
        outages: [
          { node: "yen10", start: "2026-08-24T00:24:50", end: "2026-08-24T10:48:12", state: "DOWN*", reason: "Not responding" },
          { node: "yen-gpu1", start: "2026-08-31T09:00:00", end: null, state: "DRAIN", reason: "testing" },
        ],
      },
    },
  },
  crankiness: {
    users: [
      { week: "2026-08-23", User: "alice", starved_hours: 30, system_wait_hours: 0, selfq_hours: 5,
        cap_hours: 0, oom_jobs: 1, oom_core_hours: 12.5, gave_up_jobs: 0, interrupted_jobs: 0 },
      { week: "2026-08-23", User: "bob", starved_hours: 0, system_wait_hours: 0, selfq_hours: 40,
        cap_hours: 3, oom_jobs: 0, oom_core_hours: 0, gave_up_jobs: 0, interrupted_jobs: 0 },
      { week: "2026-08-30", User: "alice", starved_hours: 2, system_wait_hours: 26, selfq_hours: 0,
        cap_hours: 0, oom_jobs: 0, oom_core_hours: 0, gave_up_jobs: 2, interrupted_jobs: 1 },
    ],
    daily: [
      { day: day, state: "starved", user_hours: 20, users: 2 },
      { day: day, state: "selfq", user_hours: 40, users: 1 },
      { day: day2, state: "nodes", user_hours: 10, users: 1 },
      { day: day2, state: "notfull", user_hours: 1, users: 1 },
      { day: day2, state: "cap", user_hours: 3, users: 1 },
    ],
    hogs: [
      { User: "bob", pool: "cpu", hours_over: 30, avg_held_share: 0.18, avg_fair_share: 0.05, avg_starved_users: 3.2 },
    ],
    asOf: "2026-09-21T23:00:00",
    capacity: {
      source: "config", file: "yen_cluster_config_20261215T1147.json",
      segments: [{ pool: "cpu", from: "2026-08-23T00:00:00", to: "2026-09-22T00:00:00", cpus: 2432, memMB: 1, gpus: 0, down: [] }],
    },
  },
};

/** Cache-key names the tabs asked for, so the runner can report what was exercised. */
export const requested = new Set();

export function useRedivisQuery(_queryFn, cacheKey) {
  if (!cacheKey) return { data: null, loading: false, error: null };
  // Keys are built by `ck(cluster, name, …)`: "<cluster>_<name>_…".
  const name = cacheKey.split("_")[1];
  requested.add(name);
  if (!(name in DATA)) {
    throw new Error(`smoke/mock-query.js has no result for query "${name}" — add one to DATA`);
  }
  return { data: DATA[name], loading: false, error: null };
}
