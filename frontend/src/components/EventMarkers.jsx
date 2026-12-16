/**
 * Numbered markers for cluster events (`lib/clusterEvents.js`) on a chart with a day or week
 * category axis: a solid line where nodes were down or held for maintenance, a dashed line where
 * nodes or limits changed. One marker per axis category, numbered oldest first, so a chart and the
 * list that explains it share numbers.
 */
import { useState } from "react";
import { ReferenceLine } from "recharts";

const INK = "#2E2D29";
const GREY = "#8F9396";

const dayOf = (t) => String(t).slice(0, 10);
const isDown = (e) => e.kind === "outage" || e.kind === "maint";

/**
 * Group `events` onto the chart's category `keys` (sorted `YYYY-MM-DD` strings: days, or the first
 * day of each week). An event lands on the last key on or before its day. Returns
 * `[{x, n, down, events}]` oldest first; `down` when any event there is an outage or maintenance.
 */
export function markersFor(events, keys) {
  if (!keys.length) return [];
  const byKey = new Map();
  for (const e of events) {
    const d = dayOf(e.at);
    if (d < keys[0]) continue;
    let x = keys[0];
    for (const k of keys) {
      if (k <= d) x = k;
      else break;
    }
    if (!byKey.has(x)) byKey.set(x, []);
    byKey.get(x).push(e);
  }
  const out = [...byKey.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([x, evs], i) => ({ x, n: i + 1, down: evs.some(isDown), events: evs, row: 0 }));
  // Badges are 16 px wide and a chart is about 500 px, so markers closer than this many categories
  // would overlap: put each on the lowest of three rows where it clears the last badge there.
  const gap = Math.ceil(keys.length / 28);
  const lastInRow = [];
  for (const m of out) {
    const i = keys.indexOf(m.x);
    let row = lastInRow.findIndex((j) => i - j >= gap);
    if (row === -1) row = lastInRow.length < ROWS ? lastInRow.length : ROWS - 1;
    lastInRow[row] = i;
    m.row = row;
  }
  return out;
}

const ROWS = 3;
const ROW_PX = 18;

/** Top margin a chart needs above its plot for the markers' badges. */
export function markerMargin(markers) {
  if (!markers.length) return 8;
  return 6 + ROW_PX * (Math.max(...markers.map((m) => m.row)) + 1);
}

function MarkerLabel({ viewBox, n, down, row }) {
  if (!viewBox) return null;
  const { x } = viewBox;
  // Row 0 sits just above the plot, later rows above that.
  const cy = viewBox.y - 10 - row * ROW_PX;
  return (
    <g>
      <line x1={x} x2={x} y1={cy + 8} y2={viewBox.y} stroke={down ? INK : GREY} strokeWidth={1} strokeDasharray={down ? undefined : "2 2"} />
      <circle cx={x} cy={cy} r={8} fill={down ? INK : "#FFFFFF"} stroke={down ? INK : GREY} strokeWidth={1.5} />
      <text x={x} y={cy} dy="0.35em" textAnchor="middle" fontSize={10} fontWeight={600} fill={down ? "#FFFFFF" : INK}>
        {n}
      </text>
    </g>
  );
}

/**
 * The markers as Recharts children. Called as a function, not used as a component, so Recharts sees
 * the ReferenceLines directly.
 */
export function markerLines(markers) {
  return markers.map((m) => (
    <ReferenceLine
      key={`ev-${m.x}`}
      x={m.x}
      stroke={m.down ? INK : GREY}
      strokeOpacity={m.down ? 0.7 : 1}
      strokeWidth={1}
      strokeDasharray={m.down ? undefined : "4 3"}
      ifOverflow="extendDomain"
      label={(p) => <MarkerLabel {...p} n={m.n} down={m.down} row={m.row} />}
    />
  ));
}

/** The number badge, for lists that explain the markers. */
export function MarkerBadge({ n, down }) {
  return (
    <span
      className={`inline-flex items-center justify-center w-4 h-4 rounded-full text-[10px] font-semibold tabular-nums shrink-0 ${
        down ? "bg-black-su text-white" : "bg-white text-black-su border border-black-60"
      }`}
      aria-label={`Marker ${n}`}
    >
      {n}
    </span>
  );
}

const SHOW_KEY = "slurm-viz:markers";
const SHOW_ALL = { down: true, change: true };

/**
 * Which kinds of marker to draw: `{down, change}`, kept in localStorage so the choice holds across
 * tabs and visits. Returns `[show, setShow]`.
 */
export function useMarkerShow() {
  const [show, setRaw] = useState(() => {
    try {
      return { ...SHOW_ALL, ...JSON.parse(localStorage.getItem(SHOW_KEY) || "{}") };
    } catch {
      return SHOW_ALL;
    }
  });
  const setShow = (next) => {
    setRaw(next);
    try {
      localStorage.setItem(SHOW_KEY, JSON.stringify(next));
    } catch {
      /* private mode: the choice lasts for this page only */
    }
  };
  return [show, setShow];
}

/** The events `show` asks for. */
export function shownEvents(events, show) {
  return events.filter((e) => (isDown(e) ? show.down : show.change));
}

/**
 * Toggle buttons for the markers, one per kind, for a card's top right. `events` is every event in
 * the range, so a kind with none gets no button.
 */
export function MarkerToggle({ events, show, onShow }) {
  const kinds = [
    { key: "down", label: "Downtime", title: "Solid lines: nodes down or held for maintenance", n: events.filter(isDown).length },
    { key: "change", label: "Changes", title: "Dashed lines: nodes added or removed, limits changed", n: events.filter((e) => !isDown(e)).length },
  ].filter((k) => k.n > 0);
  if (!kinds.length) return null;
  return (
    <div className="flex items-center gap-1 text-xs" role="group" aria-label="Show event markers">
      {kinds.map((k) => {
        const on = show[k.key];
        const stroke = on ? "#FFFFFF" : k.key === "down" ? INK : GREY;
        return (
          <button
            key={k.key}
            type="button"
            aria-pressed={on}
            title={k.title}
            onClick={() => onShow({ ...show, [k.key]: !on })}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded font-medium border ${
              on ? "bg-black-su text-white border-black-su" : "bg-white text-black-80 border-black-20 hover:bg-black-10"
            }`}
          >
            <svg width="8" height="12" aria-hidden="true">
              <line x1="4" x2="4" y1="0" y2="12" stroke={stroke} strokeWidth="1.5" strokeDasharray={k.key === "down" ? undefined : "3 2"} />
            </svg>
            {k.label}
            <span className={`tabular-nums ${on ? "text-white/80" : "text-cool-grey"}`}>{k.n}</span>
          </button>
        );
      })}
    </div>
  );
}

/** The markers' events as a numbered list, with `fmt(at)` for each event's date. */
export function MarkerList({ markers, fmt }) {
  if (!markers.length) return null;
  return (
    <ol className="mt-2 space-y-1 text-xs text-black-su">
      {markers.map((m) => (
        <li key={m.x} className="flex gap-2">
          <MarkerBadge n={m.n} down={m.down} />
          <span>
            {m.events.map((e, i) => (
              <span key={i}>
                {i > 0 && " · "}
                <span className="text-black-80">{fmt(e.at)}</span> {e.text}
              </span>
            ))}
          </span>
        </li>
      ))}
    </ol>
  );
}
