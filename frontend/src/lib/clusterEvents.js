/**
 * Events from the cluster-config JSON, for the "What changed" list and the chart markers: node and
 * partition changes, QOS changes, and major outages or maintenance. One source, so the list and the
 * markers cannot disagree.
 */
import { periodTotals, configAt } from "./capacity";

const fmtCount = (v) => Math.round(Number(v) || 0).toLocaleString();

export const msOf = (t) => Date.parse(`${String(t).replace(" ", "T").slice(0, 19)}${String(t).length === 10 ? "T00:00:00" : ""}Z`);

export function fmtMem(mb) {
  if (mb == null) return "—";
  // Limits are set in whole GB (Slurm's 3000G is 3,072,000 MB): keep them in GB, as Slurm shows them.
  if (mb % 1024 === 0 && mb < 10000 * 1024) return `${fmtCount(mb / 1024)} GB`;
  const tb = mb / 1024 / 1024;
  if (tb >= 1) return `${tb.toFixed(tb >= 10 ? 0 : 1)} TB`;
  return `${fmtCount(mb / 1024)} GB`;
}

export function fmtWall(min) {
  if (min == null) return "—";
  if (min % 1440 === 0) return `${min / 1440} day${min === 1440 ? "" : "s"}`;
  if (min % 60 === 0) return `${min / 60} h`;
  return `${min} min`;
}

/** Slurm's `D-HH:MM:SS` / `HH:MM:SS` / `MM:SS` time limit in minutes; null for UNLIMITED or blank. */
export function slurmTimeMin(t) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(t ?? ""));
  if (!m) return null;
  return (+(m[1] || 0)) * 1440 + (+(m[2] || 0)) * 60 + (+m[3]) + Math.round((+m[4]) / 60);
}

export function fmtHours(msSpan) {
  const h = msSpan / 3600e3;
  return h < 1 ? `${Math.round(h * 60)} min` : `${h < 10 ? h.toFixed(1) : Math.round(h)} h`;
}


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
    // Compared as minutes: the git history writes 2:00:00 where scontrol writes 02:00:00.
    const ta = slurmTimeMin(a.max_time);
    const tb = slurmTimeMin(b.max_time);
    if (ta != null && tb != null && ta !== tb) out.push(`${name}: max run time ${fmtWall(ta)} → ${fmtWall(tb)}`);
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
export function majorOutages(config, pools, avail) {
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
      return { at: o.from, until: o.to, kind: "maint", text: `Maintenance: ${scope} reserved for ${span}` };
    }
    const what = both
      ? o.all ? "Whole cluster down" : "Most of the cluster down"
      : `${o.all ? "All" : "Most"} ${o.pools[0].label.replace(/ \(.*\)$/, "")} down`;
    return { at: o.from, until: o.to, kind: "outage", text: `${what} for ${span}` };
  });
}


/**
 * Every event in [start, end), oldest first: `{at, kind, text, until?}`. `kind` is "hardware"
 * (nodes, partitions), "policy" (QOS), "outage" or "maint"; the last two carry `until`.
 * `avail` is the available-capacity segments for the range (`capacitySegments` with outages).
 */
export function clusterEvents(cfg, pools, avail, start, end) {
  const inRange = (t) => t >= `${start}T00:00:00` && t < `${end}T00:00:00`;
  const out = [];
  const sorted = [...cfg.periods].sort((a, b) => (a.from < b.from ? -1 : 1));
  for (let i = 1; i < sorted.length; i++) {
    if (!inRange(sorted[i].from)) continue;
    for (const text of describeConfigChange(sorted[i - 1], sorted[i])) {
      out.push({ at: sorted[i].from, kind: "hardware", text });
    }
  }
  const state = {};
  for (const ch of [...cfg.qos_changes].sort((a, b) => (a.time < b.time ? -1 : 1))) {
    const before = state[ch.qos] ? { ...state[ch.qos] } : undefined;
    if (ch.action === "remove") delete state[ch.qos];
    else state[ch.qos] = { ...(state[ch.qos] || {}), ...ch.set };
    if (!inRange(ch.time)) continue;
    const text = describeQosChange(ch, before);
    if (text) out.push({ at: ch.time, kind: "policy", text });
  }
  out.push(...majorOutages(cfg, pools, avail).filter((o) => inRange(o.at)));
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}
