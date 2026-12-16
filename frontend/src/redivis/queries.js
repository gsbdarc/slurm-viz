import * as redivis from "redivis";
import { ec2CostSqlExpr } from "../lib/ec2";
import { capacitySegments, fallbackSegments } from "../lib/capacity";

const CACHE_TTL = 300_000;

/**
 * Every query is scoped to a cluster (see `../lib/clusters.js`), which supplies the table, the
 * physical column names, and the dedup keys. SQL therefore refers to columns through `cols()` and
 * aliases them back to the canonical sacct-style names the dashboards read — `JobID`, `NCPUS`,
 * `ElapsedRaw` and friends — so the row shape handed to components is the same whichever cluster is
 * selected, and only this file knows the difference.
 */

/** Backticked physical column names for a cluster, keyed by logical name. */
function cols(cluster) {
  const out = {};
  for (const [logical, physical] of Object.entries(cluster.columns)) {
    out[logical] = physical ? `\`${physical}\`` : null;
  }
  return out;
}

const datasetCache = new Map();

function datasetFor(cluster) {
  if (!datasetCache.has(cluster.id)) {
    datasetCache.set(
      cluster.id,
      redivis.organization(cluster.organization).dataset(cluster.dataset),
    );
  }
  return datasetCache.get(cluster.id);
}

/**
 * Cache-key builder. Every key in this file and in the components goes through it, because a key
 * that forgets the cluster silently serves one cluster's numbers under the other's heading.
 */
export function ck(cluster, ...parts) {
  return [cluster.id, ...parts].join("_");
}

/**
 * The canonical partition, as a raw expression.
 *
 * squeue lists every partition a queued job is eligible for, so the value can be a comma list whose
 * order carries no meaning: `athey,normal` and `normal,athey` are the same request, and sorting the
 * tokens makes them one label instead of two. Gated per cluster because sacct's partition is already
 * singular, and normalising it there would move a headline number for no benefit.
 *
 * Use this only where the `jobs` CTE is not in scope — `buildWhere`, which also has to work against
 * the raw table in `getSamplingStats`. Everywhere else use `partitionRef`.
 */
function partitionExprSql(cluster) {
  const col = cols(cluster).partition;
  if (!cluster.partition?.multiValued) return col;
  // Where a list only ever survives on jobs that never started (sacct: Slurm narrows it to one
  // partition at placement), every list means the same thing, so they all become one label.
  const unplaced = cluster.partition.unplacedLabel;
  if (unplaced) return `IF(STRPOS(${col}, ',') > 0, ${sqlString(unplaced)}, ${col})`;
  return `(SELECT STRING_AGG(TRIM(p), ',' ORDER BY TRIM(p)) FROM UNNEST(SPLIT(${col}, ',')) AS p)`;
}

/** How to name the canonical partition inside the `jobs` CTE, where it is a projected column. */
function partitionRef(cluster) {
  return cluster.partition?.multiValued ? "`_partition`" : cols(cluster).partition;
}

/**
 * Collapse the dump's periodic snapshots down to one row per job.
 *
 * The partition and ordering keys are cluster-specific and carry their own rationale in
 * `clusters.js`; what is common is the shape: ROW_NUMBER over the partition, take `_rn = 1`. The
 * table alias `t` is load-bearing — both clusters' orderings end in `TO_JSON_STRING(t)` to force a
 * total order, without which ROW_NUMBER breaks ties arbitrarily and a job's reported runtime changes
 * between identical queries.
 */
function dedupCte(cluster, derivedColumns = "") {
  // Project the canonical partition once, here, rather than inlining the expression at each use.
  // BigQuery rejects a subquery in GROUP BY ("UNNEST expression references column `Partition` which
  // is neither grouped nor aggregated"), so grouping needs a plain column to point at.
  const partitionCol = cluster.partition?.multiValued
    ? `, ${partitionExprSql(cluster)} AS _partition`
    : "";

  // Corrected values replace the originals in place, so every query, filter and dropdown sees the
  // fixed column without knowing it was ever wrong (see `cleanColumns` in `clusters.js`).
  const clean = Object.entries(cluster.cleanColumns || {});
  const replace = clean.length
    ? ` REPLACE (${clean.map(([col, expr]) => `${expr} AS \`${col}\``).join(", ")})`
    : "";

  return `jobs AS (
    SELECT *${replace}${partitionCol}${derivedColumns}
    FROM (
        SELECT *, ROW_NUMBER() OVER (
            PARTITION BY ${cluster.dedup.partition} ORDER BY ${cluster.dedup.order}
        ) AS _rn
        FROM \`${cluster.table}\` AS t
    ) WHERE _rn = 1
)`;
}

const plainCteCache = new Map();

function plainCte(cluster) {
  if (!plainCteCache.has(cluster.id)) {
    plainCteCache.set(cluster.id, dedupCte(cluster));
  }
  return plainCteCache.get(cluster.id);
}

const queryCache = new Map();

function hashKey(sql) {
  let h = 0;
  for (let i = 0; i < sql.length; i++) {
    h = ((h << 5) - h + sql.charCodeAt(i)) | 0;
  }
  return h.toString(36);
}

async function runQuery(cluster, sql, cacheKey) {
  const key = cacheKey ? `${cacheKey}_${hashKey(sql)}` : null;
  if (key && queryCache.has(key)) {
    const cached = queryCache.get(key);
    if (Date.now() - cached.fetchedAt < CACHE_TTL) return cached.result;
  }

  // `temporal: false` keeps dates as `Date`s, which the dashboards check for (0.4 defaults to Temporal).
  const rows = await datasetFor(cluster).query(sql).toRowsArray({ temporal: false });

  if (key) {
    queryCache.set(key, { result: rows, fetchedAt: Date.now() });
  }
  return rows;
}

/** Quote a value as a BigQuery string literal. */
function sqlString(value) {
  return `'${String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/**
 * Interpolate a configured pattern into a BigQuery raw-string regex literal.
 *
 * The patterns come from `clusters.js`, not user input, but a stray quote would silently truncate
 * the literal and change the predicate's meaning, so reject rather than emit broken SQL.
 */
function sqlRegex(pattern) {
  if (pattern.includes("'") || pattern.includes("\\'")) {
    throw new Error(`Unsupported quote in cluster regex pattern: ${pattern}`);
  }
  return `r'${pattern}'`;
}

function addDays(dateStr, n) {
  const d = new Date(dateStr + "T00:00:00");
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
}

function dateClause(cluster, start, end) {
  const submit = cols(cluster).submit;
  const parts = [];
  if (start) parts.push(`${submit} >= ${sqlString(start)}`);
  if (end) parts.push(`${submit} < ${sqlString(addDays(end, 1))}`);
  return parts.length ? parts.join(" AND ") : "1=1";
}

function granularity(cluster, start, end) {
  const submit = cols(cluster).submit;
  let days = 30;
  try {
    days = Math.round(
      (new Date(end) - new Date(start)) / (1000 * 60 * 60 * 24),
    );
  } catch {}
  if (days <= 14) return ["day", `DATE(${submit})`];
  if (days <= 90) return ["week", `DATE_TRUNC(${submit}, WEEK)`];
  return ["month", `DATE_TRUNC(${submit}, MONTH)`];
}

export function defaultDateRange() {
  const end = new Date().toISOString().slice(0, 10);
  const start = addDays(end, -30);
  return [start, end];
}

// ---------------------------------------------------------------------------
// Derived SQL fragments (memory, GPUs, EC2 cost)
// ---------------------------------------------------------------------------

/**
 * Requested memory -> GB.
 *
 * sacct writes a unit suffix and, on older versions, a per-CPU (`4Gc`) or per-node (`64Gn`) scope
 * marker: the scope letter has to be stripped before the unit is read, and `c` means the value is
 * per-CPU and must be multiplied by NCPUS to get the job's total request. A bare number is a raw
 * byte count.
 */
function reqMemGbSql(cluster) {
  const c = cols(cluster);
  if (!c.reqMem) return "CAST(NULL AS FLOAT64)";

  const num = `SAFE_CAST(REGEXP_EXTRACT(${c.reqMem}, r'^\\s*([0-9]*\\.?[0-9]+)') AS FLOAT64)`;
  const unit = `UPPER(IFNULL(REGEXP_EXTRACT(${c.reqMem}, r'^\\s*[0-9]*\\.?[0-9]+\\s*([KMGTkmgt])'), ''))`;
  const perCpu = `REGEXP_CONTAINS(${c.reqMem}, r'[cC]\\s*$')`;

  const bare = "1 / (1024 * 1024 * 1024)";
  const scope = `* CASE WHEN ${perCpu} THEN GREATEST(IFNULL(${c.ncpus}, 1), 1) ELSE 1 END`;

  return `(
    CASE
        WHEN ${c.reqMem} IS NULL OR TRIM(${c.reqMem}) = '' THEN NULL
        ELSE ${num}
             * CASE ${unit}
                 WHEN 'K' THEN 1 / (1024 * 1024)
                 WHEN 'M' THEN 1 / 1024
                 WHEN 'G' THEN 1
                 WHEN 'T' THEN 1024
                 ELSE ${bare}
               END
             ${scope}
    END
)`;
}

/**
 * The TRES column holding GPU allocations, resolved once per cluster against the live schema.
 *
 * Slurm dumps vary: some have `AllocTRES`, some only `ReqTRES`, some neither. Probing one row and
 * adapting beats hardcoding a column name that makes every query fail. Keyed by cluster because a
 * single module-global slot would let whichever cluster loaded first decide for both.
 */
const tresColumnPromises = new Map();

function resolveTresColumn(cluster) {
  const candidates = cluster.tresColumnCandidates || [];
  if (!candidates.length) return Promise.resolve(null);

  if (!tresColumnPromises.has(cluster.id)) {
    const promise = runQuery(
      cluster,
      `SELECT * FROM \`${cluster.table}\` LIMIT 1`,
      ck(cluster, "schema_probe"),
    )
      .then((rows) => {
        const present = new Set(Object.keys(rows[0] || {}));
        for (const candidate of candidates) {
          if (present.has(candidate)) return candidate;
        }
        console.warn(
          "[slurm-viz] No TRES column found in " +
            cluster.table +
            "; GPU counts will be treated as 0 and GPU job costs will be understated.",
        );
        return null;
      })
      .catch((err) => {
        console.warn("[slurm-viz] Schema probe failed, assuming no TRES column:", err);
        return null;
      });
    tresColumnPromises.set(cluster.id, promise);
  }
  return tresColumnPromises.get(cluster.id);
}

