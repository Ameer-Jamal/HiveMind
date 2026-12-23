import { createHash } from "node:crypto";
import type {
  AllowanceReport,
  AssignmentGroup,
  AttemptGroup,
  PeriodReport,
  UsageReport,
} from "./report.js";

/**
 * Self-contained, dependency-free HTML dashboard for a sanitized usage report. Every value is
 * escaped; the page loads nothing external, makes no requests and persists nothing. Periods are
 * rendered from `Object.entries(report.periods)`, so additive period keys (e.g. 30d, 90d) appear
 * without changes here. Without JavaScript all periods are shown stacked.
 */

const escapeMap: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => escapeMap[c]!);

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
const count = (v: unknown) => {
  const n = num(v);
  return n === null ? "-" : n.toLocaleString("en-US");
};
const iso = (v: unknown) => {
  const ms = num(v);
  if (ms === null) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime())
    ? null
    : d.toISOString().replace(/\.\d{3}Z$/, "Z");
};
const time = (v: unknown) => {
  const s = iso(v);
  return s
    ? `<time datetime="${esc(s)}">${esc(s.replace("T", " ").replace("Z", " UTC"))}</time>`
    : `<span class="muted">-</span>`;
};
function duration(seconds: number) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400)
    return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

const sourceLabels: Record<string, string> = {
  provider_reported: "Provider reported",
  manual_estimate: "Manual estimate",
  unknown: "Live quota not reported",
  none: "No data",
};

function freshness(a: AllowanceReport) {
  const age = num(a.ageSeconds);
  if (age === null) return `<span class="badge warn">No observation</span>`;
  const label =
    { fresh: "Fresh", stale: "Stale", unknown: "Unknown" }[a.freshness] ??
    "Unknown";
  return `<span class="badge ${a.freshness === "fresh" ? "ok" : "warn"}">${label}</span> <span class="muted">observed ${esc(duration(age))} ago</span>`;
}

function meter(label: string, percent: unknown) {
  const p = num(percent);
  if (p === null)
    return `<div class="meter-row"><span>${esc(label)}</span><span class="muted">unknown</span></div>`;
  const clamped = Math.min(100, Math.max(0, p));
  const level = clamped < 15 ? "low" : clamped < 40 ? "mid" : "high";
  return `<div class="meter-row"><span>${esc(label)}</span><span class="bar ${level}" aria-hidden="true"><span class="w${Math.round(clamped)}"></span></span><span class="pct">${esc(Math.round(p * 10) / 10)}% left</span></div>`;
}

const paceLabels = {
  unknown: "Unknown",
  conserve: "Conserve",
  on_pace: "On pace",
  surplus: "Surplus",
  exhausted: "Exhausted",
};

const allowanceIssueLabels = {
  credential_rejected: "OpenCode Go rejected the saved credential",
  access_denied: "OpenCode Go denied access to allowance data",
  unavailable: "OpenCode Go allowance endpoint unavailable",
} as const;

