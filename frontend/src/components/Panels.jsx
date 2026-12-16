/** Building blocks shared by the Overview and Crankiness tabs. */

export function StatTile({ label, value, sub }) {
  return (
    <div className="bg-white rounded-lg shadow border border-black-20 p-3">
      <div className="text-xs text-cool-grey">{label}</div>
      <div className="text-2xl font-semibold text-black-su tabular-nums">{value}</div>
      {sub && <div className="text-xs text-cool-grey leading-tight mt-0.5">{sub}</div>}
    </div>
  );
}

/** A panel with a title, an optional subtitle, and optional controls (`action`) at its top right. */
export function Card({ title, subtitle, action, children, className = "" }) {
  return (
    <div className={`bg-white rounded-lg shadow border border-black-20 p-4 ${className}`}>
      <div className="flex items-start justify-between gap-3">
        <h3 className="font-semibold text-black-su min-w-0">{title}</h3>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      {subtitle && <p className="text-xs text-cool-grey mt-0.5 mb-2 leading-snug">{subtitle}</p>}
      {children}
    </div>
  );
}

export function TooltipBox({ children }) {
  return (
    <div className="bg-white border border-black-20 rounded shadow px-2 py-1.5 text-xs text-black-su max-w-72">
      {children}
    </div>
  );
}

/** A legend as swatches: `items` are `{ label, color, dashed? , line? }`. */
export function Swatches({ items }) {
  return (
    <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-black-80 mb-1">
      {items.map((it) => (
        <div key={it.label} className="flex items-center gap-1.5">
          <dt className="sr-only">Colour</dt>
          {it.line ? (
            <span
              aria-hidden
              className="inline-block w-4 border-t-2"
              style={{ borderColor: it.color, borderTopStyle: it.dashed ? "dashed" : "solid" }}
            />
          ) : (
            <span aria-hidden className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: it.color }} />
          )}
          <dd>{it.label}</dd>
        </div>
      ))}
    </dl>
  );
}