/**
 * SQL fragments that depend on the resolved schema: `{ tresColumn, cte, ec2Cost }`.
 *
 * `cte` replaces the plain dedup CTE for cost queries — it projects `_mem_gb` and `_gpu_count` once
 * so the ~40-branch cost CASE can reference short column names instead of inlining the whole memory
 * parser in every branch. `ec2Cost` is null on clusters without a trustworthy elapsed time; callers
 * must omit the column rather than emit SQL that prices a lower bound as if it were a fact.
 */
async function sqlFragments(cluster) {
  const c = cols(cluster);
  const tresColumn = await resolveTresColumn(cluster);
  const gpuCount = tresColumn
    ? `IFNULL(SAFE_CAST(REGEXP_EXTRACT(\`${tresColumn}\`, r'gres/gpu[^=,]*=([0-9]+)') AS INT64), 0)`
    : "0";

  return {
    tresColumn,
    cte: dedupCte(cluster, `, ${reqMemGbSql(cluster)} AS _mem_gb, ${gpuCount} AS _gpu_count`),
    ec2Cost: cluster.features.ec2Cost
      ? ec2CostSqlExpr({
          cpuExpr: c.ncpus,
          memExpr: "`_mem_gb`",
          gpuExpr: "`_gpu_count`",
          elapsedExpr: cluster.elapsedSecondsSql,
        })
      : null,
  };
}

// ---------------------------------------------------------------------------
// Node index and filtering
// ---------------------------------------------------------------------------

/**
 * The one grammar for a node-list token, shared by the JS expander and the SQL that builds the node
 * index. A token is a name, optionally followed by a bracketed range group: `sh03-08n[27-30,32]`.
 * Keeping a single RE2-compatible pattern means the two cannot drift apart.
 */
const NODE_TOKEN_RE2 = "[^,\\[\\]]+(?:\\[[^\\]]*\\])?";

/**
 * Split a raw node-list value into tokens, or return `[]` if the value is not a node list at all.
 *
 * The whole-value check has to come first. squeue can put a pending reason in this position, and
 * `(ReqNodeNotAvail, UnavailableNodes:sh03-01n[01-16])` contains both a comma and real node names —
 * splitting before rejecting would mint sixteen machines that were never allocated.
 */
function splitNodelistTokens(raw, cfg) {
  if (!raw) return [];
  if (cfg.rejectValuePattern && new RegExp(cfg.rejectValuePattern).test(raw)) return [];
  // `sh03-[01-02]n[01-16]` would need a cross product; the single-group expander below would
  // mis-parse it. None exist in either table today (verified), so drop and count rather than guess.
  if (/\[[^\]]*\][^,]*\[/.test(raw)) {
    multiBracketDropped += 1;
    return [];
  }
  return raw.match(new RegExp(NODE_TOKEN_RE2, "g")) || [];
}

let multiBracketDropped = 0;

/** Expand one token into individual node names, dropping anything that isn't a plausible name. */
function expandNodelistToken(token, cfg) {
  const nodes = new Set();
  const trimmed = token.trim();
  const m = trimmed.match(/^(.+?)\[(.+)\]$/);
  if (m) {
    const prefix = m[1];
    for (const r of m[2].split(",")) {
      if (r.includes("-")) {
        const [lo, hi] = r.split("-", 2);
        const width = lo.length;
        for (let i = parseInt(lo, 10); i <= parseInt(hi, 10); i++) {
          nodes.add(prefix + String(i).padStart(width, "0"));
        }
      } else {
        nodes.add(prefix + r);
      }
    }
  } else {
    nodes.add(trimmed);
  }

  const reject = cfg.rejectNamePattern ? new RegExp(cfg.rejectNamePattern) : null;
  const allow = cfg.namePattern ? new RegExp(cfg.namePattern) : null;
  for (const n of nodes) {
    if (n === "" || (reject && reject.test(n)) || (allow && !allow.test(n))) nodes.delete(n);
  }
  return nodes;
}

const nodeNamesCache = new Map();

/**
 * The list of node names to offer in the picker.
 *
 * This is a *discovery* aid only — filtering does not consult it (see `nodeMatchSql`), so a name
 * missing from this list still filters correctly if the user types it. That separation is what lets
 * the query group by token and cap the result: the distinct-token set is one to two orders of
 * magnitude smaller than the distinct node-*list* set, and holding the latter in a browser is what
 * would actually fall over on a large cluster.
 *
 * `ORDER BY n DESC` before the cap is deliberate: a bare LIMIT is non-deterministic, so the picker's
 * contents would reshuffle between loads and truncation would drop arbitrary nodes rather than the
 * rarest ones.
 */
export function getNodeNames(cluster, start, end, where) {
  const c = cols(cluster);
  const cfg = cluster.nodeList || {};
  const clause = where || dateClause(cluster, start, end);
  const key = ck(cluster, start, end, hashKey(clause));
  if (nodeNamesCache.has(key)) return nodeNamesCache.get(key);

  const promise = (async () => {
    if (!cluster.features.nodeFilter || !c.nodeList) {
      return { nodes: [], truncated: false, tokenCount: 0 };
    }

    const max = cfg.maxTokens || 20000;
    const reject = cfg.rejectValuePattern
      ? `AND NOT REGEXP_CONTAINS(${c.nodeList}, ${sqlRegex(cfg.rejectValuePattern)})`
      : "";

    const rows = await runQuery(
      cluster,
      `WITH ${plainCte(cluster)}
       SELECT tok, COUNT(*) AS n
       FROM jobs
       CROSS JOIN UNNEST(REGEXP_EXTRACT_ALL(${c.nodeList}, ${sqlRegex(NODE_TOKEN_RE2)})) AS tok
       WHERE ${clause} AND ${c.nodeList} IS NOT NULL AND ${c.nodeList} != '' ${reject}
       GROUP BY tok ORDER BY n DESC LIMIT ${max + 1}`,
      ck(cluster, "nodeindex", hashKey(clause)),
    );

    const truncated = rows.length > max;
    const names = new Set();
    for (const row of rows.slice(0, max)) {
      for (const node of expandNodelistToken(String(row.tok), cfg)) names.add(node);
    }

    if (multiBracketDropped) {
      console.warn(
        `[slurm-viz] Dropped ${multiBracketDropped} node-list value(s) with nested bracket groups; ` +
          "those jobs are missing from the node picker.",
      );
      multiBracketDropped = 0;
    }

    const nodes = [...names].sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }),
    );
    return { nodes, truncated, tokenCount: rows.length };
  })();

  nodeNamesCache.set(key, promise);
  return promise;
}

function escapeRe2(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Match one node against a compact Slurm node list, entirely in SQL.
 *
 * A node can't be matched with `=` or `LIKE`: `LIKE '%yen-gpu4%'` also matches `yen-gpu40`, and
 * nothing matches a node hidden inside a range like `sh03-08n[27-30]`. RE2 can't compare numbers,
 * but `UNNEST(REGEXP_EXTRACT_ALL(...))` can pull out the bracket bodies and let SQL do the
 * arithmetic — so the predicate is a fixed ~600 bytes no matter how much data is behind it.
 *
 * The `LPAD` test is what makes this an exact dual of `expandNodelistToken` rather than an
 * approximation: that function pads to the *low bound's* width, so `n[5-12]` yields `n5 … n12` while
 * `n[05-12]` yields `n05 … n12`. Comparing the padded form keeps the two definitions identical.
 */
export function nodeMatchSql(col, node, rejectValuePattern) {
  // The picker accepts free text, so this is the injection guard as well as a sanity check.
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(node)) return "1=0";

  const guard = rejectValuePattern
    ? `NOT REGEXP_CONTAINS(${col}, ${sqlRegex(rejectValuePattern)}) AND `
    : "";
  const exact = `REGEXP_CONTAINS(${col}, r'(?:^|,)${escapeRe2(node)}(?:$|,)')`;

  const m = node.match(/^(.*?)(\d+)$/);
  if (!m) return `(${guard}${exact})`;

  const [, prefix, digits] = m;
  const num = parseInt(digits, 10);
  const lo = `SPLIT(_item, '-')[OFFSET(0)]`;
  const hi = `SPLIT(_item, '-')[OFFSET(1)]`;

  return `(${guard}(${exact} OR EXISTS (
    SELECT 1
    FROM UNNEST(REGEXP_EXTRACT_ALL(${col}, r'(?:^|,)${escapeRe2(prefix)}\\[([^\\]]*)\\]')) AS _body
    CROSS JOIN UNNEST(SPLIT(_body, ',')) AS _item
    WHERE _item = ${sqlString(digits)}
       OR (REGEXP_CONTAINS(_item, r'^[0-9]+-[0-9]+$')
           AND SAFE_CAST(${lo} AS INT64) <= ${num}
           AND SAFE_CAST(${hi} AS INT64) >= ${num}
           AND ${sqlString(digits)} = LPAD(CAST(${num} AS STRING), LENGTH(${lo}), '0'))
  )))`;
}

/** Rows where the job genuinely waited, i.e. where `Start` is a fact rather than a forecast. */
/**
 * Which agent submitted a job, as a STRING expression, or NULL when nothing matched.
 *
 * Reads submission provenance (`WorkDir`, `SubmitLine`) against the per-agent path patterns in
 * `clusters.agentDetection`. Returns `null` for a cluster without the feature so callers can drop
 * the column entirely rather than emit SQL against a table that lacks those columns — Sherlock's
 * squeue dump has neither.
 *
 * Agents are tested in declaration order and the first match wins; the patterns are disjoint in
 * practice, and a CASE keeps one job from being counted under two agents if that ever stops being
 * true.
 *
 * Each source column is tested separately and OR'd, rather than concatenated and tested once: a
 * CONCAT can manufacture a match that spans the join, where one column happens to end `/tmp/claude-`
 * and the next begins with digits. Each is wrapped in IFNULL because `REGEXP_CONTAINS(NULL, ...)` is
 * NULL rather than false, and a NULL disjunct would mask a real match on the other column.
 */
