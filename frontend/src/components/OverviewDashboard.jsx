import { useMemo } from "react";
import { useRedivisQuery } from "../hooks/useRedivisQuery";
import { getOverview, ck } from "../redivis/queries";
import { formatPeriod } from "../lib/periods";
import {
  capacitySegments,
  fallbackSegments,
  dailyAverages,
  periodTotals,
  configAt,
} from "../lib/capacity";
import LoadingProgress from "./LoadingProgress";
import { StatTile, Card, TooltipBox, Swatches } from "./Panels";
import {
  AreaChart,
  Area,
  ComposedChart,
  Line,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ReferenceArea,
  Cell,
} from "recharts";
import ChartFigure, { fmtCount, peak } from "./ChartFigure";

/**
 * Colours. One hue per job, so a colour means the same thing in every chart on the tab:
 * blue is work in use (and CPU nodes), teal GPU nodes, orange new users. Both pairs that ever share
 * a chart pass the palette validator against the white card: blue/teal (normal-vision ΔE 17.2) and
 * blue/orange (CVD ΔE 23.4). Capacity lines are ink, not a hue, because they are reference, not data.
 */
const BLUE = "#006CB8";
const TEAL = "#279989";
const ORANGE = "#B36700";
const INK = "#2E2D29";
const GREY = "#8F9396";
const AXIS = { fontSize: 11, fill: "#53565A" };

const num = (v) => Number(v) || 0;
const DAY_MS = 86400e3;

function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function dayStr(v) {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

const msOf = (t) => Date.parse(`${String(t).replace(" ", "T").slice(0, 19)}${String(t).length === 10 ? "T00:00:00" : ""}Z`);

function fmtDate(t, withYear = true) {
  return new Date(msOf(t)).toLocaleDateString("en-US", {
    month: "short", day: "numeric", ...(withYear ? { year: "numeric" } : {}), timeZone: "UTC",
  });
}

function fmtTime(t) {
  return new Date(msOf(t)).toLocaleString("en-US", {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC",
  });
}

function fmtMem(mb) {
  if (mb == null) return "—";
  // Limits are set in whole GB (Slurm's 3000G is 3,072,000 MB): keep them in GB, as Slurm shows them.
  if (mb % 1024 === 0 && mb < 10000 * 1024) return `${fmtCount(mb / 1024)} GB`;
  const tb = mb / 1024 / 1024;
  if (tb >= 1) return `${tb.toFixed(tb >= 10 ? 0 : 1)} TB`;
  return `${fmtCount(mb / 1024)} GB`;
}

function fmtPct(part, whole) {
  if (!whole) return "—";
  return `${Math.round((100 * part) / whole)}%`;
}

function fmtWall(min) {
  if (min == null) return "—";
  if (min % 1440 === 0) return `${min / 1440} day${min === 1440 ? "" : "s"}`;
  if (min % 60 === 0) return `${min / 60} h`;
  return `${min} min`;
}

/** Slurm's `D-HH:MM:SS` / `HH:MM:SS` / `MM:SS` time limit in minutes; null for UNLIMITED or blank. */
function slurmTimeMin(t) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(t ?? ""));
  if (!m) return null;
  return (+(m[1] || 0)) * 1440 + (+(m[2] || 0)) * 60 + (+m[3]) + Math.round((+m[4]) / 60);
}

/**
 * The run-time limit a QOS without its own `max_wall_min` gets: the time limit of the partition
 * that uses it as its QOS, else of the partitions that allow it.
 * `{min, via}`, or null when no partition offers the QOS.
 */
function partitionLimit(period, qos) {
  const parts = Object.entries(period?.partitions ?? {});
  const own = parts.filter(([, p]) => p.qos === qos);
  const offered = own.length ? own : parts.filter(([, p]) => (p.allow_qos ?? []).includes(qos));
  if (!offered.length) return null;
  const mins = offered.map(([, p]) => slurmTimeMin(p.max_time)).filter((x) => x != null);
  return { min: mins.length ? Math.max(...mins) : null, via: offered.map(([n]) => n).join(", ") };
}

function fmtHours(msSpan) {
  const h = msSpan / 3600e3;
  return h < 1 ? `${Math.round(h * 60)} min` : `${h < 10 ? h.toFixed(1) : Math.round(h)} h`;
}

function fmtTres(t) {
  if (!t || !Object.keys(t).length) return "—";
  const parts = [];
  if (t.cpu != null) parts.push(`${fmtCount(t.cpu)} CPUs`);
  if (t.mem_mb != null) parts.push(fmtMem(t.mem_mb));
  if (t.gpu != null) parts.push(`${t.gpu} GPU${t.gpu === 1 ? "" : "s"}`);
  return parts.join(", ") || "—";
}

// ---------------------------------------------------------------------------------- changes