function allowanceCard(
  a: AllowanceReport,
  index: number,
  pacing: UsageReport["pacing"][AllowanceReport["agent"]] | undefined,
) {
  const id = `allow-${index}`;
  const windows = Array.isArray(a.windows) ? a.windows : [];
  const local =
    a.localAttempts && typeof a.localAttempts === "object"
      ? Object.entries(a.localAttempts)
      : [];
  const rows: string[] = [
    `<dt>Source</dt><dd>${esc(sourceLabels[a.source] ?? a.source)}</dd>`,
    ...(a.account
      ? [
          `<dt>Reported plan</dt><dd>${esc(a.account.plan.replaceAll("_", " "))} <span class="muted small">observed ${time(a.account.observedAt)}</span></dd>`,
        ]
      : []),
    ...(a.allowanceIssue
      ? [
          `<dt>Latest refresh</dt><dd>${allowanceIssueLabels[a.allowanceIssue]}</dd>`,
        ]
      : []),
    `<dt>Freshness</dt><dd>${freshness(a)}</dd>`,
    `<dt>Observed</dt><dd>${time(a.observedAt)}</dd>`,
    `<dt>Resets</dt><dd>${time(a.resetsAt)}</dd>`,
  ];
  if (
    a.remainingPercent === null &&
    !a.allowanceIssue &&
    (a.agent === "claude" || a.agent === "cursor")
  )
    rows.push(
      "<dt>Allowance</dt><dd>Balance unavailable from this CLI. Use budget-set for a verified balance.</dd>",
    );
  if (num(a.cooldownUntil) !== null)
    rows.push(
      `<dt>Cooldown until</dt><dd><span class="badge warn">Cooling down</span> ${time(a.cooldownUntil)}</dd>`,
    );
  return `<article class="card" aria-labelledby="${id}">
<h3 id="${id}">${esc(a.agent)} <span class="muted small">${esc(a.provider)}</span></h3>
${meter("Overall", a.remainingPercent)}
${windows
  .map(
    (w) =>
      meter(w.group ? `${w.label} · ${w.group}` : w.label, w.remainingPercent) +
      (iso(w.resetsAt)
        ? `<p class="muted small indent">resets ${time(w.resetsAt)}</p>`
        : ""),
  )
  .join("\n")}
<dl>${rows.join("")}</dl>
${
  pacing?.windows.length
    ? `<h4>Budget pacing <span class="badge">${esc(paceLabels[pacing.status])}</span></h4><ul>${pacing.windows
        .map((w) => {
          const balance =
            w.unit === "usd"
              ? `$${count(w.remaining)} of $${count(w.allowance)}`
              : w.unit
                ? `${count(w.remaining)} of ${count(w.allowance)} ${w.unit}`
                : `${count(Math.round(w.remainingPercent * 10) / 10)}% left`;
          return `<li><strong>${esc(w.name)}</strong> · ${esc(w.source)} · ${esc(balance)}
  · ${w.targetPercent == null ? "target unknown" : `${esc(count(w.targetPercent))}% target`}
  · ${esc(paceLabels[w.status])}<br><span class="muted small">Resets ${time(w.resetsAt)}</span></li>`;
        })
        .join("")}</ul>`
    : ""
}
${
  local.length
    ? `<p class="small"><span class="muted">Local dispatcher attempts (not quota):</span> ${local
        .map(
          ([k, v]) => `<span class="chip">${esc(k)}: ${esc(count(v))}</span>`,
        )
        .join(" ")}</p>`
    : ""
}
</article>`;
}

interface Column<T> {
  label: string;
  numeric?: boolean;
  cell: (row: T) => string;
}

function table<T>(
  id: string,
  caption: string,
  columns: Column<T>[],
  rows: T[],
  empty: string,
) {
  if (!rows.length)
    return `<section aria-labelledby="${id}"><h3 id="${id}">${esc(caption)}</h3><p class="empty">${esc(empty)}</p></section>`;
  return `<section aria-labelledby="${id}"><h3 id="${id}">${esc(caption)}</h3>
<div class="scroll" role="region" aria-labelledby="${id}" tabindex="0"><table>
<thead><tr>${columns
    .map(
      (c) =>
        `<th scope="col"${c.numeric ? ' class="num"' : ""}>${esc(c.label)}</th>`,
    )
    .join("")}</tr></thead>
<tbody>${rows
    .map(
      (r) =>
        `<tr>${columns
          .map((c, i) =>
            i === 0
              ? `<th scope="row">${c.cell(r)}</th>`
              : `<td${c.numeric ? ' class="num"' : ""}>${c.cell(r)}</td>`,
          )
          .join("")}</tr>`,
    )
    .join("\n")}</tbody></table></div></section>`;
}

const n =
  <T>(get: (r: T) => unknown): ((r: T) => string) =>
  (r) =>
    esc(count(get(r)));
const s =
  <T>(get: (r: T) => unknown): ((r: T) => string) =>
  (r) =>
    esc(get(r));