function agentSql(cluster) {
  const cfg = cluster.agentDetection;
  if (!cluster.features?.agentDetection || !cfg) return null;
  const c = cols(cluster);
  const sources = cfg.columns.map((k) => c[k]).filter(Boolean);
  if (!sources.length) return null;
  const whens = cfg.agents
    .map((a) => {
      const test = sources
        .map((col) => `REGEXP_CONTAINS(IFNULL(${col}, ''), ${sqlRegex(a.pattern)})`)
        .join(" OR ");
      return `WHEN ${test} THEN ${sqlString(a.label)}`;
    })
    .join("\n              ");
  return `CASE ${whens}\n              ELSE NULL END`;
}

/**
 * Per-job usage % SQL, or null on a cluster without usage data, so callers drop the columns:
 *
 *   memPct      peak memory / request
 *   cpuPct      CPU time / (NCPUS × elapsed)
 *   gpuUtilPct  busiest 30s utilization sample, per GPU — a peak, not an average
 *   gpuMemPct   peak GPU memory / (GPUs × the node model's memory per GPU)
 *
 * All are NULL unless the row has usage (see `usage` in `clusters.js`): `TotalCPU` reads
 * `00:00:00` rather than NULL on rows without it, so an ungated CPU % would be a confident 0% for
 * every job before 2026-01-22. The GPU pair is also NULL for jobs with no GPU, and for jobs too
 * short to have been sampled. SAFE_DIVIDE covers zero requests and zero-second jobs.
 *
 * `gpuCountExpr` is the caller's GPU count, which lives in `sqlFragments` because it depends on
 * the TRES column resolved at runtime.
 */
function usagePctSql(cluster, gpuCountExpr) {
  const u = cluster.usage;
  if (!cluster.features?.usage || !u) return null;
  const c = cols(cluster);
  const cpuCapacity = `CAST(${c.ncpus} AS FLOAT64) * ${cluster.elapsedSecondsSql}`;
  const present = u.resized
    ? `${u.presentSql} AND NOT ${resizedSql(cluster)}`
    : u.presentSql;
  const gpuSampled =
    `${present} AND ${gpuCountExpr} > 0 ` +
    `AND ${cluster.elapsedSecondsSql} >= ${Number(u.gpuMinSeconds) || 0}`;
  const cpuRaw = `100 * SAFE_DIVIDE(${u.cpuSecondsSql}, ${cpuCapacity})`;
  const cpuOk = u.cpuMaxPct ? ` AND ${cpuRaw} <= ${Number(u.cpuMaxPct)}` : "";
  const gpuMemCapacity = `${gpuCountExpr} * ${gpuMemPerGpuBytesSql(cluster)}`;
  return {
    memPct: `IF(${present}, 100 * SAFE_DIVIDE(${u.memUsedBytesSql}, ${u.memReqBytesSql}), NULL)`,
    cpuPct: `IF(${present}${cpuOk}, ${cpuRaw}, NULL)`,
    gpuUtilPct: `IF(${gpuSampled}, SAFE_DIVIDE(${u.gpuUtilSql}, ${gpuCountExpr}), NULL)`,
    gpuMemPct: `IF(${gpuSampled}, 100 * SAFE_DIVIDE(${u.gpuMemBytesSql}, ${gpuMemCapacity}), NULL)`,
    // The raw pieces, for aggregates that must weight by time rather than average the per-job
    // ratios. Reusing them keeps a job's inclusion identical in the table and in the totals.
    present,
    cpuSeconds: u.cpuSecondsSql,
    cpuCapacity,
    gpuMemCapacity,
  };
}

/**
 * Whether the current `jobs` row belongs to a resized job (see `usage.resized` in `clusters.js`).
 *
 * Reads the raw table because the RESIZING record may be the *other* row of the pair, and it is
 * qualified with `jobs.` because it is only valid in a SELECT over the dedup CTE — unqualified
 * names would bind to the subquery's own alias and match every row.
 */
function resizedSql(cluster) {
  const c = cols(cluster);
  const { state, withinDays } = cluster.usage.resized;
  return `EXISTS (
      SELECT 1 FROM \`${cluster.table}\` AS _rz
      WHERE _rz.${c.state} = ${sqlString(state)}
        AND _rz.${c.jobId} = jobs.${c.jobId}
        AND ABS(TIMESTAMP_DIFF(TIMESTAMP(_rz.${c.submit}), TIMESTAMP(jobs.${c.submit}), DAY))
            <= ${Number(withinDays)})`;
}

/**
 * Memory per GPU, in bytes, for the model a job ran on — NULL when its nodes span more than one
 * model (9 jobs as of 2026-09-22) or match none. Membership goes through `nodeMatchSql`, so bracket
 * ranges like `yen-gpu[2-3]` resolve the same way the node filter does.
 */
function gpuMemPerGpuBytesSql(cluster) {
  const models = cluster.usage?.gpuModels || [];
  const c = cols(cluster);
  if (!models.length || !c.nodeList) return "CAST(NULL AS FLOAT64)";
  const reject = cluster.nodeList?.rejectValuePattern;
  const touches = models.map(
    (m) => `(${m.nodes.map((n) => nodeMatchSql(c.nodeList, n, reject)).join(" OR ")})`,
  );
  const whens = models.map((m, i) => {
    const others = touches.filter((_, j) => j !== i);
    const alone = others.length ? ` AND NOT (${others.join(" OR ")})` : "";
    return `WHEN ${touches[i]}${alone} THEN ${Number(m.memGiB)} * POW(1024, 3)`;
  });
  return `(CASE ${whens.join(" ")} ELSE NULL END)`;
}

function waitCondSql(cluster) {
  const c = cols(cluster);
  return `${c.start} IS NOT NULL AND ${c.start} > ${c.submit}`;
}

function waitSecondsSql(cluster) {
  const c = cols(cluster);
  return `CASE WHEN ${waitCondSql(cluster)}
              THEN TIMESTAMP_DIFF(TIMESTAMP(${c.start}), TIMESTAMP(${c.submit}), SECOND)
              ELSE NULL END`;
}

/**
 * Build a WHERE clause for the given date range and filters.
 *
 * Still async so call sites keep their `Promise.all` shape, though nothing here awaits any more —
 * the node predicate is derived from the node name alone.
 */
async function buildWhere(cluster, start, end, filters = {}, extra = []) {
  const c = cols(cluster);
  const { state, user, partition, node, group } = filters;
  const conditions = [dateClause(cluster, start, end), ...extra];
  if (state && cluster.features.jobStates) {
    conditions.push(`${c.state} LIKE ${sqlString(`%${state}%`)}`);
  }
  if (user) conditions.push(`${c.user} = ${sqlString(user)}`);
  // Matches the canonical form, so the dropdown and the filter agree. Note this is exact rather than
  // membership: filtering `gsb` does not match the queued job that asked for `gsb,normal`.
  if (partition) conditions.push(`${partitionExprSql(cluster)} = ${sqlString(partition)}`);
  if (node && cluster.features.nodeFilter && c.nodeList) {
    conditions.push(nodeMatchSql(c.nodeList, node, cluster.nodeList?.rejectValuePattern));
  }
  // The `c.group` guard keeps a stale selection from emitting SQL against a column Yen lacks.
  if (group && c.group) conditions.push(`${c.group} = ${sqlString(group)}`);
  // Same guard shape: `agentSql` returns null on a cluster without provenance columns, so a stale
  // toggle carried over from the Yen tab emits nothing rather than failing against Sherlock.
  if (filters.agentOnly) {
    const agent = agentSql(cluster);
    if (agent) conditions.push(`(${agent}) IS NOT NULL`);
  }
  // Only valid over the `jobs` CTE — the resize test inside it is qualified `jobs.` — so callers
  // must not pass it where the WHERE runs against the raw table (`getSamplingStats`).
  if (filters.usageOnly) {
    const usage = usagePctSql(cluster, "0");
    if (usage) conditions.push(`(${usage.present})`);
  }
  return conditions.join(" AND ");
}