/** How each QOS field reads in the change list. TRES limits are split per resource. */
const QOS_FIELDS = {
  max_tres_pu: { label: "per user", tres: true },
  grp_tres: { label: "QOS-wide", tres: true },
  min_tres_pj: { label: "per-job minimum", tres: true },
  max_tres_run_mins_pu: { label: "per-user running CPU-minutes", tres: true, plain: true },
  max_jobs_pu: { label: "running jobs per user" },
  max_submit_pu: { label: "queued jobs per user" },
  max_wall_min: { label: "max run time", fmt: fmtWall },
  priority: { label: "priority" },
  max_jobs_accrue_pu: { label: "jobs gaining priority per user" },
};
const TRES_LABEL = { cpu: "CPUs", mem_mb: "memory", gpu: "GPUs" };

function tresValue(key, v, plain) {
  if (v == null) return "none";
  if (plain) return fmtCount(v);
  return key === "mem_mb" ? fmtMem(v) : fmtCount(v);
}

/** One QOS change as a sentence, given the settings before it. */
function describeQosChange(ch, before) {
  if (ch.action === "add") return `QOS ${ch.qos} created`;
  if (ch.action === "remove") return `QOS ${ch.qos} removed`;
  const parts = [];
  for (const [field, after] of Object.entries(ch.set)) {
    const spec = QOS_FIELDS[field];
    if (!spec) continue;
    const prev = before?.[field];
    if (spec.tres) {
      const keys = new Set([...Object.keys(prev || {}), ...Object.keys(after || {})]);
      for (const k of keys) {
        if (!TRES_LABEL[k]) continue;
        const a = prev?.[k];
        const b = after?.[k];
        if (a === b) continue;
        const what = spec.plain ? spec.label : `${spec.label} ${TRES_LABEL[k]}`;
        parts.push(a == null ? `${what} capped at ${tresValue(k, b, spec.plain)}` : `${what} ${tresValue(k, a, spec.plain)} → ${tresValue(k, b, spec.plain)}`);
      }
    } else if (prev !== after) {
      const f = spec.fmt || ((v) => (v == null ? "none" : fmtCount(v)));
      parts.push(prev === undefined ? `${spec.label} set to ${f(after)}` : `${spec.label} ${f(prev)} → ${f(after)}`);
    }
  }
  return parts.length ? `QOS ${ch.qos}: ${parts.join("; ")}` : null;
}

/** Node and partition differences between two config periods, as short sentences. */
function describeConfigChange(prev, cur) {
  const out = [];
  const prevNodes = prev.nodes;
  const curNodes = cur.nodes;
  const partsOf = (p, n) => Object.keys(p.partitions).filter((k) => p.partitions[k].nodes.includes(n)).sort();
  for (const n of Object.keys(curNodes).sort()) {
    const s = curNodes[n];
    if (!prevNodes[n]) {
      const where = partsOf(cur, n);
      out.push(`Added ${n} (${s.cpus} CPUs, ${fmtMem(s.mem_mb)}${s.gpus ? `, ${s.gpus} GPUs` : ""})${where.length ? ` to ${where.join(", ")}` : ""}`);
      continue;
    }
    const p = prevNodes[n];
    if (p.cpus !== s.cpus) out.push(`${n}: ${p.cpus} → ${s.cpus} CPUs`);
    if (p.gpus !== s.gpus) out.push(`${n}: ${p.gpus} → ${s.gpus} GPUs`);
    if (Math.abs(p.mem_mb - s.mem_mb) > 0.05 * p.mem_mb) out.push(`${n}: memory ${fmtMem(p.mem_mb)} → ${fmtMem(s.mem_mb)}`);
    const a = partsOf(prev, n).join(", ");
    const b = partsOf(cur, n).join(", ");
    if (a !== b) out.push(`${n} moved from ${a || "no partition"} to ${b || "no partition"}`);
  }
  for (const n of Object.keys(prevNodes).sort()) {
    if (!curNodes[n]) out.push(`Removed ${n} (${prevNodes[n].cpus} CPUs)`);
  }
  for (const name of Object.keys(cur.partitions).sort()) {
    const a = prev.partitions[name];
    const b = cur.partitions[name];
    if (!a) {
      out.push(`New partition ${name}`);
      continue;
    }
    if (a.max_time !== b.max_time && a.max_time && b.max_time) out.push(`${name}: max run time ${a.max_time} → ${b.max_time}`);
    if (a.def_mem_per_cpu !== b.def_mem_per_cpu && a.def_mem_per_cpu && b.def_mem_per_cpu) {
      out.push(`${name}: default memory per CPU ${fmtCount(a.def_mem_per_cpu)} → ${fmtCount(b.def_mem_per_cpu)} MB`);
    }
    if (a.qos !== b.qos && a.qos && b.qos) out.push(`${name}: QOS ${a.qos} → ${b.qos}`);
  }
  for (const name of Object.keys(prev.partitions)) {
    if (!cur.partitions[name]) out.push(`Partition ${name} removed`);
  }
  return out;
}

/**
 * Stretches when a pool had less than half its installed CPUs, merged across pools when they
 * overlap. Shorter than 30 minutes is dropped: Slurm logs a node as down for seconds at a time while
 * it reboots.
 */