const assignmentColumns: Column<AssignmentGroup>[] = [
  { label: "Agent", cell: s((r) => r.agent) },
  {
    label: "Billing pool",
    cell: s((r) => (r.provider === "unknown" ? "Unrecorded" : r.provider)),
  },
  { label: "Tasks", numeric: true, cell: n((r) => r.tasks) },
  { label: "Completed", numeric: true, cell: n((r) => r.completed) },
  { label: "Blocked", numeric: true, cell: n((r) => r.blocked) },
  { label: "Failed", numeric: true, cell: n((r) => r.failed) },
  { label: "Active", numeric: true, cell: n((r) => r.active) },
  { label: "Other", numeric: true, cell: n((r) => r.other) },
  { label: "Preflight", numeric: true, cell: n((r) => r.preflightBlocks) },
  {
    label: "Work types",
    cell: s((r) =>
      Object.entries(r.workTypes ?? {})
        .filter(([, n]) => n)
        .map(([type, n]) => `${type} ${n}`)
        .join(", "),
    ),
  },
  {
    label: "Accepted",
    numeric: true,
    cell: n((r) => r.dispositions?.accepted),
  },
  { label: "Applied", numeric: true, cell: n((r) => r.dispositions?.applied) },
  {
    label: "Partial applied",
    numeric: true,
    cell: n((r) => r.dispositions?.partial_applied),
  },
  {
    label: "Finished elsewhere",
    numeric: true,
    cell: n((r) => r.dispositions?.finished_elsewhere),
  },
  {
    label: "Rejected",
    numeric: true,
    cell: n((r) => r.dispositions?.rejected),
  },
  {
    label: "Review unrecorded",
    numeric: true,
    cell: n((r) => r.dispositions?.unknown),
  },
];

const attemptColumns: Column<AttemptGroup>[] = [
  { label: "Agent", cell: s((r) => r.agent) },
  {
    label: "Billing pool",
    cell: s((r) => (r.provider === "unknown" ? "Unrecorded" : r.provider)),
  },
  {
    label: "Model",
    cell: (r) =>
      `<code>${esc(r.model === "unknown" ? "Model unrecorded" : r.model)}</code>`,
  },
  {
    label: "Model source",
    cell: s(
      (r) =>
        ({
          observed: "Provider output",
          resolved: "Configured",
          native_session: "Matched CLI session",
          cli_default: "CLI default",
          unknown: "—",
        })[r.modelSource],
    ),
  },
  { label: "Attempts", numeric: true, cell: n((r) => r.attempts) },
  { label: "Retries", numeric: true, cell: n((r) => r.retries) },
  { label: "Fallbacks", numeric: true, cell: n((r) => r.fallbacks) },
  { label: "Quota", numeric: true, cell: n((r) => r.quota) },
  { label: "Permission", numeric: true, cell: n((r) => r.permission) },
  { label: "Auth", numeric: true, cell: n((r) => r.auth) },
  { label: "Timeouts", numeric: true, cell: n((r) => r.timedOut) },
  { label: "Active days", numeric: true, cell: n((r) => r.activeDays) },
  { label: "Surplus model", numeric: true, cell: n((r) => r.surplusModelRuns) },
  { label: "Success", numeric: true, cell: n((r) => r.successes) },
  { label: "Blocked", numeric: true, cell: n((r) => r.blocks) },
  { label: "Unavailable", numeric: true, cell: n((r) => r.unavailable) },
  { label: "Failed", numeric: true, cell: n((r) => r.failures) },
  { label: "Unknown", numeric: true, cell: n((r) => r.unknownOutcome) },
  {
    label: "Mean duration",
    numeric: true,
    cell: (r) => {
      const ms = num(r.meanDurationMs);
      return ms === null ? "-" : esc(`${(ms / 1000).toFixed(1)}s`);
    },
  },
  {
    label: "Tokens",
    numeric: true,
    cell: (r) =>
      num(r.totalTokens) === null ? "unknown" : esc(count(r.totalTokens)),
  },
  {
    label: "Token samples",
    numeric: true,
    cell: n((r) => r.attemptsWithTokens),
  },
];