/** Stable cache-key fragment for a filter set. */
function filterKey(filters = {}) {
  return [
    filters.state,
    filters.user,
    filters.partition,
    filters.node,
    filters.group,
    filters.agentOnly ? "agent" : "",
    filters.usageOnly ? "usage" : "",
  ]
    .map((v) => v || "")
    .join("|");
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * Options for the filter controls, narrowed by whichever global filters are already active.
 *
 * Each list is scoped by the *other* filters but never by itself, the usual faceted-search rule:
 * with a group selected, the user and partition lists should offer only that group's users and
 * partitions, matching the Unique Users and Partitions tiles.
 *
 * The **group list is deliberately never narrowed**. It feeds a plain `<select>`, so if it listed
 * only the group already chosen there would be no way to switch away. The node list is narrowed by
 * group, which is safe for the opposite reason: its control is a free-text combobox, and filtering
 * matches a typed name whether or not the list offers it.
 *
 * Only the global filters (`group`, `node`) participate. The per-tab state/user/partition controls
 * are left out on purpose, so the lists do not shift underfoot as they are used and all four tabs
 * keep sharing one cached result.
 */
export async function getFilterOptions(cluster, start, end, filters = {}) {
  const c = cols(cluster);
  const { group, node } = filters;
  const dc = dateClause(cluster, start, end);
  const base = ck(cluster, "filters", start, end, group || "", node || "");
  const cte = plainCte(cluster);
  const part = partitionRef(cluster);

  const [context, groupScoped] = await Promise.all([
    buildWhere(cluster, start, end, { group, node }),
    buildWhere(cluster, start, end, { group }),
  ]);

  const [users, partitions, states, groups, nodeNames] = await Promise.all([
    runQuery(
      cluster,
      `WITH ${cte}
       SELECT DISTINCT ${c.user} AS val FROM jobs
       WHERE ${context} AND ${c.user} IS NOT NULL ORDER BY val`,
      `${base}_users`,
    ),
    runQuery(
      cluster,
      `WITH ${cte}
       SELECT DISTINCT ${part} AS val FROM jobs
       WHERE ${context} AND ${c.partition} IS NOT NULL ORDER BY val`,
      `${base}_partitions`,
    ),
    cluster.features.jobStates
      ? runQuery(
          cluster,
          `WITH ${cte}
       SELECT DISTINCT
           CASE
               WHEN ${c.state} IS NULL THEN 'UNKNOWN'
               WHEN ${c.state} LIKE 'CANCELLED%' THEN 'CANCELLED'
               ELSE ${c.state}
           END AS val
       FROM jobs WHERE ${context} ORDER BY val`,
          `${base}_states`,
        )
      : Promise.resolve([]),
    c.group
      ? runQuery(
          cluster,
          `WITH ${cte}
       SELECT DISTINCT ${c.group} AS val FROM jobs
       WHERE ${dc} AND ${c.group} IS NOT NULL ORDER BY val`,
          ck(cluster, "filters", start, end, "groups"),
        )
      : Promise.resolve([]),
    getNodeNames(cluster, start, end, groupScoped),
  ]);

  return {
    users: users.map((r) => r.val),
    partitions: partitions.map((r) => r.val),
    states: states.map((r) => r.val),
    groups: groups.map((r) => r.val),
    nodes: nodeNames.nodes,
    nodesTruncated: nodeNames.truncated,
  };
}

export async function getSummary(cluster, start, end, filters = {}) {
  const c = cols(cluster);
  const [where, frag] = await Promise.all([
    buildWhere(cluster, start, end, filters),
    sqlFragments(cluster),
  ]);
  const key = ck(cluster, "summary", start, end, filterKey(filters));

  const selects = [
    "COUNT(*) AS total_jobs",
    `COUNT(DISTINCT ${c.user}) AS unique_users`,
    `COUNT(DISTINCT ${partitionRef(cluster)}) AS unique_partitions`,
  ];
  if (frag.ec2Cost) selects.push(`SUM(${frag.ec2Cost}) AS total_ec2_cost_usd`);
  // A cluster that never observes a job's final state has no state breakdown worth counting.
  if (cluster.features.jobStates) {
    selects.push(
      `COUNTIF(${c.state} = 'COMPLETED') AS completed`,
      `COUNTIF(${c.state} = 'FAILED') AS failed`,
      `COUNTIF(${c.state} LIKE 'CANCELLED%') AS cancelled`,
      `COUNTIF(${c.state} = 'RUNNING') AS running`,
      `COUNTIF(${c.state} = 'PENDING') AS pending`,
      `COUNTIF(${c.state} = 'TIMEOUT') AS timeout`,
      `COUNTIF(${c.state} = 'OUT_OF_MEMORY') AS out_of_memory`,
      `COUNTIF(${c.state} = 'NODE_FAIL') AS node_fail`,
    );
  }

  const rows = await runQuery(
    cluster,
    `WITH ${frag.cte}
     SELECT ${selects.join(",\n         ")}
     FROM jobs WHERE ${where}`,
    key,
  );

  const r = rows[0] || {};
  let stateCounts = null;
  if (cluster.features.jobStates) {
    stateCounts = {};
    for (const stateKey of [
      "completed",
      "failed",
      "cancelled",
      "running",
      "pending",
      "timeout",
      "out_of_memory",
      "node_fail",
    ]) {
      const val = r[stateKey] || 0;
      if (val) stateCounts[stateKey.toUpperCase().replace(/_/g, " ")] = val;
    }
  }

  return {
    total_jobs: r.total_jobs || 0,
    unique_users: r.unique_users || 0,
    unique_partitions: r.unique_partitions || 0,
    total_ec2_cost_usd: frag.ec2Cost ? r.total_ec2_cost_usd || 0 : null,
    state_counts: stateCounts,
  };
}

export async function getTimeline(cluster, start, end, filters = {}) {
  const where = await buildWhere(cluster, start, end, filters);
  const [gran, expr] = granularity(cluster, start, end);
  const key = ck(cluster, "timeline", start, end, filterKey(filters));

  const rows = await runQuery(
    cluster,
    `WITH ${plainCte(cluster)}
     SELECT ${expr} AS period, COUNT(*) AS count
     FROM jobs WHERE ${where}
     GROUP BY period ORDER BY period`,
    key,
  );

  return { granularity: gran, data: rows };
}

export async function getJobs(cluster, start, end, filters = {}) {
  const c = cols(cluster);
  const [where, frag] = await Promise.all([
    buildWhere(cluster, start, end, filters),
    sqlFragments(cluster),
  ]);
  const fk = ck(cluster, "jobs", start, end, filterKey(filters));

  const costTotal = frag.ec2Cost
    ? `, SUM(${frag.ec2Cost}) AS total_ec2_cost_usd`
    : "";

  // Null on clusters without provenance columns, in which case the column is omitted from the
  // SELECT entirely and the dashboard's `agent` guard hides the UI.
  const agent = agentSql(cluster);
  const agentSelect = agent ? `${agent} AS \`Agent\`,` : "";

  const usage = usagePctSql(cluster, "`_gpu_count`");
  const usageSelect = usage
    ? `${usage.memPct} AS mem_used_pct, ${usage.cpuPct} AS cpu_used_pct,
              ${usage.gpuUtilPct} AS gpu_util_pct, ${usage.gpuMemPct} AS gpu_mem_pct,`
    : "";

  const [countRows, rows] = await Promise.all([
    runQuery(
      cluster,
      `WITH ${frag.cte}
       SELECT COUNT(*) AS total${costTotal}
       FROM jobs WHERE ${where}`,
      `cnt_${fk}`,
    ),
    runQuery(
      cluster,
      `WITH ${frag.cte}
       SELECT ${c.jobId} AS \`JobID\`,
              ${c.jobName} AS \`JobName\`,
              ${c.user} AS \`User\`,
              ${partitionRef(cluster)} AS \`Partition\`,
              ${cluster.features.jobStates ? `${c.state} AS \`State\`,` : ""}
              ${c.ncpus} AS \`NCPUS\`,
              ${cluster.elapsedSecondsSql} AS \`ElapsedRaw\`,
              ${c.submit} AS \`Submit\`,
              ${c.start} AS \`Start\`,
              ${c.end || "CAST(NULL AS STRING)"} AS \`End\`,
              ${c.nodeList} AS \`NodeList\`,
              ${agentSelect}
              ${usageSelect}
              \`_mem_gb\` AS ReqMem_GB,
              \`_gpu_count\` AS gpu_count,
              ${waitSecondsSql(cluster)} AS wait_seconds
       FROM jobs WHERE ${where}
       ORDER BY ${c.submit} DESC, ${c.jobId} DESC LIMIT 500`,
      `rows_${fk}`,
    ),
  ]);

  return {
    jobs: rows,
    total: countRows[0]?.total || 0,
    total_ec2_cost_usd: frag.ec2Cost ? countRows[0]?.total_ec2_cost_usd || 0 : null,
  };
}

export async function getClusterUtilization(cluster, start, end, filters = {}) {
  const c = cols(cluster);
  const [where, frag] = await Promise.all([
    buildWhere(cluster, start, end, filters),
    sqlFragments(cluster),
  ]);
  const key = ck(cluster, "cluster", start, end, filterKey(filters));

  const costCol = frag.ec2Cost ? `, SUM(${frag.ec2Cost}) AS ec2_cost_usd` : "";

  const [partitionRows, nodeNames] = await Promise.all([
    runQuery(
      cluster,
      `WITH ${frag.cte}
       SELECT
           ${partitionRef(cluster)} AS \`Partition\`,
           COUNT(*) AS job_count,
           SUM(${c.ncpus}) AS total_cpus,
           SUM(CAST(${c.ncpus} AS FLOAT64) * ${cluster.elapsedSecondsSql}) / 3600 AS cpu_hours,
           AVG(${c.ncpus}) AS avg_cpus_per_job,
           AVG(\`_mem_gb\`) AS avg_mem_gb,
           AVG(${cluster.elapsedSecondsSql}) AS avg_elapsed_seconds,
           AVG(${waitSecondsSql(cluster)}) AS avg_wait_seconds${costCol}
       FROM jobs WHERE ${where}
       GROUP BY ${partitionRef(cluster)} ORDER BY job_count DESC`,
      key,
    ),
    getNodeNames(cluster, start, end, where),
  ]);

  return {
    cpu_by_partition: partitionRows,
    partitions: Object.fromEntries(
      partitionRows.map((r) => [r.Partition, r.job_count]),
    ),
    nodes_used: nodeNames.nodes.length,
    nodes_truncated: nodeNames.truncated,
  };
}

export async function getUserSummaries(cluster, start, end, filters = {}) {
  const c = cols(cluster);
  const [where, frag] = await Promise.all([
    buildWhere(cluster, start, end, filters),
    sqlFragments(cluster),
  ]);
  const key = ck(cluster, "users", start, end, filterKey(filters));
  const elapsed = cluster.elapsedSecondsSql;

  const costCol = frag.ec2Cost ? `SUM(${frag.ec2Cost}) AS ec2_cost_usd,` : "";

  // `MAX`, not a second GROUP BY key. Grouping on (user, group) looks safe because group is a
  // function of user, but it isn't in the presence of NULLs: a user with jobs either side of the
  // December 2025 boundary would split into two rows and be counted twice in the table and the
  // top-10 charts. MAX ignores NULLs, so it yields one row per user and back-fills the group over
  // the era that lacks it — correct precisely because group is a function of user. ANY_VALUE would
  // not do: it is free to return the NULL.
  const groupCol = c.group ? `MAX(${c.group}) AS \`Group\`,` : "";

  // With usage data, read through `u` so each user's utilization ranks on exactly the jobs and
  // arithmetic the Utilization tab uses; `u` carries every job column, so the rest is unchanged.
  const withUsage = Boolean(cluster.features?.usage && cluster.usage);
  const source = withUsage
    ? `WITH ${frag.cte},\n     ${usageRowsCte(cluster, where)}\n     SELECT`
    : `WITH ${frag.cte}\n     SELECT`;
  const usageCols = withUsage
    ? `COUNTIF(mem_pct IS NOT NULL) AS usage_jobs,
         100 * ${USAGE_WEIGHTED.mem.replace(" AS mem_weighted", " AS mem_weighted_pct")},
         100 * ${USAGE_WEIGHTED.cpu.replace(" AS cpu_weighted", " AS cpu_weighted_pct")},
         ${USAGE_WEIGHTED.gpu},`
    : "";

  return runQuery(
    cluster,
    `${source}
         ${c.user} AS \`User\`,
         ${groupCol}
         COUNT(*) AS job_count,
         SUM(${c.ncpus}) AS total_cpus,
         SUM(${elapsed}) AS total_elapsed,
         SUM(CAST(${c.ncpus} AS FLOAT64) * ${elapsed}) / 3600 AS cpu_hours,
         ${costCol}
         ${usageCols}
         SUM(IFNULL(${waitSecondsSql(cluster)}, 0)) / 3600.0 AS total_wait_hours
     FROM ${withUsage ? "u" : `jobs WHERE ${where}`}
     GROUP BY ${c.user} ORDER BY cpu_hours DESC`,
    key,
  );
}