function majorOutages(config, pools, avail) {
  const per = [];
  for (const pool of pools) {
    let cur = null;
    for (const s of avail.filter((x) => x.pool === pool.id)) {
      const inst = periodTotals(configAt(config, s.from), pool).cpus;
      const bad = inst > 0 && s.cpus < 0.5 * inst;
      const maint = (s.maint ?? []).length > 0;
      if (bad && cur && cur.to === s.from) {
        cur.to = s.to;
        cur.min = Math.min(cur.min, s.cpus);
        cur.maint = cur.maint || maint;
      } else if (bad) {
        cur = { pools: [pool], from: s.from, to: s.to, min: s.cpus, inst, maint };
        per.push(cur);
      } else {
        cur = null;
      }
    }
  }
  const long = per.filter((o) => msOf(o.to) - msOf(o.from) >= 30 * 60e3).sort((a, b) => (a.from < b.from ? -1 : 1));
  const merged = [];
  for (const o of long) {
    const last = merged.at(-1);
    if (last && o.from < last.to) {
      last.to = o.to > last.to ? o.to : last.to;
      last.pools.push(...o.pools);
      last.all = last.all && o.min === 0;
      last.maint = last.maint || o.maint;
    } else {
      merged.push({ ...o, pools: [...o.pools], all: o.min === 0 });
    }
  }
  return merged.map((o) => {
    const both = o.pools.length >= pools.length;
    const span = fmtHours(msOf(o.to) - msOf(o.from));
    if (o.maint) {
      const scope = both ? "whole cluster" : o.pools[0].label.replace(/ \(.*\)$/, "");
      return { at: o.from, kind: "maint", text: `Maintenance: ${scope} reserved for ${span}` };
    }
    const what = both
      ? o.all ? "Whole cluster down" : "Most of the cluster down"
      : `${o.all ? "All" : "Most"} ${o.pools[0].label.replace(/ \(.*\)$/, "")} down`;
    return { at: o.from, kind: "outage", text: `${what} for ${span}` };
  });
}

// ---------------------------------------------------------------------------------- tooltips

function BusyTooltip({ active, payload, unit }) {
  if (!active || !payload?.length) return null;
  const r = payload[0].payload;
  return (
    <TooltipBox>
      <div className="font-medium">{r.week ? `Week of ${fmtDate(r.day)}` : fmtDate(r.day)}</div>
      <div className="tabular-nums">
        In use: {fmtCount(r.inUse)} {unit} ({fmtPct(r.inUse, r.available)} of available)
      </div>
      <div className="tabular-nums">Available: {fmtCount(r.available)} {unit}</div>
      {r.installed !== r.available && <div className="tabular-nums">Installed: {fmtCount(r.installed)} {unit}</div>}
      {r.second && <div className="tabular-nums text-cool-grey">{r.second}</div>}
    </TooltipBox>
  );
}

function SizeTooltip({ active, payload }) {
  if (!active || !payload?.length) return null;
  const r = payload[0].payload;
  return (
    <TooltipBox>
      <div className="font-medium">From {fmtDate(r.from)}</div>
      <div className="tabular-nums">
        {r.total.nodes} nodes · {fmtCount(r.total.cpus)} CPUs · {fmtMem(r.total.memMB)} · {r.total.gpus} GPUs
      </div>
      <div className="tabular-nums text-cool-grey">
        CPU nodes {fmtCount(r.cpu)} CPUs · GPU nodes {fmtCount(r.gpu)} CPUs
      </div>
    </TooltipBox>
  );
}

function UsersTooltip({ active, payload, label, unit }) {
  if (!active || !payload?.length) return null;
  const r = payload[0].payload;
  return (
    <TooltipBox>
      <div className="font-medium">{formatPeriod(label, unit)}</div>
      <div className="tabular-nums">{fmtCount(r.users)} users</div>
      {r.newUsers == null ? (
        <div className="text-cool-grey">Too close to the start of the records to tell who was new</div>
      ) : (
        <div className="tabular-nums">{fmtCount(r.newUsers)} new: first job on the cluster</div>
      )}
      {r.partial && <div className="text-cool-grey">Partial {unit}: data runs through {fmtDate(r.through)}</div>}
    </TooltipBox>
  );
}

// ---------------------------------------------------------------------------------- charts

/** Daily rows averaged by week (Sunday start), for ranges too long to read day by day. */
function weekly(series) {
  const out = new Map();
  for (const r of series) {
    const d = new Date(`${r.day}T00:00:00Z`);
    const wk = addDays(r.day, -d.getUTCDay());
    if (!out.has(wk)) out.set(wk, { day: wk, n: 0, rows: [] });
    out.get(wk).rows.push(r);
  }
  return [...out.values()].map(({ day, rows }) => {
    const avg = (k) => rows.reduce((s, r) => s + num(r[k]), 0) / rows.length;
    const keys = ["inUse", "available", "installed", "memInUse", "memAvail", "cpuInUse", "cpuAvail"];
    const row = { day, week: true };
    for (const k of keys) row[k] = avg(k);
    return row;
  });
}