function sum<T>(rows: T[], get: (r: T) => unknown) {
  return rows.reduce((t, r) => t + (num(get(r)) ?? 0), 0);
}

function periodPanel(
  name: string,
  p: PeriodReport,
  i: number,
  active: boolean,
) {
  const assignments = Array.isArray(p?.assignments) ? p.assignments : [];
  const attempts = Array.isArray(p?.attempts) ? p.attempts : [];
  const h = p?.historical;
  const totalAttempts = sum(attempts, (r) => r.attempts);
  const successes = sum(attempts, (r) => r.successes);
  const stats: [string, string][] = [
    ["Tasks", count(p?.tasks)],
    ["Attempts", count(totalAttempts)],
    ["Active days", count(p?.activeDays)],
    [
      "Accepted or applied",
      count(
        sum(
          assignments,
          (r) =>
            (r.dispositions?.accepted ?? 0) + (r.dispositions?.applied ?? 0),
        ),
      ),
    ],
    [
      "Worker success rate",
      totalAttempts ? `${Math.round((successes / totalAttempts) * 100)}%` : "-",
    ],
    ["Retries", count(sum(attempts, (r) => r.retries))],
    ["Blocked", count(sum(attempts, (r) => r.blocks))],
  ];
  const historical =
    h && num(h.tasksWithoutAttemptMetadata)
      ? `<p class="note" role="note">${esc(
          `${count(h.tasksWithoutAttemptMetadata)} task(s) predate attempt metadata; ${count(h.attemptsFromArtifacts)} attempt(s) recovered from artifacts, ${count(h.attemptsUnattributed)} unattributed.`,
        )}</p>`
      : "";
  const named = sum(attempts, (r) =>
    ["observed", "resolved", "native_session"].includes(r.modelSource)
      ? r.attempts
      : 0,
  );
  const reviews = sum(assignments, (r) => r.dispositions?.unknown);
  const modelWithoutPool = sum(attempts, (r) =>
    r.provider === "unknown" &&
    ["observed", "resolved", "native_session"].includes(r.modelSource)
      ? r.attempts
      : 0,
  );
  const coverage = totalAttempts
    ? `<p class="note"><strong>Data coverage</strong> · Model identified for ${count(named)} of ${count(totalAttempts)} attributable attempts. ${modelWithoutPool ? `${count(modelWithoutPool)} attempts have a model and no recorded billing pool. ` : ""}${reviews ? `${count(reviews)} terminal tasks lack a coordinator review record. ` : ""}A worker completion alone does not establish acceptance.</p>`
    : "";
  return `<section class="panel" id="panel-${i}" role="tabpanel" aria-labelledby="tab-${i}" tabindex="0"${active ? "" : " data-inactive"}>
<h2 class="panel-title">Last ${esc(name)} <span class="muted small">since ${time(p?.since)}</span></h2>
<ul class="stats">${stats
    .map(
      ([k, v]) =>
        `<li><span class="stat-v">${esc(v)}</span><span class="stat-k">${esc(k)}</span></li>`,
    )
    .join("")}</ul>
${table(`asg-${i}`, "Task assignments (by final agent)", assignmentColumns, assignments, `No tasks were assigned in the last ${name}.`)}
${table(`att-${i}`, "Worker attempts (by model)", attemptColumns, attempts, `No worker attempts were recorded in the last ${name}.`)}
${coverage}
${historical}
</section>`;
}

