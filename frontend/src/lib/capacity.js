/**
 * Pool capacity over time, from a cluster-config JSON (`slurm-cluster-config/1`, built on the Yen by
 * `build_cluster_config.py` and published to Redivis only when it changes).
 *
 * The JSON has the node and partition settings as a series of periods, each in force from its
 * `from` until the next one, and the node outages slurmdbd recorded (down, drained, rebooting,
 * invalid). A pool is the set of nodes in its partitions. Its capacity at an instant is the sum over
 * those nodes, minus any node in an outage at that instant: a drained node may still be finishing
 * jobs, but no waiting job can start on it. Nodes held by a maintenance reservation are out too:
 * slurmdbd records no outage for a maintenance day, but no job can start (2026-12-03, 07:00-20:26).
 *
 * All times are the cluster's zoneless local time, as `YYYY-MM-DDTHH:MM:SS`, so plain string
 * comparison orders them.
 */

/** Seconds dropped, space or `T` accepted: `2026-12-03 20:24` and `2026-12-03T20:24:31` both work. */
function norm(t) {
  const s = String(t).replace(" ", "T");
  return s.length === 10 ? `${s}T00:00:00` : s.length === 16 ? `${s}:00` : s.slice(0, 19);
}

function periodAt(periods, t) {
  let cur = null;
  for (const p of periods) {
    if (p.from <= t) cur = p;
    else break;
  }
  return cur;
}

/**
 * Reservations that take whole nodes away from everyone: `MAINT` reservations whose CPU count covers
 * all of their nodes. A class's few cores on one node is left out, since the rest of the node still
 * runs jobs. Returned as per-node records shaped like outages, with `maint: true`.
 */
export function maintenanceOutages(config, periods) {
  const out = [];
  for (const r of config.reservations ?? []) {
    if (!r.flags?.includes("MAINT") || !r.nodes?.length) continue;
    const start = norm(r.start);
    const period = periodAt(periods, start);
    if (!period) continue;
    const nodeCpus = r.nodes.reduce((s, n) => s + (period.nodes[n]?.cpus ?? 0), 0);
    if (!(r.cpu >= nodeCpus)) continue;
    for (const node of r.nodes) {
      out.push({ node, start, end: r.end ? norm(r.end) : null, state: "MAINT", reason: r.name, maint: true });
    }
  }
  return out;
}

function poolNodes(period, pool) {
  const out = new Set();
  for (const part of pool.partitions) {
    for (const n of period.partitions[part]?.nodes ?? []) out.add(n);
  }
  return out;
}

/**
 * Capacity segments for each pool over [from, to): `{pool, from, to, cpus, memMB, gpus, down, maint}`,
 * where `down` lists the pool's nodes out at the time and `maint` those of them held for maintenance. Adjacent segments with the same totals are
 * merged. Time before the first period has no segment, so no hour there is ever judged.
 */
export function capacitySegments(config, pools, from, to) {
  const lo = norm(from);
  const hi = norm(to);
  const periods = [...config.periods].map((p) => ({ ...p, from: norm(p.from) }));
  periods.sort((a, b) => (a.from < b.from ? -1 : 1));
  const outages = config.outages
    .map((o) => ({ ...o, start: norm(o.start), end: o.end ? norm(o.end) : null }))
    .concat(maintenanceOutages(config, periods))
    .filter((o) => o.start < hi && (o.end === null || o.end > lo));

  const cuts = new Set([lo]);
  for (const p of periods) if (p.from > lo && p.from < hi) cuts.add(p.from);
  for (const o of outages) {
    if (o.start > lo) cuts.add(o.start);
    if (o.end && o.end < hi) cuts.add(o.end);
  }
  const edges = [...cuts].sort();
  edges.push(hi);

  const out = [];
  for (const pool of pools) {
    let prev = null;
    for (let i = 0; i < edges.length - 1; i++) {
      const t = edges[i];
      const period = periodAt(periods, t);
      if (!period) continue;
      const nodes = poolNodes(period, pool);
      const active = outages.filter((o) => nodes.has(o.node) && o.start <= t && (o.end === null || o.end > t));
      const down = new Set(active.map((o) => o.node));
      const maint = [...new Set(active.filter((o) => o.maint).map((o) => o.node))].sort();
      let cpus = 0;
      let memMB = 0;
      let gpus = 0;
      for (const n of nodes) {
        if (down.has(n)) continue;
        const spec = period.nodes[n];
        cpus += spec.cpus;
        memMB += spec.mem_mb;
        gpus += spec.gpus;
      }
      const seg = { pool: pool.id, from: t, to: edges[i + 1], cpus, memMB, gpus, down: [...down].sort(), maint };
      if (prev && prev.to === seg.from && prev.cpus === cpus && prev.memMB === memMB && prev.gpus === gpus
          && prev.down.join() === seg.down.join() && prev.maint.join() === seg.maint.join()) {
        prev.to = seg.to;
      } else {
        out.push(seg);
        prev = seg;
      }
    }
  }
  return out;
}

/** The fixed capacities in `clusters.js`, as one open-ended segment per pool. */
export function fallbackSegments(pools) {
  return pools.map((p) => ({
    pool: p.id, from: "1970-01-01T00:00:00", to: "9999-12-31T00:00:00",
    cpus: p.fallback.cpus, memMB: p.fallback.memMB, gpus: p.fallback.gpus, down: [], maint: [],
  }));
}

const ms = (t) => Date.parse(`${norm(t)}Z`);
const DAY_MS = 86400e3;

/**
 * Time-weighted daily averages of `segments`, for each day in [startDay, endDay):
 * `Map(day -> {[pool]: {cpus, memMB, gpus}})`. A day a segment only partly covers counts that part.
 */
export function dailyAverages(segments, startDay, endDay) {
  const out = new Map();
  const t0 = ms(startDay);
  const t1 = ms(endDay);
  for (let t = t0; t < t1; t += DAY_MS) out.set(new Date(t).toISOString().slice(0, 10), {});
  for (const s of segments) {
    const a = Math.max(ms(s.from), t0);
    const b = Math.min(ms(s.to), t1);
    for (let d = Math.floor((a - t0) / DAY_MS) * DAY_MS + t0; d < b; d += DAY_MS) {
      const w = (Math.min(b, d + DAY_MS) - Math.max(a, d)) / DAY_MS;
      if (w <= 0) continue;
      const day = out.get(new Date(d).toISOString().slice(0, 10));
      const acc = (day[s.pool] ??= { cpus: 0, memMB: 0, gpus: 0 });
      acc.cpus += w * s.cpus;
      acc.memMB += w * s.memMB;
      acc.gpus += w * s.gpus;
    }
  }
  return out;
}

/** Totals over a period's nodes in `pool` (all nodes when `pool` is omitted). */
export function periodTotals(period, pool) {
  const nodes = pool ? poolNodes(period, pool) : new Set(Object.keys(period.nodes));
  const t = { nodes: 0, cpus: 0, memMB: 0, gpus: 0 };
  for (const n of nodes) {
    const spec = period.nodes[n];
    if (!spec) continue;
    t.nodes += 1;
    t.cpus += spec.cpus;
    t.memMB += spec.mem_mb;
    t.gpus += spec.gpus;
  }
  return t;
}

/** The period in force at time `t`, or null before the first. */
export function configAt(config, t) {
  const periods = [...config.periods].sort((a, b) => (norm(a.from) < norm(b.from) ? -1 : 1));
  return periodAt(periods.map((p) => ({ ...p, from: norm(p.from) })), norm(t));
}