function BusyChart({ series: daily, unit, color, summary, secondLabel }) {
  const long = daily.length > 120;
  const series = (long ? weekly(daily) : daily).map((r) => ({ ...r, second: secondLabel(r) }));
  return (
    <>
      <Swatches
        items={[
          { label: `${unit} in use (${long ? "weekly" : "daily"} average)`, color },
          { label: "Available (installed, minus nodes down, drained or in maintenance)", color: INK, line: true },
          { label: "Installed", color: GREY, line: true, dashed: true },
        ]}
      />
      <ChartFigure summary={summary}>
        <ResponsiveContainer width="100%" height={230}>
          <ComposedChart data={series} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid stroke="#E5E5E5" vertical={false} />
            <XAxis
              dataKey="day"
              tick={AXIS}
              minTickGap={24}
              tickFormatter={(v) => (long ? formatPeriod(v, "month") : fmtDate(v, false))}
            />
            <YAxis tick={AXIS} width={48} tickFormatter={fmtCount} allowDecimals={false} />
            <Tooltip content={<BusyTooltip unit={unit} />} />
            <Area isAnimationActive={false} type="step" dataKey="inUse" stroke={color} strokeWidth={2} fill={color} fillOpacity={0.25} />
            <Line isAnimationActive={false} type="step" dataKey="installed" stroke={GREY} strokeWidth={1.5} strokeDasharray="4 3" dot={false} />
            <Line isAnimationActive={false} type="step" dataKey="available" stroke={INK} strokeWidth={2} dot={false} />
          </ComposedChart>
        </ResponsiveContainer>
      </ChartFigure>
    </>
  );
}

// ---------------------------------------------------------------------------------- dashboard

/**
 * The Overview tab: how big the cluster was, how busy, and how many people used it, over the date
 * range, with what changed along the way.
 *
 * Size and capacity come from the cluster-config JSON (see `lib/capacity.js`); work in use comes
 * from sacct. Busy is allocation, not efficiency: a CPU a job reserved and left idle counts as in
 * use here (the Utilization tab measures what jobs actually used).
 */