const style = `
:root{color-scheme:light dark;--bg:#f7f7f8;--fg:#1b1d21;--muted:#5b6270;--card:#fff;--line:#d9dce1;--accent:#2457c5;--accent-fg:#fff;--ok:#1d7a3e;--warn:#9a5b00;--low:#c0322b;--mid:#b47300;--high:#2f8f4e;--track:#e6e8ec}
@media (prefers-color-scheme:dark){:root{--bg:#121417;--fg:#e8eaed;--muted:#a4abb6;--card:#1c1f24;--line:#343a42;--accent:#7aa5ff;--accent-fg:#0b1220;--ok:#5fd08a;--warn:#f0b35a;--low:#ff7b72;--mid:#f0b35a;--high:#5fd08a;--track:#2c3138}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:1200px;margin:0 auto;padding:1.25rem}
h1{font-size:1.5rem;margin:0 0 .25rem}h2{font-size:1.2rem;margin:1.5rem 0 .75rem}h3{font-size:1rem;margin:1rem 0 .5rem}
.muted{color:var(--muted)}.small{font-size:.85em;font-weight:normal}.indent{margin:0 0 .25rem 0}
.skip{position:absolute;left:-999px}.skip:focus{left:1rem;top:1rem;background:var(--card);padding:.5rem;z-index:1}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
[role=tablist]{display:flex;flex-wrap:wrap;gap:.25rem;border-bottom:1px solid var(--line);margin-top:1rem}
[role=tab]{font:inherit;color:var(--fg);background:transparent;border:1px solid transparent;border-bottom:none;border-radius:.4rem .4rem 0 0;padding:.45rem .9rem;cursor:pointer;min-height:44px}
[role=tab][aria-selected=true]{background:var(--card);border-color:var(--line);color:var(--accent);font-weight:600;margin-bottom:-1px}
.tabs-off [role=tablist]{display:none}
.js .panel[data-inactive]{display:none}
.panel{background:var(--card);border:1px solid var(--line);border-top:none;padding:1rem;border-radius:0 0 .5rem .5rem}
.tabs-off .panel{border-top:1px solid var(--line);border-radius:.5rem;margin-bottom:1rem}
.panel-title{margin-top:0}
.stats{list-style:none;padding:0;margin:0 0 1rem;display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:.5rem}
.stats li{border:1px solid var(--line);border-radius:.5rem;padding:.6rem .75rem;display:flex;flex-direction:column}
.stat-v{font-size:1.35rem;font-weight:600;font-variant-numeric:tabular-nums}.stat-k{color:var(--muted);font-size:.85rem}
.scroll{overflow-x:auto;border:1px solid var(--line);border-radius:.5rem}
table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
th,td{padding:.45rem .65rem;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
thead th{background:var(--bg);font-size:.85rem;color:var(--muted);position:sticky;top:0}
tbody tr:last-child>*{border-bottom:none}tbody th{font-weight:600}
.num{text-align:right}
code{font:.9em ui-monospace,SFMono-Regular,Menlo,monospace}
.empty{border:1px dashed var(--line);border-radius:.5rem;padding:1rem;color:var(--muted);text-align:center;margin:0}
.note{border-left:4px solid var(--warn);padding:.5rem .75rem;background:var(--bg);margin:1rem 0 0}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:.75rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:.5rem;padding:.25rem 1rem .75rem}
.meter-row{display:grid;grid-template-columns:minmax(5rem,auto) 1fr auto;align-items:center;gap:.5rem;margin:.3rem 0}
.bar{height:.55rem;background:var(--track);border-radius:1rem;overflow:hidden}
.bar>span{display:block;height:100%;border-radius:1rem}
.bar.low>span{background:var(--low)}.bar.mid>span{background:var(--mid)}.bar.high>span{background:var(--high)}
.pct{font-variant-numeric:tabular-nums;font-size:.9rem}
dl{display:grid;grid-template-columns:auto 1fr;gap:.2rem .75rem;margin:.75rem 0 0;font-size:.9rem}dt{color:var(--muted)}dd{margin:0}
.badge{display:inline-block;border:1px solid currentColor;border-radius:1rem;padding:0 .5rem;font-size:.8rem;font-weight:600}
.badge.ok{color:var(--ok)}.badge.warn{color:var(--warn)}
.chip{display:inline-block;background:var(--bg);border:1px solid var(--line);border-radius:.3rem;padding:0 .4rem;font-variant-numeric:tabular-nums}
footer{margin-top:1.5rem;color:var(--muted);font-size:.9rem}
@media (max-width:600px){main{padding:.75rem}[role=tab]{flex:1 1 auto}}
@media (prefers-reduced-motion:no-preference){[role=tab]{transition:background .15s}}
@media print{.js .panel[data-inactive]{display:block}[role=tablist]{display:none}}
${Array.from({ length: 101 }, (_, i) => `.w${i}{width:${i}%}`).join("")}
`;