/**
 * Per-group aggregates. Empty on clusters with no group column, without emitting SQL.
 *
 * `GROUP` is a BigQuery reserved word: `cols()` hands it back already backticked and the output
 * alias is written explicitly, but the GROUP BY must name the *expression*, never the alias — the
 * same trap `Partition` sprang earlier.
 */
export async function getGroupSummaries(cluster, start, end, filters = {}) {
  const c = cols(cluster);
  if (!c.group) return [];

  const [where, frag] = await Promise.all([
    buildWhere(cluster, start, end, filters),
    sqlFragments(cluster),
  ]);
  const key = ck(cluster, "groups", start, end, filterKey(filters));
  const elapsed = cluster.elapsedSecondsSql;
  const costCol = frag.ec2Cost ? `SUM(${frag.ec2Cost}) AS ec2_cost_usd,` : "";

  // No total_elapsed: summing observed runtimes across a whole group is a number with no
  // interpretation, especially where those runtimes are lower bounds.
  return runQuery(
    cluster,
    `WITH ${frag.cte}
     SELECT
         ${c.group} AS \`Group\`,
         COUNT(*) AS job_count,
         COUNT(DISTINCT ${c.user}) AS user_count,
         SUM(${c.ncpus}) AS total_cpus,
         SUM(CAST(${c.ncpus} AS FLOAT64) * ${elapsed}) / 3600 AS cpu_hours,
         ${costCol}
         SUM(IFNULL(${waitSecondsSql(cluster)}, 0)) / 3600.0 AS total_wait_hours
     FROM jobs WHERE ${where}
     GROUP BY ${c.group} ORDER BY cpu_hours DESC`,
    key,
  );
}

export async function getWaitTimes(cluster, start, end, filters = {}) {
  const c = cols(cluster);
  const where = await buildWhere(cluster, start, end, filters, [waitCondSql(cluster)]);
  const [gran, expr] = granularity(cluster, start, end);
  const key = ck(cluster, "wait", start, end, filterKey(filters));
  const diff = `TIMESTAMP_DIFF(TIMESTAMP(${c.start}), TIMESTAMP(${c.submit}), SECOND)`;

  const rows = await runQuery(
    cluster,
    `WITH ${plainCte(cluster)}
     SELECT
         ${expr} AS period,
         AVG(${diff}) / 60.0 AS avg_wait_minutes,
         APPROX_QUANTILES(${diff} / 60.0, 100)[OFFSET(50)] AS median_wait_minutes,
         MAX(${diff}) / 60.0 AS max_wait_minutes
     FROM jobs WHERE ${where}
     GROUP BY period ORDER BY period`,
    key,
  );

  return { granularity: gran, data: rows };
}

/**
 * One row per agent: job count, distinct users, CPU hours, and first/last submission.
 *
 * Jobs with no agent marker are grouped under a NULL agent and returned alongside the rest, so the
 * dashboard can show agent work as a *share* of the range rather than an unanchored count. Callers
 * split the NULL row out; keeping it in one query keeps the two numbers consistent.
 */
export async function getAgentSummaries(cluster, start, end, filters = {}) {
  const c = cols(cluster);
  const agent = agentSql(cluster);
  if (!agent) return [];
  const [where, frag] = await Promise.all([
    buildWhere(cluster, start, end, filters),
    sqlFragments(cluster),
  ]);
  const cost = frag.ec2Cost ? `, SUM(${frag.ec2Cost}) AS ec2_cost_usd` : "";

  return runQuery(
    cluster,
    `WITH ${frag.cte}
     SELECT ${agent} AS agent,
            COUNT(*) AS job_count,
            COUNT(DISTINCT ${c.user}) AS unique_users,
            SUM(${c.ncpus} * ${cluster.elapsedSecondsSql}) / 3600.0 AS cpu_hours,
            MIN(${c.submit}) AS first_submit,
            MAX(${c.submit}) AS last_submit${cost}
     FROM jobs WHERE ${where}
     GROUP BY agent ORDER BY job_count DESC`,
    ck(cluster, "agent_summaries", start, end, filterKey(filters)),
  );
}

/**
 * Agent jobs and distinct agent users per period — the trend series.
 *
 * Only rows with an agent are returned; a NULL-agent bucket would dwarf every agent series on the
 * same axis and make the trend unreadable. The share-of-total figure comes from
 * `getAgentSummaries`, which does keep the NULL row.
 */
export async function getAgentsByPeriod(cluster, start, end, filters = {}) {
  const c = cols(cluster);
  const agent = agentSql(cluster);
  if (!agent) return { granularity: "month", data: [] };
  const where = await buildWhere(cluster, start, end, filters);
  const [gran, expr] = granularity(cluster, start, end);

  const rows = await runQuery(
    cluster,
    `WITH ${plainCte(cluster)}
     SELECT ${expr} AS period,
            ${agent} AS agent,
            COUNT(*) AS job_count,
            COUNT(DISTINCT ${c.user}) AS unique_users
     FROM jobs
     WHERE ${where} AND (${agent}) IS NOT NULL
     GROUP BY period, agent ORDER BY period`,
    ck(cluster, "agents_period", start, end, filterKey(filters)),
  );

  return { granularity: gran, data: rows };
}

/**
 * Per-user agent usage: which agents a user submits with, and how much.
 *
 * Restricted to agent-submitted jobs — a user's non-agent work is already the Users tab's job.
 */
export async function getAgentUsers(cluster, start, end, filters = {}) {
  const c = cols(cluster);
  const agent = agentSql(cluster);
  if (!agent) return [];
  const where = await buildWhere(cluster, start, end, filters);

  return runQuery(
    cluster,
    `WITH ${plainCte(cluster)}
     SELECT ${c.user} AS \`User\`,
            ${agent} AS agent,
            COUNT(*) AS job_count,
            SUM(${c.ncpus} * ${cluster.elapsedSecondsSql}) / 3600.0 AS cpu_hours,
            MAX(${c.submit}) AS last_submit
     FROM jobs
     WHERE ${where} AND (${agent}) IS NOT NULL
     GROUP BY \`User\`, agent ORDER BY job_count DESC`,
    ck(cluster, "agent_users", start, end, filterKey(filters)),
  );
}

export async function getUsersByPeriod(cluster, start, end, filters = {}) {
  const c = cols(cluster);
  const where = await buildWhere(cluster, start, end, filters);
  const [gran, expr] = granularity(cluster, start, end);
  const key = ck(cluster, "users_period", start, end, filterKey(filters));

  // Each user is counted ONCE per period, under the segment where they used the most CPU-hours
  // (ties: more jobs, then name), so the stacked bar's height is the true count of unique users.
  // Segment by group where the cluster has one (Sherlock: Account), else by partition. Counting a
  // user in every segment they touched double-counts anyone who submits to two partitions.
  const byGroup = Boolean(c.group);
  const segment = byGroup
    ? `IFNULL(CAST(${c.group} AS STRING), '(no group recorded)')`
    : partitionRef(cluster);

  const rows = await runQuery(
    cluster,
    `WITH ${plainCte(cluster)},
     per_user AS (
         SELECT ${expr} AS period, ${c.user} AS u, ${segment} AS segment,
                SUM(CAST(IFNULL(${c.ncpus}, 0) AS FLOAT64) * IFNULL(${cluster.elapsedSecondsSql}, 0)) AS cpu_s,
                COUNT(*) AS n
         FROM jobs WHERE ${where}
         GROUP BY period, u, segment
     ),
     main AS (
         SELECT period, segment, ROW_NUMBER() OVER (
             PARTITION BY period, u ORDER BY cpu_s DESC, n DESC, segment
         ) AS rn
         FROM per_user
     )
     SELECT period, segment AS \`Segment\`, COUNT(*) AS unique_users
     FROM main WHERE rn = 1
     GROUP BY period, segment ORDER BY period`,
    key,
  );

  return { granularity: gran, dimension: byGroup ? "group" : "partition", data: rows };
}

/**
 * Per-job usage columns over the dedup CTE, as a CTE named `u` — shared by the Utilization tab and
 * the Users tab so a job counts toward a resource identically in both. `SELECT *` keeps every job
 * column available for the caller's own aggregates. It must be a CTE rather than inlined into
 * `SUM()`: the resize test inside `usagePctSql` is a correlated EXISTS, which BigQuery will not
 * evaluate inside an aggregate.
 *
 * Every factor of a byte × second product is FLOAT64, because the sums overflow INT64.
 */
function usageRowsCte(cluster, where) {
  const u = cluster.usage;
  const usage = usagePctSql(cluster, "`_gpu_count`");
  return `u AS (
       SELECT *,
              ${usage.memPct} AS mem_pct,
              ${usage.cpuPct} AS cpu_pct,
              ${usage.gpuUtilPct} AS gpu_util_pct,
              ${usage.gpuMemPct} AS gpu_mem_pct,
              CAST(${cluster.elapsedSecondsSql} AS FLOAT64) AS el,
              CAST(${u.memUsedBytesSql} AS FLOAT64) AS mem_used,
              CAST(${u.memReqBytesSql} AS FLOAT64) AS mem_req,
              ${usage.cpuSeconds} AS cpu_s,
              ${usage.cpuCapacity} AS cpu_cap,
              \`_gpu_count\` AS gpus,
              CAST(${u.gpuMemBytesSql} AS FLOAT64) AS gpu_mem_used,
              ${usage.gpuMemCapacity} AS gpu_mem_cap
       FROM jobs WHERE ${where}
     )`;
}

/**
 * Time-weighted usage aggregates over `usageRowsCte`, for any GROUP BY. Each counts only the jobs
 * whose per-job % is populated, so the denominators match the columns in the jobs list.
 */