export default function OverviewDashboard({ cluster, startDate, endDate, node, group }) {
  const pools = cluster.pools;

  const { data, loading, error } = useRedivisQuery(
    () => getOverview(cluster, startDate, endDate),
    ck(cluster, "overview", startDate, endDate),
  );

  const view = useMemo(() => {
    if (!data || !data.totals) return null;
    const cfg = data.config?.config ?? null;
    const through = dayStr(data.totals.through);
    const end = addDays(through < endDate ? through : endDate, 1); // exclusive
    const start = startDate;
    const avail = cfg ? capacitySegments(cfg, pools, start, end) : fallbackSegments(pools);
    const installed = cfg ? capacitySegments({ ...cfg, outages: [], reservations: [] }, pools, start, end) : fallbackSegments(pools);
    const availDaily = dailyAverages(avail, start, end);
    const instDaily = dailyAverages(installed, start, end);

    const load = new Map();
    for (const r of data.load) {
      const d = dayStr(r.day);
      if (!load.has(d)) load.set(d, {});
      load.get(d)[r.pool] = r;
    }
    const days = [...availDaily.keys()];
    const seriesFor = (poolId, key, capKey) =>
      days.map((day) => ({
        day,
        inUse: num(load.get(day)?.[poolId]?.[key]),
        available: availDaily.get(day)?.[poolId]?.[capKey] ?? 0,
        installed: instDaily.get(day)?.[poolId]?.[capKey] ?? 0,
        memInUse: num(load.get(day)?.[poolId]?.mem_mb),
        memAvail: availDaily.get(day)?.[poolId]?.memMB ?? 0,
        cpuInUse: num(load.get(day)?.[poolId]?.cpu),
        cpuAvail: availDaily.get(day)?.[poolId]?.cpus ?? 0,
      }));
    const sum = (rows, k) => rows.reduce((s, r) => s + num(r[k]), 0);
    const cpuSeries = seriesFor("cpu", "cpu", "cpus");
    const gpuSeries = seriesFor("gpu", "gpu", "gpus");

    // Size, then and now. Before the config's first period there is nothing to say.
    const atStart = cfg ? configAt(cfg, `${start}T00:00:00`) : null;
    const atEnd = cfg ? configAt(cfg, `${addDays(end, -1)}T23:59:59`) : null;
    const sizeNow = atEnd ? periodTotals(atEnd) : null;
    const sizeThen = atStart ? periodTotals(atStart) : null;

    // Full size history, step by step, for the size chart.
    const nowMs = msOf(`${end}T00:00:00`);
    let sizePoints = [];
    if (cfg) {
      const sorted = [...cfg.periods].sort((a, b) => (a.from < b.from ? -1 : 1));
      sizePoints = sorted.map((p) => ({
        t: msOf(p.from), from: p.from,
        cpu: periodTotals(p, pools[0]).cpus, gpu: periodTotals(p, pools[1]).cpus, total: periodTotals(p),
      }));
      const last = sizePoints.at(-1);
      if (last && last.t < nowMs) sizePoints.push({ ...last, t: Math.max(nowMs, Date.now()) });
    }
    // Ticks on Jan 1 and Jul 1, so the time axis is evenly spaced.
    const sizeTicks = [];
    if (sizePoints.length) {
      const y0 = new Date(sizePoints[0].t).getUTCFullYear();
      const y1 = new Date(sizePoints.at(-1).t).getUTCFullYear();
      for (let y = y0; y <= y1; y++) {
        for (const m of [0, 6]) {
          const t = Date.UTC(y, m, 1);
          if (t >= sizePoints[0].t && t <= sizePoints.at(-1).t) sizeTicks.push(t);
        }
      }
    }

    // Capacity lost to outages, as a share of installed CPU-hours.
    const cpuHours = (segs) => segs.reduce((s, x) => s + x.cpus * (msOf(x.to) - msOf(x.from)), 0);
    const clip = (segs) =>
      segs.map((s) => ({
        ...s,
        from: s.from < `${start}T00:00:00` ? `${start}T00:00:00` : s.from,
        to: s.to > `${end}T00:00:00` ? `${end}T00:00:00` : s.to,
      })).filter((s) => s.from < s.to);
    const lostShare = cfg ? 1 - cpuHours(clip(avail)) / (cpuHours(clip(installed)) || 1) : null;
    const outageRecordsStart = cfg?.cluster_tres?.length
      ? [...cfg.cluster_tres].sort((a, b) => (a.from < b.from ? -1 : 1))[0].from.slice(0, 10)
      : null;

    // What changed in the range.
    const inRange = (t) => t >= `${start}T00:00:00` && t < `${end}T00:00:00`;
    const changes = [];
    let outages = [];
    if (cfg) {
      const sorted = [...cfg.periods].sort((a, b) => (a.from < b.from ? -1 : 1));
      for (let i = 1; i < sorted.length; i++) {
        if (!inRange(sorted[i].from)) continue;
        for (const text of describeConfigChange(sorted[i - 1], sorted[i])) {
          changes.push({ at: sorted[i].from, kind: "hardware", text });
        }
      }
      const state = {};
      for (const ch of [...cfg.qos_changes].sort((a, b) => (a.time < b.time ? -1 : 1))) {
        const before = state[ch.qos] ? { ...state[ch.qos] } : undefined;
        if (ch.action === "remove") delete state[ch.qos];
        else state[ch.qos] = { ...(state[ch.qos] || {}), ...ch.set };
        if (!inRange(ch.time)) continue;
        const text = describeQosChange(ch, before);
        if (text) changes.push({ at: ch.time, kind: "policy", text });
      }
      outages = majorOutages(cfg, pools, avail).filter((o) => inRange(o.at));
      changes.push(...outages);
    }
    changes.sort((a, b) => (a.at < b.at ? 1 : -1));

    // Users.
    const recordsStart = dayStr(data.totals.records_start);
    const warmUpEnd = addDays(recordsStart, 31);
    const binEnd = (period) => {
      if (data.unit === "day") return addDays(period, 1);
      if (data.unit === "week") return addDays(period, 7);
      const d = new Date(`${period}T00:00:00Z`);
      d.setUTCMonth(d.getUTCMonth() + 1);
      return d.toISOString().slice(0, 10);
    };
    const users = data.users.map((r) => {
      const period = dayStr(r.period);
      const early = period < warmUpEnd;
      const partial = binEnd(period) > addDays(through, 1);
      return {
        period,
        users: num(r.users),
        newUsers: early ? null : num(r.new_users),
        returning: early ? num(r.users) : num(r.users) - num(r.new_users),
        partial,
        through,
      };
    });

    const qosRows = cfg
      ? Object.entries(cfg.qos)
          .map(([name, q]) => ({
            name, ...q,
            partLimit: q.max_wall_min == null ? partitionLimit(configAt(cfg, `${end}T00:00:00`), name) : null,
            changed: [...cfg.qos_changes].filter((c) => c.qos === name).map((c) => c.time).sort().at(-1) ?? null,
          }))
          .sort((a, b) => (a.name === "normal" ? -1 : b.name === "normal" ? 1 : a.name.localeCompare(b.name)))
      : [];

    return {
      cfg, through, start, end, cpuSeries, gpuSeries, sizeNow, sizeThen, sizePoints, sizeTicks, nowMs,
      lostShare, outageRecordsStart, outages, changes, users, qosRows, recordsStart, warmUpEnd,
      cpuBusy: sum(cpuSeries, "inUse") / (sum(cpuSeries, "available") || 1),
      memBusy: sum(cpuSeries, "memInUse") / (sum(cpuSeries, "memAvail") || 1),
      gpuBusy: sum(gpuSeries, "inUse") / (sum(gpuSeries, "available") || 1),
      gpuCpuBusy: sum(gpuSeries, "cpuInUse") / (sum(gpuSeries, "cpuAvail") || 1),
    };
  }, [data, pools, startDate, endDate]);

  if (loading) {
    return (
      <LoadingProgress
        completed={0}
        total={1}
        label="Adding up the cluster day by day"
        details={["What every job held each day, the cluster's size over time, and who used it"]}
      />
    );
  }
  if (error) return <div className="text-digital-red p-4">Error: {error}</div>;
  if (!view) return null;

  const v = view;
  const pct = (x) => `${Math.round(100 * x)}%`;
  const delta = (now, then, fmt = fmtCount) => {
    if (now == null || then == null || now === then) return null;
    return `${now > then ? "+" : "−"}${fmt(Math.abs(now - then))}`;
  };
  const cpuDelta = delta(v.sizeNow?.cpus, v.sizeThen?.cpus);
  const nodeDelta = delta(v.sizeNow?.nodes, v.sizeThen?.nodes);
  const longRange = v.cpuSeries.length > 120;
  const busyPeak = peak(v.cpuSeries, "day", (r) => (r.available ? r.inUse / r.available : null));
  const gpuPeak = peak(v.gpuSeries, "day", (r) => (r.available ? r.inUse / r.available : null));
  const firstUsers = v.users[0];
  const lastFull = [...v.users].reverse().find((u) => !u.partial);
  const outagesNote =
    v.outageRecordsStart && v.start < v.outageRecordsStart
      ? ` Outage records start ${fmtDate(v.outageRecordsStart)}, so time before that counts as fully available.`
      : "";

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-lg shadow border border-black-20 text-sm text-black-su px-4 py-2.5 flex flex-wrap items-center gap-x-4 gap-y-1">
        <span>
          How big the cluster was, how busy, and who used it, {fmtDate(v.start)} to{" "}
          {fmtDate(addDays(v.end, -1))}.
        </span>
        <span className="text-cool-grey ml-auto">Data through {fmtDate(v.through)}</span>
        {(node || group) && (
          <span className="w-full text-xs text-cool-grey">
            The node and group filters don't apply here: this tab describes the whole cluster.
          </span>
        )}
        {!v.cfg && (
          <span className="w-full text-xs text-cool-grey">
            The cluster's size history couldn't be loaded, so capacity is today's node list (
            {pools[0].fallback.asOf}) throughout, and outages and changes aren't shown.
          </span>
        )}
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <StatTile
          label={`Size on ${fmtDate(addDays(v.end, -1), false)}`}
          value={v.sizeNow ? `${fmtCount(v.sizeNow.cpus)} CPUs` : "—"}
          sub={
            v.sizeNow &&
            `${v.sizeNow.nodes} nodes · ${fmtMem(v.sizeNow.memMB)} · ${v.sizeNow.gpus} GPUs` +
              (cpuDelta ? `. ${cpuDelta} CPUs, ${nodeDelta ?? "±0"} nodes since ${fmtDate(v.start, false)}` : `. No change since ${fmtDate(v.start, false)}`)
          }
        />
        <StatTile
          label="CPU nodes busy"
          value={pct(v.cpuBusy)}
          sub={`of available CPUs held by jobs, on average. Memory ${pct(v.memBusy)}.`}
        />
        <StatTile
          label="GPU nodes busy"
          value={pct(v.gpuBusy)}
          sub={`of available GPUs held by jobs, on average. CPUs ${pct(v.gpuCpuBusy)}.`}
        />
        <StatTile
          label="Users"
          value={fmtCount(data.totals.users)}
          sub={
            v.start < v.warmUpEnd
              ? "who submitted or ran a job. Range starts with the records, so new users aren't counted."
              : `who submitted or ran a job; ${fmtCount(data.totals.new_users)} new to the cluster.`
          }
        />
        <StatTile
          label="Unavailable"
          value={v.lostShare == null ? "—" : `${(100 * v.lostShare).toFixed(v.lostShare < 0.1 ? 1 : 0)}%`}
          sub={
            v.lostShare == null
              ? "Needs the cluster's size history."
              : `of installed CPU-hours: nodes down, drained or held for maintenance. ${v.outages.length} major event${v.outages.length === 1 ? "" : "s"}.`
          }
        />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Card
          className="lg:col-span-2"
          title="How big the cluster has been"
          subtitle={`CPUs installed in Slurm nodes, every change since ${v.sizePoints.length ? fmtDate(v.sizePoints[0].from) : "records began"}. The shaded band is the date range you picked.`}
        >
          {v.sizePoints.length ? (
            <>
              <Swatches items={[{ label: pools[0].label, color: BLUE }, { label: pools[1].label, color: TEAL }]} />
              <ChartFigure
                summary={`Installed CPUs: ${fmtCount(v.sizePoints[0].total.cpus)} on ${fmtDate(v.sizePoints[0].from)}, ${fmtCount(v.sizeNow?.cpus)} now.`}
              >
                <ResponsiveContainer width="100%" height={230}>
                  <AreaChart data={v.sizePoints} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke="#E5E5E5" vertical={false} />
                    <XAxis
                      dataKey="t"
                      type="number"
                      scale="time"
                      domain={["dataMin", "dataMax"]}
                      tick={AXIS}
                      ticks={v.sizeTicks}
                      tickFormatter={(t) => new Date(t).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" })}
                    />
                    <YAxis tick={AXIS} width={48} tickFormatter={fmtCount} />
                    <Tooltip content={<SizeTooltip />} />
                    <ReferenceArea x1={msOf(v.start)} x2={msOf(v.end)} fill={INK} fillOpacity={0.07} ifOverflow="hidden" />
                    <Area isAnimationActive={false} type="stepAfter" dataKey="cpu" stackId="s" stroke="#fff" strokeWidth={1.5} fill={BLUE} fillOpacity={0.85} />
                    <Area isAnimationActive={false} type="stepAfter" dataKey="gpu" stackId="s" stroke="#fff" strokeWidth={1.5} fill={TEAL} fillOpacity={0.85} />
                  </AreaChart>
                </ResponsiveContainer>
              </ChartFigure>
            </>
          ) : (
            <p className="text-sm text-cool-grey">The cluster's size history couldn't be loaded.</p>
          )}
        </Card>

        <Card title="What changed" subtitle="In the date range, newest first: nodes, QOS limits, and outages or maintenance that took out at least half a pool for 30 minutes or more.">
          {v.changes.length ? (
            <>
              <ol className="text-sm divide-y divide-black-10 lg:max-h-[17rem] overflow-y-auto pr-1">
                {v.changes.map((c, i) => (
                  <li key={`${c.at}-${i}`} className="py-1.5 grid grid-cols-[5.5rem_1fr] gap-2">
                    <span className="text-cool-grey tabular-nums">{fmtDate(c.at, longRange)}</span>
                    <span>
                      <span className="text-xs uppercase tracking-wide text-cool-grey mr-1">
                        {{ hardware: "Nodes", policy: "Limits", outage: "Outage", maint: "Maintenance" }[c.kind]}
                      </span>
                      {c.text}
                    </span>
                  </li>
                ))}
              </ol>
              {v.changes.length > 5 && (
                <p className="mt-1 text-xs text-cool-grey lg:block hidden">
                  {v.changes.length} changes. Scroll the list for older ones.
                </p>
              )}
            </>
          ) : (
            <p className="text-sm text-cool-grey">{v.cfg ? "Nothing changed in this range." : "Needs the cluster's size history."}</p>
          )}
        </Card>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card
          title={`How busy: ${pools[0].label}`}
          subtitle={`CPUs held by running jobs, against the CPUs that were up.${busyPeak ? ` Busiest day ${fmtDate(busyPeak.at)}: ${pct(busyPeak.value)}.` : ""}`}
        >
          <BusyChart
            series={v.cpuSeries}
            unit="CPUs"
            color={BLUE}
            secondLabel={(r) => `Memory: ${fmtPct(r.memInUse, r.memAvail)} of available in use`}
            summary={`CPU nodes: ${pct(v.cpuBusy)} of available CPUs in use on average.${busyPeak ? ` Peak ${pct(busyPeak.value)} on ${fmtDate(busyPeak.at)}.` : ""}`}
          />
        </Card>
        <Card
          title={`How busy: ${pools[1].label}`}
          subtitle={`GPUs held by running jobs, against the GPUs that were up.${gpuPeak ? ` Busiest day ${fmtDate(gpuPeak.at)}: ${pct(gpuPeak.value)}.` : ""}`}
        >
          <BusyChart
            series={v.gpuSeries}
            unit="GPUs"
            color={TEAL}
            secondLabel={(r) => `CPUs on GPU nodes: ${fmtPct(r.cpuInUse, r.cpuAvail)} in use`}
            summary={`GPU nodes: ${pct(v.gpuBusy)} of available GPUs in use on average.${gpuPeak ? ` Peak ${pct(gpuPeak.value)} on ${fmtDate(gpuPeak.at)}.` : ""}`}
          />
        </Card>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card
          title={`Users per ${data.unit}`}
          subtitle={`People who submitted or ran a job. New means their first job in the records, which start ${fmtDate(v.recordsStart)}. A lighter bar is a ${data.unit} the data doesn't fully cover yet.`}
        >
          <Swatches items={[{ label: "Returning", color: BLUE }, { label: "New", color: ORANGE }]} />
          <ChartFigure
            summary={`Users per ${data.unit}: ${firstUsers ? `${fmtCount(firstUsers.users)} in the first` : ""}${lastFull ? `, ${fmtCount(lastFull.users)} in the last full ${data.unit}` : ""}.`}
          >
            <ResponsiveContainer width="100%" height={230}>
              <BarChart data={v.users} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid stroke="#E5E5E5" vertical={false} />
                <XAxis dataKey="period" tick={AXIS} minTickGap={16} tickFormatter={(p) => formatPeriod(p, data.unit)} />
                <YAxis tick={AXIS} width={40} allowDecimals={false} />
                <Tooltip content={<UsersTooltip unit={data.unit} />} cursor={{ fill: "#0000000d" }} />
                <Bar isAnimationActive={false} dataKey="returning" stackId="u" fill={BLUE}>
                  {v.users.map((u) => (
                    <Cell key={u.period} fillOpacity={u.partial ? 0.45 : 1} />
                  ))}
                </Bar>
                <Bar isAnimationActive={false} dataKey="newUsers" stackId="u" fill={ORANGE} radius={[3, 3, 0, 0]}>
                  {v.users.map((u) => (
                    <Cell key={u.period} fillOpacity={u.partial ? 0.45 : 1} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </ChartFigure>
        </Card>

        <Card
          title="QOS limits now"
          subtitle="Per-user caps unless marked QOS-wide. A run time in grey with a partition name is that partition's limit, because the QOS sets none. A job runs under its partition's QOS unless it asks for another."
        >
          {v.qosRows.length ? (
            <div className="overflow-x-auto">
              <table className="w-full text-xs sm:text-sm">
                <thead>
                  <tr className="text-left text-xs text-cool-grey border-b border-black-20">
                    <th className="py-1.5 pr-2 font-medium">QOS</th>
                    <th className="py-1.5 pr-2 font-medium">Per user</th>
                    <th className="py-1.5 pr-2 font-medium text-right">Running jobs</th>
                    <th className="py-1.5 pr-2 font-medium text-right">Queued jobs</th>
                    <th className="py-1.5 pr-2 font-medium">Max run time</th>
                    <th className="py-1.5 pr-2 font-medium">QOS-wide</th>
                    <th className="py-1.5 font-medium">Last changed</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-black-10">
                  {v.qosRows.map((q) => (
                    <tr key={q.name}>
                      <td className="py-1.5 pr-2 font-medium whitespace-nowrap">{q.name}</td>
                      <td className="py-1.5 pr-2">{fmtTres(q.max_tres_pu)}</td>
                      <td className="py-1.5 pr-2 text-right tabular-nums">{q.max_jobs_pu ?? "—"}</td>
                      <td className="py-1.5 pr-2 text-right tabular-nums">{q.max_submit_pu ?? "—"}</td>
                      <td className="py-1.5 pr-2 whitespace-nowrap">
                        {q.max_wall_min != null ? (
                          fmtWall(q.max_wall_min)
                        ) : q.partLimit ? (
                          <span className="text-black-80">
                            {q.partLimit.min == null ? "none" : fmtWall(q.partLimit.min)} ({q.partLimit.via})
                          </span>
                        ) : (
                          <span className="text-black-80">no partition allows it</span>
                        )}
                      </td>
                      <td className="py-1.5 pr-2">{fmtTres(q.grp_tres)}</td>
                      <td className="py-1.5 text-cool-grey tabular-nums whitespace-nowrap">{q.changed ? fmtDate(q.changed) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-sm text-cool-grey">Needs the cluster config file.</p>
          )}
        </Card>
      </div>

      <details className="bg-white rounded-lg shadow border border-black-20 p-4 text-sm text-black-su leading-snug">
        <summary className="font-semibold cursor-pointer">How this is measured</summary>
        <div className="mt-2 space-y-2 text-cool-grey">
          <p>
            <span className="text-black-su font-medium">Size.</span> The node list over time comes
            from the cluster config file in Redivis
            {data.config?.file ? ` (${data.config.file})` : ""}. It is rebuilt daily on the Yen from
            Slurm's own settings, plus snapshots of DST's Slurm config history back to 2023, and a
            new file is added only when something changes. CPUs are as Slurm counts them
            (hyperthreads).
          </p>
          <p>
            <span className="text-black-su font-medium">Busy.</span> Each day, every running job's
            allocated CPUs, memory and GPUs are weighted by how much of the day it ran, giving the
            average held that day. That is compared with the average available: installed nodes,
            minus any Slurm recorded as down, drained or rebooting, and any held by a maintenance
            reservation (no job can start then, though slurmdbd records no outage).{outagesNote} A day can top 100%
            when jobs kept running on a node Slurm had marked as draining. Slurm sometimes leaves an
            outage open after the node is back, so an outage is cut short at the first job that
            started on that node. This measures what
            jobs reserved, not what they used: an idle CPU in a running job counts as busy. The
            Utilization tab measures use.
          </p>
          <p>
            <span className="text-black-su font-medium">Users.</span> Anyone who submitted a job or
            had one running in the period. A user is new in the period of their first job anywhere
            in the records, so periods in the first month of the records don't count anyone as new.
          </p>
          <p>
            <span className="text-black-su font-medium">What changed.</span> Node changes are dated
            by when Slurm saw the cluster's size change, or for older history, by the config commit.
            QOS changes come from Slurm's change log, which only goes back to the accounting database
            rebuild on 2026-01-22.
          </p>
        </div>
      </details>
    </div>
  );
}