// Tab behaviour per WAI-ARIA Authoring Practices: roving tabindex, arrows/Home/End, automatic
// activation. No storage, network or URL access.
const script = `(function(){var d=document;d.documentElement.classList.add("js");var tabs=[].slice.call(d.querySelectorAll('[role="tab"]'));if(!tabs.length)return;function sel(t,f){tabs.forEach(function(x){var on=x===t;x.setAttribute("aria-selected",on?"true":"false");x.tabIndex=on?0:-1;var p=d.getElementById(x.getAttribute("aria-controls"));if(p){if(on)p.removeAttribute("data-inactive");else p.setAttribute("data-inactive","")}});if(f)t.focus()}tabs.forEach(function(t,i){t.addEventListener("click",function(){sel(t,false)});t.addEventListener("keydown",function(e){var j=null;if(e.key==="ArrowRight")j=(i+1)%tabs.length;else if(e.key==="ArrowLeft")j=(i-1+tabs.length)%tabs.length;else if(e.key==="Home")j=0;else if(e.key==="End")j=tabs.length-1;if(j!==null){e.preventDefault();sel(tabs[j],true)}})});d.body.classList.remove("tabs-off")})();`;

const cspHash = (src: string) =>
  `'sha256-${createHash("sha256").update(src, "utf8").digest("base64")}'`;

export function renderReportHtml(report: UsageReport): string {
  const periods = Object.entries(
    report?.periods && typeof report.periods === "object" ? report.periods : {},
  ) as [string, PeriodReport][];
  const allowance = Array.isArray(report?.allowance) ? report.allowance : [];
  const generated = iso(report?.generatedAt);
  const initial = Math.max(
    0,
    periods.findIndex(([name]) => name === "7d"),
  );

  const tablist = periods.length
    ? `<div role="tablist" aria-label="Report period">${periods
        .map(
          ([name], i) =>
            `<button type="button" role="tab" id="tab-${i}" aria-controls="panel-${i}" aria-selected="${i === initial}" tabindex="${i === initial ? 0 : -1}">Last ${esc(name)}</button>`,
        )
        .join("")}</div>`
    : "";
  const panels = periods.length
    ? periods
        .map(([name, p], i) => periodPanel(name, p, i, i === initial))
        .join("\n")
    : `<p class="empty">This report contains no periods.</p>`;
  const cards = allowance.length
    ? `<div class="cards">${allowance.map((a, i) => allowanceCard(a, i, report.pacing?.[a.agent])).join("\n")}</div>`
    : `<p class="empty">No provider allowance data is available.</p>`;

  const csp = [
    "default-src 'none'",
    `style-src ${cspHash(style)}`,
    `script-src ${cspHash(script)}`,
    "img-src 'none'",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${esc(csp)}">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>Agent Dispatcher usage report</title>
<style>${style}</style>
</head>
<body class="tabs-off">
<a class="skip" href="#main">Skip to content</a>
<main id="main">
<header>
<h1>Agent Dispatcher usage report</h1>
<p class="muted">Generated ${generated ? time(report.generatedAt) : "at an unknown time"} · Oldest retained task ${time(report.oldestTaskAt)}</p>
</header>
<section aria-labelledby="periods-h">
<h2 id="periods-h">Activity by period</h2>
${tablist}
${panels}
</section>
<section aria-labelledby="allow-h">
<h2 id="allow-h">Current provider allowance</h2>
<p class="muted small">Pacing ${report.pacingEnabled ? "enabled" : "preview"} · Codex worker reserve ${esc(count(report.codexReservePercent))}%.</p>
${cards}
</section>
<footer><p>${esc(report?.note)}</p></footer>
</main>
<script>${script}</script>
</body>
</html>
`;
}