const USAGE_WEIGHTED = {
  mem: `SAFE_DIVIDE(SUM(IF(mem_pct IS NOT NULL, mem_used * el, 0)),
                       SUM(IF(mem_pct IS NOT NULL, mem_req * el, 0))) AS mem_weighted,
           SUM(IF(mem_pct IS NOT NULL, GREATEST(mem_req - mem_used, 0) * el, 0))
               / POW(1024, 3) / 3600 AS mem_unused_gib_hours`,
  cpu: `SAFE_DIVIDE(SUM(IF(cpu_pct IS NOT NULL, cpu_s, 0)),
                       SUM(IF(cpu_pct IS NOT NULL, cpu_cap, 0))) AS cpu_weighted,
           SUM(IF(cpu_pct IS NOT NULL, GREATEST(cpu_cap - cpu_s, 0), 0)) / 3600 AS cpu_idle_hours`,
  gpu: `SUM(IF(gpu_util_pct IS NOT NULL, gpus * el, 0)) / 3600 AS gpu_hours,
           SUM(IF(gpu_util_pct = 0, gpus * el, 0)) / 3600 AS gpu_idle_hours`,
};

/**
 * Requested vs used, for the Utilization tab: `{ summary, histogram }`, or null on a cluster
 * without usage data.
 *
 * Two views of the same jobs, because they answer different questions. The **median** is the
 * typical job; the **time-weighted** share is resource-hours used over resource-hours reserved, where
 * a week-long job outweighs a thousand one-minute ones. Over-requesting is concentrated in short
 * jobs, so the two routinely differ several-fold (memory: ~3% median against ~38% weighted).
 *
 * A job counts toward a resource exactly when its column in the jobs list is populated — every
 * filter reuses the `usagePctSql` expressions rather than restating them.
 *
 * GPU utilization gets no time-weighted figure: `GPUUtil` is the busiest 30s sample, and weighting
 * peaks by hours would manufacture an average Slurm never measured. What *is* sound is GPU-hours in
 * jobs whose peak was 0 — no sample ever caught the GPU working.
 *
 * Byte × second products overflow INT64 when summed, so every factor is cast to FLOAT64 first.
 */
export async function getUtilization(cluster, start, end, filters = {}) {
  if (!cluster.features?.usage || !cluster.usage) return null;
  const [where, frag] = await Promise.all([
    buildWhere(cluster, start, end, filters),
    sqlFragments(cluster),
  ]);
  const key = ck(cluster, "utilization", start, end, filterKey(filters));

  const base = `WITH ${frag.cte},
     ${usageRowsCte(cluster, where)}`;

  const [summaryRows, histogram] = await Promise.all([
    runQuery(
      cluster,
      `${base}
       SELECT
           COUNT(*) AS jobs_in_range,

           COUNTIF(mem_pct IS NOT NULL) AS mem_jobs,
           APPROX_QUANTILES(mem_pct, 100)[OFFSET(50)] AS mem_median,
           ${USAGE_WEIGHTED.mem},

           COUNTIF(cpu_pct IS NOT NULL) AS cpu_jobs,
           APPROX_QUANTILES(cpu_pct, 100)[OFFSET(50)] AS cpu_median,
           ${USAGE_WEIGHTED.cpu},

           COUNTIF(gpu_util_pct IS NOT NULL) AS gpu_jobs,
           APPROX_QUANTILES(gpu_util_pct, 100)[OFFSET(50)] AS gpu_util_median,
           ${USAGE_WEIGHTED.gpu},

           COUNTIF(gpu_mem_pct IS NOT NULL) AS gpu_mem_jobs,
           APPROX_QUANTILES(gpu_mem_pct, 100)[OFFSET(50)] AS gpu_mem_median,
           SAFE_DIVIDE(SUM(IF(gpu_mem_pct IS NOT NULL, gpu_mem_used * el, 0)),
                       SUM(IF(gpu_mem_pct IS NOT NULL, gpu_mem_cap * el, 0))) AS gpu_mem_weighted
       FROM u`,
      `${key}_summary`,
    ),
    // Ten 10% bins plus one for anything over 100%. Exactly 100% lands in 90–100, so a job that
    // used precisely what it asked for is not reported as over.
    runQuery(
      cluster,
      `${base}
       SELECT m.metric,
              IF(m.pct > 100, 10, LEAST(CAST(FLOOR(m.pct / 10) AS INT64), 9)) AS bin,
              COUNT(*) AS jobs
       FROM u, UNNEST([
           STRUCT('mem' AS metric, mem_pct AS pct),
           STRUCT('cpu', cpu_pct),
           STRUCT('gpu_util', gpu_util_pct),
           STRUCT('gpu_mem', gpu_mem_pct)
       ]) AS m
       WHERE m.pct IS NOT NULL
       GROUP BY m.metric, bin ORDER BY m.metric, bin`,
      `${key}_histogram`,
    ),
  ]);

  return { summary: summaryRows[0] || {}, histogram };
}

// ---------------------------------------------------------------------------
// Crankiness: bad experiences per user, with waiting judged against fair share
// ---------------------------------------------------------------------------

/** `cpu=`, `mem=` (as MB) and GPU count out of a TRES string such as `cpu=8,mem=64G,gres/gpu=1`. */
function tresSql(col) {
  const memNum = `SAFE_CAST(REGEXP_EXTRACT(${col}, r'(?:^|,)mem=([0-9.]+)') AS FLOAT64)`;
  const memUnit = `REGEXP_EXTRACT(${col}, r'(?:^|,)mem=[0-9.]+([KMGT]?)')`;
  return {
    cpu: `IFNULL(SAFE_CAST(REGEXP_EXTRACT(${col}, r'(?:^|,)cpu=([0-9]+)') AS FLOAT64), 0)`,
    memMB: `IFNULL(${memNum} * CASE ${memUnit} WHEN 'K' THEN 1 / 1024 WHEN 'G' THEN 1024
                                     WHEN 'T' THEN 1024 * 1024 ELSE 1 END, 0)`,
    gpu: `IFNULL(SAFE_CAST(REGEXP_EXTRACT(${col}, r'gres/gpu[^=,]*=([0-9]+)') AS FLOAT64), 0)`,
  };
}

/** First and last top-of-hour instants in [from, to): the hourly samples an interval covers. */
function hourlyInstantsSql(from, to) {
  const first = `DATETIME_ADD(DATETIME_TRUNC(DATETIME_SUB(${from}, INTERVAL 1 MICROSECOND), HOUR), INTERVAL 1 HOUR)`;
  const last = `DATETIME_TRUNC(DATETIME_SUB(${to}, INTERVAL 1 MICROSECOND), HOUR)`;
  // BigQuery has no GENERATE_DATETIME_ARRAY. The dump's DATETIMEs are zoneless, and TIMESTAMP()
  // reads them as UTC, so the round trip is exact; samples are TIMESTAMPs from here on.
  return `GENERATE_TIMESTAMP_ARRAY(TIMESTAMP(${first}), TIMESTAMP(${last}), INTERVAL 1 HOUR)`;
}

/**
 * The shared CTEs behind every Crankiness query. Ends with `uh`: one row per (hour, user) that
 * had work running or eligible to run, with `state` saying how that user's waiting is classified:
 *
 *   starved   the pool was contended, the user held less than their fair share, and at least one
 *             of their waiting jobs would have fit inside it. Someone else had their slice.
 *   notfull   waiting, but no resource in the pool was fully claimed: fragmentation (a job too big
 *             for any node's free space) or nodes held idle for a large job's planned start.
 *   nodes     every waiting job was blocked on unavailable nodes (outage, drain, reservation).
 *   selfq     the pool was contended and the user already held at least their fair share: waiting
 *             behind their own work. Not pain.
 *   cap       every waiting job was at a per-user or per-QOS limit. Policy, not contention.
 *   NULL      running, not waiting.
 *
 * Time is sampled at the top of each hour, so each sample stands for one user-hour. A wait shorter
 * than an hour is caught with probability (wait / 1 h), which keeps totals unbiased.
 *
 * Fair share is max-min ("water-filling") over dominant shares: sort users by demand, and give
 * each min(demand, level), where the level is set so the shares sum to the pool. Counting a
 * user's demand on their dominant resource alone makes the level conservative — it assumes their
 * other resources are as scarce as their scarcest — so "starved" errs toward undercounting.
 *
 * `fair` is NULL when total demand fits in the pool, i.e. nobody could be starved by anybody.
 */
/**
 * `segments` (from `lib/capacity.js`) as a CTE body: one row per pool and stretch of time with
 * constant capacity, `[c_from, c_to)`. The times become TIMESTAMPs read as UTC, matching the hourly
 * samples (see `hourlyInstantsSql`).
 */
function capacitySql(segments) {
  const ts = (t) => `TIMESTAMP ${sqlString(t.replace("T", " "))}`;
  const rows = segments.map((s, i) =>
    i === 0
      ? `STRUCT(${sqlString(s.pool)} AS c_pool, ${ts(s.from)} AS c_from, ${ts(s.to)} AS c_to, ` +
        `${Number(s.cpus)} AS cap_cpu, ${Number(s.memMB)} AS cap_mem, ${Number(s.gpus)} AS cap_gpu)`
      : `(${sqlString(s.pool)}, ${ts(s.from)}, ${ts(s.to)}, ${Number(s.cpus)}, ${Number(s.memMB)}, ${Number(s.gpus)})`,
  );
  return `SELECT * FROM UNNEST([\n           ${rows.join(",\n           ")}\n         ])`;
}

