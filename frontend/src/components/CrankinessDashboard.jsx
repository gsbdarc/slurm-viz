import { useMemo, useState } from "react";
import { useRedivisQuery } from "../hooks/useRedivisQuery";
import { getCrankiness, ck } from "../redivis/queries";
import { formatPeriod, parsePeriod, periodSortKey } from "../lib/periods";
import LoadingProgress from "./LoadingProgress";
import { StatTile, Card, TooltipBox } from "./Panels";
import {
  AreaChart,
  Area,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Cell,
} from "recharts";
import ChartFigure, { fmtCount, topList, sumOf } from "./ChartFigure";
import { clusterEvents } from "../lib/clusterEvents";
import { markersFor, markerLines, markerMargin, MarkerToggle, MarkerList, useMarkerShow, shownEvents } from "./EventMarkers";

/** `YYYY-MM-DD` for a day value from a query (a Date at UTC midnight, or a string). */
const dayKey = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const addDay = (d) => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
};
/** An event's zoneless local time as "Dec 3, 07:00". */
const fmtEventTime = (t) => {
  const s = String(t).replace(" ", "T");
  const d = new Date(`${s.slice(0, 19)}${s.length === 10 ? "T00:00:00" : ""}Z`);
  return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}, ${s.slice(11, 16) || "00:00"}`;
};

/**
 * How each user-hour of waiting is classified (see `crankinessCtes` in `redivis/queries.js`).
 *
 * Warm hues are the painful states, cool ones the benign, so the stacked area reads at a glance:
 * how much of the red-and-orange band there is, not which band is which. The four pass the palette
 * validator against the white card (adjacent CVD ΔE ≥ 8.8, contrast ≥ 3:1).
 */
const STATES = [
  {
    key: "starved",
    label: "Starved",
    color: "#B1040E",
    desc: "The pool was full, the user held less than their fair share, and a waiting job would have fit inside it.",
  },
  {
    key: "system",
    label: "Stuck on the system",
    color: "#B36700",
    desc: "Waiting on unavailable nodes (outage, drain, reservation), or waiting while no resource in the pool was full.",
  },
  {
    key: "selfq",
    label: "Behind own work",
    color: "#006CB8",
    desc: "The pool was full and the user already held at least their fair share.",
  },
  {
    key: "cap",
    label: "At a QOS limit",
    color: "#279989",
    desc: "Every waiting job was at a per-user or per-QOS limit.",
  },
];

/** Single-series charts: one hue, no identity to encode. */
const BAR_COLOR = "#B1040E";
const REASON_COLOR = "#006CB8";
const AXIS = { fontSize: 11, fill: "#53565A" };

const num = (v) => Number(v) || 0;

function fmtPct(part, whole) {
  if (!whole) return "—";
  return `${Math.round((100 * part) / whole)}%`;
}

function fmtShare(v) {
  if (v == null || !Number.isFinite(Number(v))) return "—";
  const p = 100 * Number(v);
  return `${p < 10 ? p.toFixed(1) : Math.round(p)}%`;
}

function asUtc(v) {
  if (v instanceof Date) return v;
  const str = String(v);
  return new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(str) ? str : `${str.replace(" ", "T")}Z`);
}

function hoursText(seconds) {
  const h = seconds / 3600;
  return `${h} h`;
}

/** The ways a user-week can be bad. Any one is enough. */
function criteriaFor(t, waitHours) {
  return [
    {
      key: "starved",
      label: `Starved ≥ ${waitHours} h`,
      test: (r) => num(r.starved_hours) >= waitHours,
    },
    {
      key: "system",
      label: `Stuck on the system ≥ ${waitHours} h`,
      test: (r) => num(r.system_wait_hours) >= waitHours,
    },
    {
      key: "oom",
      label: `Out of memory after ≥ ${hoursText(t.oomMinSeconds)}`,
      test: (r) => num(r.oom_jobs) > 0,
    },
    {
      key: "gaveUp",
      label: `Gave up after waiting ≥ ${t.gaveUpMinMinutes} min`,
      test: (r) => num(r.gave_up_jobs) > 0,
    },
    {
      key: "interrupted",
      label: "Job killed by the system",
      test: (r) => num(r.interrupted_jobs) > 0,
    },
  ];
}

function WeekTooltip({ active, payload, criteria }) {
  if (!active || !payload?.length) return null;
  const w = payload[0].payload;
  return (
    <TooltipBox>
      <div className="font-medium">
        {w.label}
        {w.partial && <span className="text-cool-grey font-normal"> · partial week</span>}
      </div>
      <div className="tabular-nums">
        {fmtCount(w.bad)} of {fmtCount(w.active)} active users ({fmtPct(w.bad, w.active)})
      </div>
      <div className="mt-1 text-cool-grey">
        {criteria.map((c) => (
          <div key={c.key} className="flex justify-between gap-3 tabular-nums">
            <span>{c.label}</span>
            <span>{fmtCount(w[c.key])}</span>
          </div>
        ))}
      </div>
    </TooltipBox>
  );
}

function DailyTooltip({ active, payload, label }) {
  if (!active || !payload?.length) return null;
  const row = payload[0].payload;
  return (
    <TooltipBox>
      <div className="font-medium">{formatPeriod(label, "day")}</div>
      {[...STATES].reverse().map((s) => (
        <div key={s.key} className="flex items-center justify-between gap-3 tabular-nums">
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: s.color }} />
            {s.label}
          </span>
          <span>{fmtCount(row[s.key])} user-h</span>
        </div>
      ))}
    </TooltipBox>
  );
}

function ReasonTooltip({ active, payload }) {
  if (!active || !payload?.length) return null;
  const r = payload[0].payload;
  return (
    <TooltipBox>
      <div className="font-medium">{r.label}</div>
      <div className="tabular-nums">
        {fmtCount(r.weeks)} user-weeks · {fmtCount(r.users)} users
      </div>
    </TooltipBox>
  );
}

/** A plain sortable table: click a header to sort, click again to flip. */
function SortableTable({ columns, rows, initialSort, limit }) {
  const [sort, setSort] = useState(initialSort);
  const [showAll, setShowAll] = useState(false);
  const sorted = useMemo(() => {
    const out = [...rows];
    const col = columns.find((c) => c.key === sort.col);
    out.sort((a, b) => {
      const av = col?.value ? col.value(a) : a[sort.col];
      const bv = col?.value ? col.value(b) : b[sort.col];
      const cmp =
        typeof av === "string" || typeof bv === "string"
          ? String(av ?? "").localeCompare(String(bv ?? ""))
          : num(av) - num(bv);
      return sort.asc ? cmp : -cmp;
    });
    return out;
  }, [rows, sort, columns]);
  const shown = showAll || !limit ? sorted : sorted.slice(0, limit);

  return (
    <div>
      <div className="overflow-x-auto max-h-[32rem] overflow-y-auto">
        <table className="w-full text-sm text-left">
          <thead className="bg-fog sticky top-0">
            <tr>
              {columns.map((col) => (
                <th
                  key={col.key}
                  title={col.title}
                  className={`px-3 py-2 font-medium text-black-su cursor-pointer select-none hover:bg-fog-dark whitespace-nowrap ${
                    col.numeric ? "text-right" : ""
                  }`}
                  onClick={() =>
                    setSort((s) => ({ col: col.key, asc: s.col === col.key ? !s.asc : !col.numeric }))
                  }
                >
                  {col.label}
                  {sort.col === col.key && (sort.asc ? " ▲" : " ▼")}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((row, i) => (
              <tr key={i} className="border-t border-black-20 hover:bg-black-10">
                {columns.map((col) => (
                  <td
                    key={col.key}
                    className={`px-3 py-1.5 whitespace-nowrap ${col.numeric ? "text-right tabular-nums" : ""}`}
                  >
                    {col.render ? col.render(row) : row[col.key]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {limit && rows.length > limit && (
        <button
          onClick={() => setShowAll((v) => !v)}
          className="mt-2 text-sm text-digital-blue hover:underline"
        >
          {showAll ? `Show top ${limit}` : `Show all ${rows.length}`}
        </button>
      )}
    </div>
  );
}

/**
 * How often users have a bad time on the cluster, and why.
 *
 * Everything is per user, not per job, so a user with 1,000 queued jobs counts once. Waiting only
 * counts as pain when the user was starved — below their fair share on a full pool — or stuck on
 * the system; waiting behind your own work, or at a QOS limit, is shown but not counted.
 */
export default function CrankinessDashboard({ cluster, startDate, endDate, node, group }) {
  const k = cluster.crankiness;
  const [waitHours, setWaitHours] = useState(k?.thresholds.waitHours ?? 24);
  const [show, setShow] = useMarkerShow();

  const { data, loading, error } = useRedivisQuery(
    () => getCrankiness(cluster, startDate, endDate),
    ck(cluster, "crankiness", startDate, endDate),
  );

  const criteria = useMemo(() => (k ? criteriaFor(k.thresholds, waitHours) : []), [k, waitHours]);

  const view = useMemo(() => {
    if (!data) return null;
    // sacct times are the cluster's wall-clock with no zone. Read them as UTC and render them as
    // UTC, so the label shows the cluster's own clock whatever the viewer's zone is.
    const asOf = data.asOf ? asUtc(data.asOf) : null;
    const rangeStart = parsePeriod(startDate);

    // Per week.
    const weekMap = new Map();
    for (const r of data.users) {
      const key = periodSortKey(r.week);
      if (!weekMap.has(key)) {
        const start = parsePeriod(r.week);
        const end = new Date(start);
        end.setUTCDate(end.getUTCDate() + 7);
        weekMap.set(key, {
          key,
          week: r.week,
          label: formatPeriod(r.week, "week"),
          partial: start < rangeStart || (asOf && end > new Date(asOf.getTime() + 3600e3)),
          active: 0,
          bad: 0,
          ...Object.fromEntries(criteria.map((c) => [c.key, 0])),
        });
      }
      const w = weekMap.get(key);
      w.active++;
      let isBad = false;
      for (const c of criteria) {
        if (c.test(r)) {
          w[c.key]++;
          isBad = true;
        }
      }
      if (isBad) w.bad++;
    }
    const weeks = [...weekMap.values()]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((w) => ({ ...w, share: w.active ? (100 * w.bad) / w.active : 0 }));

    // Per user.
    const userMap = new Map();
    for (const r of data.users) {
      if (!userMap.has(r.User)) {
        userMap.set(r.User, {
          User: r.User, weeks: 0, bad_weeks: 0, starved_hours: 0, system_wait_hours: 0,
          selfq_hours: 0, cap_hours: 0, oom_jobs: 0, oom_core_hours: 0, gave_up_jobs: 0,
          interrupted_jobs: 0,
        });
      }
      const u = userMap.get(r.User);
      u.weeks++;
      if (criteria.some((c) => c.test(r))) u.bad_weeks++;
      for (const f of [
        "starved_hours", "system_wait_hours", "selfq_hours", "cap_hours", "oom_jobs",
        "oom_core_hours", "gave_up_jobs", "interrupted_jobs",
      ]) {
        u[f] += num(r[f]);
      }
    }
    const users = [...userMap.values()];

    // What made weeks bad: user-weeks and distinct users per criterion.
    const reasons = criteria.map((c) => {
      const hits = data.users.filter(c.test);
      return { key: c.key, label: c.label, weeks: hits.length, users: new Set(hits.map((r) => r.User)).size };
    });

    // Daily waiting, pivoted; notfull and nodes are both "stuck on the system".
    const dayMap = new Map();
    for (const r of data.daily) {
      const key = periodSortKey(r.day);
      if (!dayMap.has(key)) {
        dayMap.set(key, { key, day: r.day, dk: dayKey(r.day), ...Object.fromEntries(STATES.map((s) => [s.key, 0])) });
      }
      const state = r.state === "notfull" || r.state === "nodes" ? "system" : r.state;
      if (state in dayMap.get(key)) dayMap.get(key)[state] += num(r.user_hours);
    }
    const daily = [...dayMap.values()].sort((a, b) => a.key.localeCompare(b.key));

    // Cluster changes and downtime in the range, marked on the daily chart.
    const events = data.config
      ? clusterEvents(data.config, cluster.pools, data.capacity.segments, startDate, addDay(endDate))
      : [];

    const activeWeeks = sumOf(weeks, (w) => w.active);
    const badWeeks = sumOf(weeks, (w) => w.bad);
    return {
      asOf,
      weeks,
      users,
      reasons,
      daily,
      events,
      activeWeeks,
      badWeeks,
      usersWithBad: users.filter((u) => u.bad_weeks > 0).length,
      starved: sumOf(users, (u) => u.starved_hours),
      starvedUsers: users.filter((u) => u.starved_hours > 0).length,
      system: sumOf(users, (u) => u.system_wait_hours),
      oom: sumOf(users, (u) => u.oom_jobs),
      oomCoreHours: sumOf(users, (u) => u.oom_core_hours),
      gaveUp: sumOf(users, (u) => u.gave_up_jobs),
      interrupted: sumOf(users, (u) => u.interrupted_jobs),
    };
  }, [data, criteria, startDate, endDate, cluster]);

  if (!k) return null;
  if (loading) {
    return (
      <LoadingProgress
        completed={0}
        total={1}
        label="Rebuilding the cluster hour by hour"
        details={["Every job's running and waiting time, sampled hourly, with fair share per hour"]}
      />
    );
  }
  if (error) return <div className="text-digital-red p-4">Error: {error}</div>;
  if (!view) return null;
  // Markers for the kinds of event the reader has chosen to show; numbered after filtering.
  const markers = markersFor(shownEvents(view.events, show), view.daily.map((d) => d.dk));

  const userColumns = [
    { key: "User", label: "User" },
    {
      key: "bad_weeks",
      label: "Bad weeks",
      numeric: true,
      title: "Weeks meeting any bad-week rule, out of weeks the user was active",
      render: (u) => `${u.bad_weeks} / ${u.weeks}`,
      value: (u) => u.bad_weeks + u.bad_weeks / Math.max(u.weeks, 1) / 10,
    },
    { key: "starved_hours", label: "Starved (h)", numeric: true, title: STATES[0].desc, render: (u) => fmtCount(u.starved_hours) },
    { key: "system_wait_hours", label: "Stuck on system (h)", numeric: true, title: STATES[1].desc, render: (u) => fmtCount(u.system_wait_hours) },
    { key: "selfq_hours", label: "Behind own work (h)", numeric: true, title: STATES[2].desc, render: (u) => fmtCount(u.selfq_hours) },
    { key: "cap_hours", label: "At QOS limit (h)", numeric: true, title: STATES[3].desc, render: (u) => fmtCount(u.cap_hours) },
    {
      key: "oom_jobs",
      label: "OOM after 1h+",
      numeric: true,
      title: "Out-of-memory failures after running at least an hour (core-hours lost)",
      render: (u) => (u.oom_jobs ? `${fmtCount(u.oom_jobs)} (${fmtCount(u.oom_core_hours)} core-h)` : "0"),
    },
    { key: "gave_up_jobs", label: "Gave up", numeric: true, title: "Own jobs cancelled before starting, after waiting an hour or more", render: (u) => fmtCount(u.gave_up_jobs) },
    { key: "interrupted_jobs", label: "Killed by system", numeric: true, title: k.interruptedStates.join(", "), render: (u) => fmtCount(u.interrupted_jobs) },
  ];

  const hogColumns = [
    { key: "User", label: "User" },
    { key: "pool", label: "Pool", render: (h) => cluster.pools.find((p) => p.id === h.pool)?.label ?? h.pool },
    {
      key: "hours_over",
      label: "Hours over fair share",
      numeric: true,
      title: "Hourly samples in which this user held more than their fair share while at least one other user in the pool was starved",
      render: (h) => fmtCount(h.hours_over),
    },
    { key: "avg_held_share", label: "Avg share held", numeric: true, render: (h) => fmtShare(h.avg_held_share) },
    { key: "avg_fair_share", label: "Avg fair share", numeric: true, render: (h) => fmtShare(h.avg_fair_share) },
    {
      key: "avg_starved_users",
      label: "Users starved meanwhile",
      numeric: true,
      title: "Average number of starved users in the pool during those hours",
      render: (h) => num(h.avg_starved_users).toFixed(1),
    },
  ];

  const latestFull = [...view.weeks].reverse().find((w) => !w.partial);
  const asOfText = view.asOf
    ? `${view.asOf.toLocaleString("en-US", { timeZone: "UTC", month: "short", day: "numeric", hour: "numeric" })} cluster time`
    : "the newest snapshot";

  const oomHours = k.thresholds.oomMinSeconds / 3600;
  const rules = [
    {
      label: `Starved ${waitHours}+ h`,
      text: "The cluster was full, they had less than their fair share, and a waiting job would have fit in it.",
    },
    {
      label: `Stuck ${waitHours}+ h`,
      text: "Jobs waited on nodes that were down or reserved, or waited while the cluster wasn't full.",
    },
    {
      label: "Out of memory",
      text: `A job ran at least ${oomHours} ${oomHours === 1 ? "hour" : "hours"}, then failed out of memory.`,
    },
    {
      label: "Gave up",
      text: `Cancelled their own job after it waited ${k.thresholds.gaveUpMinMinutes}+ minutes without starting.`,
    },
    {
      label: "Lost a job",
      text: "A node failure, boot failure or preemption killed it.",
    },
  ];

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-lg shadow border border-black-20 text-sm text-black-su">
        <div className="p-4 grid grid-cols-1 lg:grid-cols-5 gap-x-8 gap-y-4">
          <div className="lg:col-span-3">
            <h3 className="font-semibold text-base">What counts as a bad week</h3>
            <p className="text-cool-grey mt-0.5">A user has a bad week if any one of these happens to them.</p>
            <dl className="mt-3 divide-y divide-black-10">
              {rules.map((r) => (
                <div key={r.label} className="grid grid-cols-[11rem_1fr] gap-3 py-1.5">
                  <dt className="font-semibold">{r.label}</dt>
                  <dd className="text-black-80">{r.text}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div className="lg:col-span-2 space-y-3">
            <div className="bg-fog-light rounded p-3">
              <h4 className="font-semibold">Fair share</h4>
              <p className="text-black-80 mt-0.5 leading-snug">
                The cluster split evenly among everyone with jobs running or waiting, counted on the
                resource each user needs most: CPU, memory or GPU. Users who need less than an even
                split get all they need, and the rest is split among everyone else.
              </p>
            </div>
            <div className="bg-fog-light rounded p-3">
              <h4 className="font-semibold">Doesn't count</h4>
              <ul className="list-disc pl-4 text-black-80 mt-0.5 space-y-0.5 leading-snug">
                <li>Waiting while they already had their fair share. Their jobs were queued behind their own work.</li>
                <li>Waiting at a per-user QOS limit.</li>
              </ul>
            </div>
          </div>
        </div>
        <div className="border-t border-black-20 px-4 py-2.5 flex items-center gap-2 flex-wrap">
          <span className="text-cool-grey">Hours of waiting that make a bad week:</span>
          {k.thresholds.waitHoursOptions.map((h) => (
            <button
              key={h}
              onClick={() => setWaitHours(h)}
              aria-pressed={waitHours === h}
              className={`px-2.5 py-0.5 rounded text-sm font-medium ${
                waitHours === h
                  ? "bg-digital-red text-white"
                  : "bg-white text-black-80 hover:bg-black-10 border border-black-20"
              }`}
            >
              {h} h
            </button>
          ))}
          <span className="text-cool-grey ml-auto">Data through {asOfText}</span>
        </div>
        {(node || group) && (
          <p className="px-4 pb-2.5 text-xs text-cool-grey">
            The node and group filters don't apply here: fair share is a property of the whole pool.
          </p>
        )}
        {data?.capacity?.source === "fallback" && (
          <p className="px-4 pb-2.5 text-xs text-cool-grey">
            The cluster's size history couldn't be loaded, so every hour is judged against today's
            node list ({cluster.pools[0].fallback.asOf}), including hours when nodes were down or not yet
            installed.
          </p>
        )}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        <StatTile
          label="Bad user-weeks"
          value={fmtPct(view.badWeeks, view.activeWeeks)}
          sub={`${fmtCount(view.badWeeks)} of ${fmtCount(view.activeWeeks)} · ${view.usersWithBad} of ${view.users.length} users had one`}
        />
        <StatTile
          label="Starved"
          value={`${fmtCount(view.starved)} h`}
          sub={`user-hours, ${view.starvedUsers} users`}
        />
        <StatTile label="Stuck on the system" value={`${fmtCount(view.system)} h`} sub="user-hours: nodes down, or nothing full" />
        <StatTile
          label="Out of memory after 1h+"
          value={fmtCount(view.oom)}
          sub={`jobs · ${fmtCount(view.oomCoreHours)} core-hours lost`}
        />
        <StatTile label="Gave up waiting" value={fmtCount(view.gaveUp)} sub="own jobs cancelled before they started" />
        <StatTile label="Killed by the system" value={fmtCount(view.interrupted)} sub={k.interruptedStates.join(", ").toLowerCase().replaceAll("_", " ")} />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2">
          <Card
            title="Share of active users with a bad week"
            subtitle="Active means they submitted, ran or waited on a job that week. Weeks start Sunday, and the first or last week may be partial."
          >
            <ChartFigure
              summary={
                latestFull
                  ? `${Math.round(latestFull.share)}% of active users had a bad week in the latest full week (${latestFull.label}); the range averages ${fmtPct(view.badWeeks, view.activeWeeks)}.`
                  : "No full week in range."
              }
            >
              <ResponsiveContainer width="100%" height={240}>
                <BarChart data={view.weeks} margin={{ top: 8, right: 8, bottom: 4, left: 0 }}>
                  <CartesianGrid vertical={false} stroke="#EBEAEA" />
                  <XAxis dataKey="label" tick={AXIS} tickLine={false} axisLine={{ stroke: "#B5B4AE" }} interval="preserveStartEnd" />
                  <YAxis tick={AXIS} tickLine={false} axisLine={false} domain={[0, 100]} tickFormatter={(v) => `${v}%`} width={40} />
                  <Tooltip cursor={{ fill: "#EBEAEA" }} content={<WeekTooltip criteria={criteria} />} />
                  <Bar dataKey="share" fill={BAR_COLOR} radius={[4, 4, 0, 0]} maxBarSize={32} isAnimationActive={false}>
                    {view.weeks.map((w) => (
                      <Cell key={w.key} fill={BAR_COLOR} fillOpacity={w.partial ? 0.45 : 1} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </ChartFigure>
            <p className="text-xs text-cool-grey">Partial weeks are drawn lighter.</p>
          </Card>
        </div>
        <Card title="What made weeks bad" subtitle="User-weeks meeting each rule. One week can meet several.">
          <ChartFigure summary={`Most common: ${topList(view.reasons, "label", "weeks", fmtCount, 2)}.`}>
            <ResponsiveContainer width="100%" height={240}>
              <BarChart data={view.reasons} layout="vertical" margin={{ top: 4, right: 16, bottom: 4, left: 4 }}>
                <CartesianGrid horizontal={false} stroke="#EBEAEA" />
                <XAxis type="number" tick={AXIS} tickLine={false} axisLine={false} allowDecimals={false} />
                <YAxis type="category" dataKey="label" tick={{ ...AXIS, fontSize: 10 }} tickLine={false} axisLine={false} width={150} />
                <Tooltip cursor={{ fill: "#EBEAEA" }} content={<ReasonTooltip />} />
                <Bar dataKey="weeks" fill={REASON_COLOR} radius={[0, 4, 4, 0]} maxBarSize={22} isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
          </ChartFigure>
        </Card>
      </div>

      <Card
        title="Who was waiting, and why"
        action={<MarkerToggle events={view.events} show={show} onShow={setShow} />}
        subtitle="User-hours of waiting per day, sampled at the top of each hour. A user waiting for several reasons at once is counted under the worst one."
      >
        <ChartFigure
          summary={`Over the range, waiting user-hours: ${STATES.map((s) => `${s.label.toLowerCase()} ${fmtCount(sumOf(view.daily, (d) => d[s.key]))}`).join(", ")}.`}
        >
          <ResponsiveContainer width="100%" height={260}>
            <AreaChart data={view.daily} margin={{ top: markerMargin(markers), right: 8, bottom: 4, left: 0 }}>
              <CartesianGrid vertical={false} stroke="#EBEAEA" />
              <XAxis
                dataKey="dk"
                tick={AXIS}
                tickLine={false}
                axisLine={{ stroke: "#B5B4AE" }}
                tickFormatter={(d) => formatPeriod(d, "day")}
                minTickGap={24}
              />
              <YAxis
                tick={AXIS}
                tickLine={false}
                axisLine={false}
                width={60}
                tickFormatter={(v) => fmtCount(v)}
                label={{ value: "User-hours waiting per day", angle: -90, position: "insideLeft", offset: 4, style: { ...AXIS, textAnchor: "middle" } }}
              />
              <Tooltip content={<DailyTooltip />} cursor={{ stroke: "#82817F", strokeWidth: 1 }} />
              {STATES.map((s) => (
                <Area
                  key={s.key}
                  type="step"
                  dataKey={s.key}
                  name={s.label}
                  stackId="w"
                  stroke="#FFFFFF"
                  strokeWidth={1}
                  fill={s.color}
                  fillOpacity={0.9}
                  isAnimationActive={false}
                />
              ))}
              {markerLines(markers)}
            </AreaChart>
          </ResponsiveContainer>
        </ChartFigure>
        <MarkerList markers={markers} fmt={fmtEventTime} />
        {/* The legend: swatch, name and definition. Recharts' own legend takes its swatch from the
            white separating stroke, so it is not used. */}
        <dl className="mt-2 grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1 text-xs text-cool-grey">
          {STATES.map((s) => (
            <div key={s.key} className="flex gap-1.5">
              <span className="inline-block w-2.5 h-2.5 rounded-sm mt-0.5 shrink-0" style={{ background: s.color }} />
              <span>
                <span className="font-medium text-black-su">{s.label}:</span> {s.desc}
              </span>
            </div>
          ))}
        </dl>
      </Card>

      <Card
        title="Users"
        subtitle="Totals over the range. Sorted by bad weeks; click a column to re-sort. Hover a header for its definition."
      >
        <SortableTable
          columns={userColumns}
          rows={view.users}
          initialSort={{ col: "bad_weeks", asc: false }}
          limit={25}
        />
      </Card>

      <Card
        title="Above fair share while others were starved"
        subtitle="Holding more than a fair share breaks no rule: Slurm hands idle capacity to whoever asks. This shows who was using the slack while somebody else in the same pool was starved. Shares are of the pool's dominant resource."
      >
        <SortableTable
          columns={hogColumns}
          rows={data.hogs}
          initialSort={{ col: "hours_over", asc: false }}
          limit={10}
        />
      </Card>

      <details className="bg-white rounded-lg shadow border border-black-20 p-4 text-sm text-black-su leading-snug">
        <summary className="font-semibold cursor-pointer">How this is measured</summary>
        <div className="mt-2 space-y-2 text-cool-grey">
          <p>
            <span className="text-black-su font-medium">Hour by hour.</span> Every job's running time
            (start to end) and waiting time (from when it became eligible to start) is sampled at the
            top of each hour. Each sample is one user-hour. A wait shorter than an hour is caught with
            probability proportional to its length, so totals stay unbiased.
          </p>
          <p>
            <span className="text-black-su font-medium">Fair share.</span> Each hour, each pool (
            {cluster.pools.map((p) => p.label).join("; ")}) is split max-min fairly among users with work
            running or waiting, measured on each user's dominant resource: the largest of their CPU,
            memory and GPU shares (dominant resource fairness, Ghodsi et al., NSDI 2011). Users who
            want less than an equal slice get all they want, and the rest is shared equally. A waiting
            user is starved if the pool was over-subscribed, they held less than their slice, and one
            of their waiting jobs would have fit inside it. This is close to the user-aware fairness
            metric of Tóth &amp; Klusáček (JSSPP 2014), which only counts lateness beyond what a
            user's own fair-share slice explains.
          </p>
          <p>
            <span className="text-black-su font-medium">Why a job waited.</span> Slurm records the last
            reason a job was waiting. Per-user and per-QOS limits count as "at a QOS limit"; unavailable
            nodes count as "stuck on the system". Held jobs, dependencies and array throttles are not
            waiting at all. Neither are jobs that never started after a failed launch.
          </p>
          <p>
            <span className="text-black-su font-medium">Pool size.</span>{" "}
            {data?.capacity?.source === "config" ? (
              <>
                Each hour is judged against the nodes the pool actually had then: the node list as it
                changed over time, minus nodes Slurm recorded as down, drained or rebooting. When every
                node in a pool is down, anyone waiting there counts as stuck on the system. The history
                comes from the cluster config file in Redivis ({data.capacity.file}), which is rebuilt
                daily and replaced only when something changes.
              </>
            ) : (
              <>
                The cluster config file couldn't be read, so capacity is fixed at the node list of{" "}
                {cluster.pools[0].fallback.asOf}. An hour with nodes down, or before a node was installed, is
                judged against the full pool.
              </>
            )}
          </p>
          <p>
            <span className="text-black-su font-medium">Limits.</span> Jobs that never started count as
            waiting for at most {k.maxPendingDays} days. The bad-week rules are judgment calls: compare
            them with what users actually tell you before relying on the headline.
          </p>
        </div>
      </details>
    </div>
  );
}