function crankinessCtes(cluster, start, end, segments) {
  const k = cluster.crankiness;
  const c = cols(cluster);
  const alloc = tresSql("`AllocTRES`");
  const req = tresSql("`ReqTRES`");
  const r0 = `DATETIME ${sqlString(`${start} 00:00:00`)}`;
  const r1End = `DATETIME ${sqlString(`${addDays(end, 1)} 00:00:00`)}`;
  const notWaiting = k.notWaitingReasons.map(sqlString).join(", ");
  // A pool with every node down has zero capacity; shares are 0 there, and `classified` calls
  // anyone waiting in it stuck on the system.
  const dom = (cpu, mem, gpu) =>
    `IF(cap_cpu > 0, GREATEST(${cpu} / cap_cpu, ${mem} / cap_mem, IF(cap_gpu > 0, ${gpu} / cap_gpu, 0)), 0)`;

  return `${plainCte(cluster)},
     -- Data is complete through the end of the newest snapshot's day; never sample past it.
     params AS (
       SELECT ${r0} AS r0,
              LEAST(${r1End}, (SELECT DATETIME_ADD(DATETIME(MAX(\`SnapshotDate\`)), INTERVAL 1 DAY)
                               FROM \`${cluster.table}\`)) AS r1
     ),
     capacity AS (
         ${capacitySql(segments)}
     ),
     j AS (
       SELECT
           ${c.user} AS u,
           IF(${c.partition} = ${sqlString(cluster.gpuPartition)}
              OR (STRPOS(${c.partition}, ',') > 0 AND ${req.gpu} > 0), 'gpu', 'cpu') AS pool,
           ${c.start} AS st,
           \`Eligible\` AS el,
           -- A job with no end was still running or waiting at its last snapshot.
           IFNULL(${c.end}, LEAST(DATETIME_ADD(DATETIME(\`SnapshotDate\`), INTERVAL 1 DAY), p.r1)) AS fin,
           CASE
               WHEN REGEXP_CONTAINS(IFNULL(\`Reason\`, ''), ${sqlRegex(k.capReasons)}) THEN 'cap'
               WHEN REGEXP_CONTAINS(IFNULL(\`Reason\`, ''), ${sqlRegex(k.nodeReasons)}) THEN 'nodes'
               ELSE 'contention'
           END AS why,
           ${c.start} IS NULL
               AND (IFNULL(\`Restarts\`, 0) > 0 OR IFNULL(\`Reason\`, '') IN (${notWaiting})) AS never_waiting,
           ${alloc.cpu} AS a_cpu, ${alloc.memMB} AS a_mem, ${alloc.gpu} AS a_gpu,
           ${req.cpu} AS q_cpu, ${req.memMB} AS q_mem, ${req.gpu} AS q_gpu
       FROM jobs, params p
     ),
     run AS (
       SELECT h, pool, u, SUM(a_cpu) AS cpu, SUM(a_mem) AS mem, SUM(a_gpu) AS gpu
       FROM j, params p,
            UNNEST(${hourlyInstantsSql("GREATEST(st, p.r0)", "LEAST(fin, p.r1)")}) AS h
       WHERE st IS NOT NULL AND st < p.r1 AND fin > p.r0
       GROUP BY h, pool, u
     ),
     pend AS (
       SELECT h, j.pool, u,
              SUM(IF(why = 'contention', q_cpu, 0)) AS cpu,
              SUM(IF(why = 'contention', q_mem, 0)) AS mem,
              SUM(IF(why = 'contention', q_gpu, 0)) AS gpu,
              MIN(IF(why = 'contention', ${dom("q_cpu", "q_mem", "q_gpu")}, NULL)) AS min_job_dom,
              LOGICAL_OR(why = 'contention') AS has_cont,
              LOGICAL_OR(why = 'nodes') AS has_nodes,
              LOGICAL_OR(why = 'cap') AS has_cap
       FROM j, params p,
            UNNEST(${hourlyInstantsSql(
              "GREATEST(el, p.r0)",
              `LEAST(IFNULL(st, LEAST(fin, DATETIME_ADD(el, INTERVAL ${Number(k.maxPendingDays)} DAY))), p.r1)`,
            )}) AS h,
            capacity
       WHERE NOT never_waiting AND el IS NOT NULL AND el < p.r1 AND IFNULL(st, fin) > p.r0
         AND c_pool = j.pool AND h >= c_from AND h < c_to
       GROUP BY h, j.pool, u
     ),
     upool AS (
       SELECT h, pool, u,
              ${dom("IFNULL(run.cpu, 0)", "IFNULL(run.mem, 0)", "IFNULL(run.gpu, 0)")} AS held,
              ${dom(
                "IFNULL(run.cpu, 0) + IFNULL(pend.cpu, 0)",
                "IFNULL(run.mem, 0) + IFNULL(pend.mem, 0)",
                "IFNULL(run.gpu, 0) + IFNULL(pend.gpu, 0)",
              )} AS dem,
              pend.min_job_dom,
              IFNULL(pend.has_cont, FALSE) AS has_cont,
              IFNULL(pend.has_nodes, FALSE) AS has_nodes,
              IFNULL(pend.has_cap, FALSE) AS has_cap,
              cap_cpu = 0 AS pool_down
       FROM run FULL OUTER JOIN pend USING (h, pool, u)
            JOIN capacity ON c_pool = pool AND h >= c_from AND h < c_to
     ),
     wf AS (
       SELECT *,
              COUNT(*) OVER (PARTITION BY h, pool) AS n,
              ROW_NUMBER() OVER (PARTITION BY h, pool ORDER BY dem, u) AS k,
              IFNULL(SUM(dem) OVER (PARTITION BY h, pool ORDER BY dem, u
                                    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS cum_before
       FROM upool
     ),
     lvl AS (
       SELECT h, pool,
              ARRAY_AGG(IF(dem >= (1 - cum_before) / (n - k + 1), (1 - cum_before) / (n - k + 1), NULL)
                        IGNORE NULLS ORDER BY k LIMIT 1)[SAFE_OFFSET(0)] AS fair
       FROM wf GROUP BY h, pool
     ),
     classified AS (
       SELECT upool.*, lvl.fair,
              CASE
                  WHEN pool_down AND (has_cont OR has_nodes) THEN 'nodes'
                  WHEN has_cont AND lvl.fair IS NULL THEN 'notfull'
                  WHEN has_cont AND held + min_job_dom <= lvl.fair + 1e-9 THEN 'starved'
                  WHEN has_cont THEN 'selfq'
                  WHEN has_nodes THEN 'nodes'
                  WHEN has_cap THEN 'cap'
              END AS state
       FROM upool JOIN lvl USING (h, pool)
     ),
     -- One row per (hour, user): a user waiting in both pools takes the worse of the two.
     uh AS (
       SELECT h, u,
              ARRAY_AGG(state IGNORE NULLS ORDER BY CASE state WHEN 'starved' THEN 1
                  WHEN 'notfull' THEN 2 WHEN 'nodes' THEN 3 WHEN 'selfq' THEN 4 ELSE 5 END
                  LIMIT 1)[SAFE_OFFSET(0)] AS state
       FROM classified GROUP BY h, u
     )`;
}

/**
 * Per-job pains, per user-week: out-of-memory failures after real runtime, jobs their owner
 * cancelled after a long wait without ever starting, and jobs the system interrupted.
 *
 * "Gave up" requires the canceller to be the owner (`CANCELLED by <user>`), the job to have never
 * started, and a reason that is not a hold or dependency: cancelling a job whose upstream failed is
 * housekeeping, not giving up.
 */
function crankinessJobPainsSql(cluster, start, end) {
  const k = cluster.crankiness;
  const c = cols(cluster);
  const t = k.thresholds;
  const notWaiting = k.notWaitingReasons.map(sqlString).join(", ");
  const interrupted = k.interruptedStates.map(sqlString).join(", ");
  const state = `REGEXP_EXTRACT(${c.state}, r'^\\S+')`;
  return `SELECT DATE_TRUNC(DATE(${c.end}), WEEK) AS week, ${c.user} AS u,
           COUNTIF(${state} = 'OUT_OF_MEMORY' AND ${c.elapsed} >= ${Number(t.oomMinSeconds)}) AS oom_jobs,
           SUM(IF(${state} = 'OUT_OF_MEMORY' AND ${c.elapsed} >= ${Number(t.oomMinSeconds)},
                  ${c.ncpus} * ${c.elapsed} / 3600, 0)) AS oom_core_hours,
           COUNTIF(${state} = 'CANCELLED' AND ${c.start} IS NULL
                   AND REGEXP_EXTRACT(${c.state}, r'^CANCELLED by (\\S+)') = ${c.user}
                   AND IFNULL(\`Restarts\`, 0) = 0
                   AND IFNULL(\`Reason\`, '') NOT IN (${notWaiting})
                   AND DATETIME_DIFF(${c.end}, \`Eligible\`, MINUTE) >= ${Number(t.gaveUpMinMinutes)}) AS gave_up_jobs,
           COUNTIF(${state} IN (${interrupted})) AS interrupted_jobs
       FROM jobs
       WHERE ${c.end} >= DATETIME ${sqlString(`${start} 00:00:00`)}
         AND ${c.end} < DATETIME ${sqlString(`${addDays(end, 1)} 00:00:00`)}
       GROUP BY week, u`;
}

function crankinessQueries(cluster, start, end, segments) {
  const ctes = crankinessCtes(cluster, start, end, segments);
  const c = cols(cluster);
  return {
    users: `WITH ${ctes},
       waits AS (
         SELECT DATE_TRUNC(DATE(h), WEEK) AS week, u,
                COUNTIF(state = 'starved') AS starved_hours,
                COUNTIF(state IN ('notfull', 'nodes')) AS system_wait_hours,
                COUNTIF(state = 'selfq') AS selfq_hours,
                COUNTIF(state = 'cap') AS cap_hours
         FROM uh GROUP BY week, u
       ),
       pains AS (${crankinessJobPainsSql(cluster, start, end)}),
       -- Active: submitted, running or eligible to run during the week.
       active AS (
         SELECT DISTINCT DATE_TRUNC(DATE(h), WEEK) AS week, u FROM uh
         UNION DISTINCT
         SELECT DATE_TRUNC(DATE(${c.submit}), WEEK), ${c.user} FROM jobs
         WHERE ${dateClause(cluster, start, end)}
       )
       SELECT week, u AS User,
              IFNULL(starved_hours, 0) AS starved_hours,
              IFNULL(system_wait_hours, 0) AS system_wait_hours,
              IFNULL(selfq_hours, 0) AS selfq_hours,
              IFNULL(cap_hours, 0) AS cap_hours,
              IFNULL(oom_jobs, 0) AS oom_jobs,
              IFNULL(oom_core_hours, 0) AS oom_core_hours,
              IFNULL(gave_up_jobs, 0) AS gave_up_jobs,
              IFNULL(interrupted_jobs, 0) AS interrupted_jobs
       FROM active LEFT JOIN waits USING (week, u) LEFT JOIN pains USING (week, u)
       WHERE week >= DATE_TRUNC(DATE ${sqlString(start)}, WEEK)
       ORDER BY week, User`,
    daily: `WITH ${ctes}
       SELECT DATE(h) AS day, state, COUNT(*) AS user_hours, COUNT(DISTINCT u) AS users
       FROM uh WHERE state IS NOT NULL
       GROUP BY day, state ORDER BY day, state`,
    hogs: `WITH ${ctes},
       starving AS (
         SELECT h, pool, COUNTIF(state = 'starved') AS n_starved FROM classified
         GROUP BY h, pool HAVING n_starved > 0
       )
       SELECT u AS User, pool,
              COUNT(*) AS hours_over,
              AVG(held) AS avg_held_share,
              AVG(fair) AS avg_fair_share,
              AVG(n_starved) AS avg_starved_users
       FROM classified JOIN starving USING (h, pool)
       WHERE held > fair
       GROUP BY User, pool
       ORDER BY hours_over DESC
       LIMIT 25`,
    asOf: `SELECT DATETIME_SUB(LEAST(DATETIME ${sqlString(`${addDays(end, 1)} 00:00:00`)},
                  DATETIME_ADD(DATETIME(MAX(\`SnapshotDate\`)), INTERVAL 1 DAY)), INTERVAL 1 HOUR) AS last_hour
       FROM \`${cluster.table}\``,
  };
}

const configCache = new Map();

/**
 * The newest cluster-config JSON in the cluster's `clusterConfig.table`, as `{ config, file }`, or
 * null when the cluster has none or it can't be read (table not created yet, no access). The table
 * gains a file only when the config changed, named with the time it was published, so the newest
 * name is current; every file holds the full history. Cached like query results, null included.
 */
export async function getClusterConfig(cluster) {
  if (!cluster.clusterConfig) return null;
  const hit = configCache.get(cluster.id);
  if (hit && Date.now() - hit.fetchedAt < CACHE_TTL) return hit.result;
  let result = null;
  try {
    const files = await datasetFor(cluster).table(cluster.clusterConfig.table).listFiles();
    const latest = [...files].sort((a, b) => (a.path < b.path ? -1 : 1)).at(-1);
    if (latest) {
      const config = JSON.parse(await latest.read({ asText: true }));
      if (config.schema === "slurm-cluster-config/1") result = { config, file: latest.path };
      else console.warn(`${latest.path}: unknown schema ${config.schema}; using fallback capacity`);
    }
  } catch (err) {
    console.warn(`Cluster config for ${cluster.id} unavailable; using fallback capacity.`, err);
  }
  configCache.set(cluster.id, { result, fetchedAt: Date.now() });
  return result;
}

/**
 * Pool capacity for the Crankiness window: segments from the cluster config when it can be read,
 * else the fixed `fallback` capacities in `clusters.js`.
 */
async function crankinessCapacity(cluster, start, end) {
  const pools = cluster.pools;
  const cfg = await getClusterConfig(cluster);
  if (cfg) {
    const segments = capacitySegments(cfg.config, pools, start, addDays(end, 1));
    if (pools.every((p) => segments.some((s) => s.pool === p.id))) {
      return { source: "config", file: cfg.file, segments };
    }
  }
  return { source: "fallback", file: null, segments: fallbackSegments(pools) };
}

/**
 * Crankiness, for the Crankiness tab: `{ users, daily, hogs, asOf, capacity }`, or null on a
 * cluster without the feature.
 *
 *   users     one row per user-week: hours in each waiting state and the per-job pains. Whether a
 *             week was bad is decided in the tab, so its threshold can change without a re-query.
 *   daily     user-hours per day in each waiting state, for the stacked area chart.
 *   hogs      users above their fair share while someone in the same pool was starved.
 *   asOf      the last hour sampled, since data stops at the newest snapshot, not at today.
 *   capacity  `{ source, file, segments }`: where pool capacity came from and its values over time.
 *
 * Node and group filters are deliberately ignored: fair share is a property of the whole pool, and
 * judging it over a subset of jobs would make everyone look under-served.
 */
export async function getCrankiness(cluster, start, end) {
  if (!cluster.features?.crankiness || !cluster.crankiness) return null;
  const key = ck(cluster, "crankiness", start, end);
  const capacity = await crankinessCapacity(cluster, start, end);
  const sql = crankinessQueries(cluster, start, end, capacity.segments);
  const [users, daily, hogs, asOf] = await Promise.all([
    runQuery(cluster, sql.users, `${key}_users`),
    runQuery(cluster, sql.daily, `${key}_daily`),
    runQuery(cluster, sql.hogs, `${key}_hogs`),
    runQuery(cluster, sql.asOf, `${key}_asof`),
  ]);
  // The config itself too, for the tab's event markers (cached, so this costs nothing extra).
  const config = capacity.source === "config" ? (await getClusterConfig(cluster))?.config ?? null : null;
  return { users, daily, hogs, asOf: asOf[0]?.last_hour ?? null, capacity, config };
}

/**
 * The SQL behind `getCrankiness`, for checking it outside the browser. Pass a parsed cluster
 * config to use its capacity, or nothing for the fallback.
 */
export function crankinessSqlForTesting(cluster, start, end, config = null) {
  const pools = cluster.pools;
  const segments = config ? capacitySegments(config, pools, start, addDays(end, 1)) : fallbackSegments(pools);
  return { ...crankinessQueries(cluster, start, end, segments), segments };
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

/**
 * The SQL behind the Overview tab. `unit` is the users chart's bucket (`day` / `week` / `month`,
 * from `granularity`, so it matches the other tabs' time axes).
 *
 *   load    per day and pool, the average CPUs, memory (MB) and GPUs allocated: each running job's
 *           AllocTRES weighted by the seconds of that day it ran, over 86,400. Exact, not sampled.
 *   users   per bucket, users who submitted or ran a job, and how many of them were new: their first
 *           job anywhere in the table falls in that bucket.
 *   totals  the same two counts over the whole range, plus where the records start, since "new"
 *           means nothing for the first weeks of the table.
 */
function overviewQueries(cluster, start, end, unit) {
  const c = cols(cluster);
  const alloc = tresSql("`AllocTRES`");
  const r0 = `DATETIME ${sqlString(`${start} 00:00:00`)}`;
  const r1End = `DATETIME ${sqlString(`${addDays(end, 1)} 00:00:00`)}`;
  const base = `${plainCte(cluster)},
     -- Data is complete through the end of the newest snapshot's day; never count past it.
     params AS (
       SELECT ${r0} AS r0,
              LEAST(${r1End}, (SELECT DATETIME_ADD(DATETIME(MAX(\`SnapshotDate\`)), INTERVAL 1 DAY)
                               FROM \`${cluster.table}\`)) AS r1
     ),
     jj AS (
       SELECT ${c.user} AS u, ${c.submit} AS sub, ${c.start} AS st,
              IFNULL(${c.end}, LEAST(DATETIME_ADD(DATETIME(\`SnapshotDate\`), INTERVAL 1 DAY), p.r1)) AS fin,
              IF(${c.partition} = ${sqlString(cluster.gpuPartition)}, 'gpu', 'cpu') AS pool,
              ${alloc.cpu} AS a_cpu, ${alloc.memMB} AS a_mem, ${alloc.gpu} AS a_gpu
       FROM jobs, params p
     ),
     ran AS (
       SELECT jj.*, GREATEST(st, p.r0) AS a, LEAST(fin, p.r1) AS b
       FROM jj, params p
       WHERE st IS NOT NULL AND st < p.r1 AND fin > p.r0 AND fin > st
     )`;
  const days = "UNNEST(GENERATE_DATE_ARRAY(DATE(a), DATE(DATETIME_SUB(b, INTERVAL 1 MICROSECOND)))) AS day";
  const active = `active AS (
       SELECT u, DATE(sub) AS day FROM jj, params p WHERE sub >= p.r0 AND sub < p.r1
       UNION DISTINCT
       SELECT u, day FROM ran, ${days}
     ),
     first_seen AS (SELECT u, DATE(MIN(sub)) AS first_day FROM jj GROUP BY u)`;
  const bucket = (col) => (unit === "day" ? col : `DATE_TRUNC(${col}, ${unit.toUpperCase()})`);
  return {
    load: `WITH ${base}
       SELECT day, pool,
              SUM(a_cpu * secs) / 86400 AS cpu,
              SUM(a_mem * secs) / 86400 AS mem_mb,
              SUM(a_gpu * secs) / 86400 AS gpu
       FROM (
         SELECT pool, a_cpu, a_mem, a_gpu, day,
                DATETIME_DIFF(LEAST(b, DATETIME_ADD(DATETIME(day), INTERVAL 1 DAY)),
                              GREATEST(a, DATETIME(day)), SECOND) AS secs
         FROM ran, ${days}
       )
       GROUP BY day, pool ORDER BY day, pool`,
    users: `WITH ${base}, ${active}
       SELECT ${bucket("day")} AS period,
              COUNT(DISTINCT u) AS users,
              COUNT(DISTINCT IF(${bucket("first_day")} = ${bucket("day")}, u, NULL)) AS new_users
       FROM active JOIN first_seen USING (u)
       GROUP BY period ORDER BY period`,
    totals: `WITH ${base}, ${active}
       SELECT COUNT(DISTINCT u) AS users,
              COUNT(DISTINCT IF(first_day >= DATE(p.r0), u, NULL)) AS new_users,
              (SELECT MIN(first_day) FROM first_seen) AS records_start,
              DATE_SUB(DATE(ANY_VALUE(p.r1)), INTERVAL 1 DAY) AS through
       FROM active JOIN first_seen USING (u), params p`,
  };
}

/**
 * The Overview tab: `{ unit, load, users, totals, config }`, or null on a cluster without the
 * feature. `config` is the cluster-config JSON (`getClusterConfig`), which carries the cluster's
 * size over time, its outages and its QOS settings; the tab works out capacity from it, so the same
 * numbers back the size chart, the busy charts and the change list.
 */
export async function getOverview(cluster, start, end) {
  if (!cluster.features?.overview) return null;
  const [unit] = granularity(cluster, start, end);
  const key = ck(cluster, "overview", start, end);
  const sql = overviewQueries(cluster, start, end, unit);
  const [load, users, totals, config] = await Promise.all([
    runQuery(cluster, sql.load, `${key}_load`),
    runQuery(cluster, sql.users, `${key}_users`),
    runQuery(cluster, sql.totals, `${key}_totals`),
    getClusterConfig(cluster),
  ]);
  return { unit, load, users, totals: totals[0] ?? null, config };
}

/** The SQL behind `getOverview`, for checking it outside the browser. */
export function overviewSqlForTesting(cluster, start, end) {
  const [unit] = granularity(cluster, start, end);
  return overviewQueries(cluster, start, end, unit);
}
