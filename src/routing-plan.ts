/**
 * Shadow routing planner.
 *
 * Pure, side-effect-free comparison of eligible provider/model candidates for a
 * single dispatch. It never launches workers, reads storage, calls the network
 * or changes the live `route()` decision; callers pass in everything it needs
 * (including `now`) and receive an explainable plan they may log or compare
 * against the live route.
 *
 * Quota is modelled per allowance *pool*, not per model: every candidate that
 * names the same pool shares that pool's usage, cooldown and recent load. A
 * candidate may draw from several pools (for example a child worker pool that
 * also consumes its parent account), and the most constrained pool governs.
 */
import type { Agent, Config, TaskInput } from "./config.js";
import type { Usage } from "./store.js";

/** Windows at or below this length count as the short (five-hour) window. */
export const SHORT_WINDOW_MINUTES = 300;
export const DEFAULT_LOAD_WINDOW_MS = 60 * 60 * 1000;
export const DEFAULT_LOW_HEADROOM_PERCENT = 15;

export interface RoutingCandidate {
  agent: Agent;
  model?: string;
  /**
   * Every allowance pool this candidate draws from. Defaults to the agent's
   * configured pool. Models on the same plan should share a pool unless the
   * provider demonstrably meters them separately.
   */
  pools?: string[];
  /** Explicit capability/quality tier; higher is better. Unset ranks lowest. */
  tier?: number;
  /** Explicit estimate of allowance percent one dispatch consumes. */
  estimatedDrawPercent?: number;
}

export interface RecentRun {
  agent: Agent;
  pools?: string[];
  startedAt: number;
  /** Unset means the run is still active. */
  finishedAt?: number;
}

export interface PlanInput {
  /** `taskType` defaults to implementation, matching route(). */
  task: Partial<
    Pick<TaskInput, "taskType" | "prefer" | "model" | "capabilityReason">
  >;
  config: Pick<
    Config,
    "agents" | "routing" | "reservePercent" | "usageMaxAgeSeconds"
  >;
  /** Usage records; grouped by `pool`, records for one pool are merged conservatively. */
  usage: Usage[];
  /** Authentication / binary availability per agent. Missing means unavailable. */
  available: Partial<Record<Agent, boolean>>;
  now: number;
  candidates?: RoutingCandidate[];
  excluded?: Agent[];
  recentRuns?: RecentRun[];
  loadWindowMs?: number;
  lowHeadroomPercent?: number;
  /** Additional pools protected by the Codex conversation reserve. */
  protectedPools?: string[];
  /** Live route() choice, when known, to report shadow agreement. */
  liveAgent?: Agent;
}

export type Freshness = "fresh" | "stale" | "unknown";
/** healthy > unknown > low; only used for ranking eligible candidates. */
export type AllowanceBand = "healthy" | "unknown" | "low";

export interface PoolAllowance {
  pool: string;
  freshness: Freshness;
  quality: Usage["quality"] | "missing";
  /** Fresh measured minimum over short (<= 5h) windows. */
  shortRemainingPercent?: number;
  /** Fresh measured minimum over longer windows. */
  longRemainingPercent?: number;
  /** Fresh measured minimum over every window, including unclassified ones. */
  remainingPercent?: number;
  blockedUntil?: number;
  /** A measured zero was recorded, regardless of age. */
  recordedExhaustion: boolean;
  notes: string[];
}

export interface CandidateEvaluation {
  key: string;
  agent: Agent;
  model?: string;
  pools: string[];
  tier?: number;
  eligible: boolean;
  rejections: string[];
  band?: AllowanceBand;
  /** Most constrained fresh measured headroom across this candidate's pools. */
  headroomPercent?: number;
  /** Headroom after the explicit estimated draw, when both are known. */
  headroomAfterDrawPercent?: number;
  estimatedDrawPercent?: number;
  recentLoad: number;
  preferenceIndex: number;
  protectedPool: boolean;
  allowance: PoolAllowance[];
  evidence: string[];
  rank?: number;
}

export interface RoutingPlan {
  mode: "shadow";
  outcome: "selected" | "preferred_unavailable" | "none_eligible";
  selected?: { agent: Agent; model?: string; pools: string[] };
  reason: string;
  /** Eligible candidates in rank order. */
  ranked: CandidateEvaluation[];
  rejected: CandidateEvaluation[];
  liveAgent?: Agent;
  agreesWithLive?: boolean;
}

const keyOf = (c: { agent: Agent; model?: string }) =>
  `${c.agent}:${c.model ?? "default"}`;

export function poolAllowance(
  pool: string,
  records: Usage[],
  now: number,
  maxAgeMs: number,
): PoolAllowance {
  const result: PoolAllowance = {
    pool,
    freshness: "unknown",
    quality: "missing",
    recordedExhaustion: false,
    notes: [],
  };
  if (!records.length) {
    result.notes.push("no usage record");
    return result;
  }
  const short: number[] = [];
  const long: number[] = [];
  const all: number[] = [];
  let anyFresh = false;
  for (const u of records) {
    if (u.blockedUntil && u.blockedUntil > now)
      result.blockedUntil = Math.max(result.blockedUntil ?? 0, u.blockedUntil);
    const windows = u.windows?.length
      ? u.windows
      : u.remainingPercent !== undefined
        ? [
            {
              id: "overall",
              kind: "overall",
              windowMinutes: null,
              remainingPercent: u.remainingPercent,
              resetsAt: u.resetsAt,
            },
          ]
        : [];
    if (
      u.quality === "measured" &&
      windows.some((w) => w.remainingPercent === 0)
    )
      result.recordedExhaustion = true;
    if (u.quality !== "measured") {
      result.notes.push(
        `${u.agent} usage is ${u.quality}; not treated as measured headroom`,
      );
      continue;
    }
    if (now - u.observedAt > maxAgeMs) {
      result.notes.push(`${u.agent} measurement is stale`);
      continue;
    }
    anyFresh = true;
    for (const w of windows) {
      if (w.resetsAt !== undefined && w.resetsAt <= now) {
        result.notes.push(`window ${w.id} has reset since observation`);
        continue;
      }
      all.push(w.remainingPercent);
      if (w.windowMinutes == null) continue;
      (w.windowMinutes <= SHORT_WINDOW_MINUTES ? short : long).push(
        w.remainingPercent,
      );
    }
  }
  const quality = records.map((r) => r.quality);
  result.quality = quality.includes("measured")
    ? "measured"
    : quality.includes("estimated")
      ? "estimated"
      : "unknown";
  if (anyFresh && all.length) {
    result.freshness = "fresh";
    result.remainingPercent = Math.min(...all);
    if (short.length) result.shortRemainingPercent = Math.min(...short);
    if (long.length) result.longRemainingPercent = Math.min(...long);
  } else if (records.some((r) => r.quality === "measured")) {
    result.freshness = "stale";
  }
  return result;
}

function defaultCandidates(config: PlanInput["config"]): RoutingCandidate[] {
  return (Object.keys(config.agents) as Agent[]).map((agent) => ({
    agent,
    model: config.agents[agent].model,
  }));
}

export function planRoute(input: PlanInput): RoutingPlan {
  const {
    task,
    config,
    now,
    available,
    excluded = [],
    recentRuns = [],
    loadWindowMs = DEFAULT_LOAD_WINDOW_MS,
    lowHeadroomPercent = DEFAULT_LOW_HEADROOM_PERCENT,
  } = input;
  const maxAgeMs = config.usageMaxAgeSeconds * 1000;
  const taskType = task.taskType ?? "implementation";
  const order = config.routing[taskType];
  const protectedPools = new Set([
    config.agents.codex.pool,
    ...(input.protectedPools ?? []),
  ]);
  const poolsOf = (agent: Agent, pools?: string[]) => {
    const configured = config.agents[agent].pool;
    if (!pools?.length) return [configured];
    return [
      ...new Set(
        protectedPools.has(configured) ? [...pools, configured] : pools,
      ),
    ];
  };

  let candidates = input.candidates ?? defaultCandidates(config);
  if (task.prefer) {
    candidates = candidates.filter(
      (c) =>
        c.agent === task.prefer &&
        (!task.model ||
          (c.model ?? config.agents[c.agent].model) === task.model),
    );
    if (!candidates.length)
      candidates = [{ agent: task.prefer, model: task.model }];
  }
  // Resolve the configured default model, then collapse duplicates to the
  // first occurrence so output stays deterministic.
  const seen = new Set<string>();
  candidates = candidates.map((c) => ({
    ...c,
    model: c.model ?? config.agents[c.agent].model,
  }));
  candidates = candidates.filter((c) => {
    const key = keyOf(c);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const byPool = new Map<string, Usage[]>();
  for (const u of input.usage)
    byPool.set(u.pool, [...(byPool.get(u.pool) ?? []), u]);
  const allowanceCache = new Map<string, PoolAllowance>();
  const allowanceFor = (pool: string) => {
    let a = allowanceCache.get(pool);
    if (!a) {
      a = poolAllowance(pool, byPool.get(pool) ?? [], now, maxAgeMs);
      allowanceCache.set(pool, a);
    }
    return a;
  };
  const runs = recentRuns
    .filter(
      (r) => r.finishedAt === undefined || now - r.startedAt <= loadWindowMs,
    )
    .map((r) => poolsOf(r.agent, r.pools));

  const evaluations = candidates.map((c): CandidateEvaluation => {
    const pools = poolsOf(c.agent, c.pools);
    const allowance = pools.map(allowanceFor);
    const isProtected = pools.some((p) => protectedPools.has(p));
    const rejections: string[] = [];
    const evidence: string[] = [];
    const agentConfig = config.agents[c.agent];
    if (!agentConfig.enabled) rejections.push("agent disabled in config");
    if (!available[c.agent])
      rejections.push("worker unavailable or not authenticated");
    if (excluded.includes(c.agent))
      rejections.push("excluded for this dispatch");
    for (const a of allowance) {
      if (a.blockedUntil)
        rejections.push(
          `active quota cooldown on ${a.pool} until ${new Date(a.blockedUntil).toISOString()}`,
        );
      if (a.freshness === "fresh" && a.remainingPercent === 0)
        rejections.push(`fresh allowance depleted on ${a.pool}`);
      else if (
        protectedPools.has(a.pool) &&
        a.recordedExhaustion &&
        !(a.freshness === "fresh")
      )
        rejections.push(
          `recorded exhaustion on protected pool ${a.pool} is not cleared by a fresh measurement`,
        );
      evidence.push(describeAllowance(a));
    }
    const freshAll = allowance.every((a) => a.freshness === "fresh");
    const known = allowance
      .map((a) => a.remainingPercent)
      .filter((v): v is number => v !== undefined);
    const headroom = known.length ? Math.min(...known) : undefined;
    const draw = c.estimatedDrawPercent;
    const after =
      headroom !== undefined && draw !== undefined
        ? headroom - draw
        : undefined;
    if (after !== undefined && after < 0)
      rejections.push(
        `estimated draw ${draw}% exceeds fresh headroom ${headroom}%`,
      );
    if (isProtected && !task.prefer) {
      const effective = after ?? headroom;
      if (!freshAll || effective === undefined)
        rejections.push(
          "protected Codex reserve: automatic use needs fresh measured headroom",
        );
      else if (effective <= config.reservePercent)
        rejections.push(
          `protected Codex reserve: headroom ${effective}% not above reserve ${config.reservePercent}%`,
        );
    }
    if (isProtected && task.prefer)
      evidence.push("explicit request may use the protected reserve");
    const load = runs.filter((rp) => rp.some((p) => pools.includes(p))).length;
    evidence.push(`recent load ${load} run(s) on ${pools.join(", ")}`);
    evidence.push(
      c.tier === undefined
        ? "capability tier unset"
        : `capability tier ${c.tier}`,
    );
    if (draw !== undefined) evidence.push(`estimated draw ${draw}%`);
    const index = order.indexOf(c.agent);
    const band: AllowanceBand | undefined = rejections.length
      ? undefined
      : !freshAll || headroom === undefined
        ? "unknown"
        : (after ?? headroom) >= lowHeadroomPercent
          ? "healthy"
          : "low";
    return {
      key: keyOf(c),
      agent: c.agent,
      model: c.model ?? agentConfig.model,
      pools,
      tier: c.tier,
      eligible: rejections.length === 0,
      rejections,
      band,
      headroomPercent: freshAll ? headroom : undefined,
      headroomAfterDrawPercent: freshAll ? after : undefined,
      estimatedDrawPercent: draw,
      recentLoad: load,
      preferenceIndex: index < 0 ? order.length : index,
      protectedPool: isProtected,
      allowance,
      evidence,
    };
  });

  const ranked = evaluations.filter((e) => e.eligible).sort(compareCandidates);
  ranked.forEach((e, i) => (e.rank = i + 1));
  const rejected = evaluations.filter((e) => !e.eligible);
  const best = ranked[0];
  const plan: RoutingPlan = best
    ? {
        mode: "shadow",
        outcome: "selected",
        selected: { agent: best.agent, model: best.model, pools: best.pools },
        reason: explain(best, ranked[1], task),
        ranked,
        rejected,
      }
    : {
        mode: "shadow",
        outcome: task.prefer ? "preferred_unavailable" : "none_eligible",
        reason: task.prefer
          ? `Requested ${task.prefer} unavailable: ${rejected.flatMap((r) => r.rejections).join("; ")}`
          : "No eligible candidate: cooldown, depleted allowance, protected reserve or authentication prevents dispatch",
        ranked,
        rejected,
      };
  if (input.liveAgent) {
    plan.liveAgent = input.liveAgent;
    plan.agreesWithLive = plan.selected?.agent === input.liveAgent;
  }
  return plan;
}

const bandOrder: Record<AllowanceBand, number> = {
  healthy: 0,
  unknown: 1,
  low: 2,
};

/** Deterministic total order over eligible candidates. */
export function compareCandidates(
  a: CandidateEvaluation,
  b: CandidateEvaluation,
): number {
  if (a.tier !== b.tier) {
    if (a.tier === undefined) return 1;
    if (b.tier === undefined) return -1;
    return b.tier - a.tier;
  }
  const band = bandOrder[a.band ?? "low"] - bandOrder[b.band ?? "low"];
  if (band) return band;
  const ah = a.headroomAfterDrawPercent ?? a.headroomPercent;
  const bh = b.headroomAfterDrawPercent ?? b.headroomPercent;
  if (ah !== undefined && bh !== undefined && ah !== bh) return bh - ah;
  if (a.recentLoad !== b.recentLoad) return a.recentLoad - b.recentLoad;
  const ad = a.estimatedDrawPercent ?? Infinity;
  const bd = b.estimatedDrawPercent ?? Infinity;
  if (ad !== bd) return ad - bd;
  if (a.preferenceIndex !== b.preferenceIndex)
    return a.preferenceIndex - b.preferenceIndex;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function describeAllowance(a: PoolAllowance): string {
  const parts = [`pool ${a.pool}: ${a.freshness} ${a.quality}`];
  if (a.shortRemainingPercent !== undefined)
    parts.push(`5h ${a.shortRemainingPercent}%`);
  if (a.longRemainingPercent !== undefined)
    parts.push(`long ${a.longRemainingPercent}%`);
  if (a.remainingPercent !== undefined)
    parts.push(`min ${a.remainingPercent}%`);
  if (a.notes.length) parts.push(`(${a.notes.join("; ")})`);
  return parts.join(", ");
}

function explain(
  best: CandidateEvaluation,
  next: CandidateEvaluation | undefined,
  task: PlanInput["task"],
): string {
  const head = task.prefer
    ? `Explicit ${task.prefer} request honoured`
    : `Shadow pick ${best.key}`;
  const facts = [
    best.tier === undefined ? "tier unset" : `tier ${best.tier}`,
    `allowance ${best.band}`,
    best.headroomPercent === undefined
      ? "headroom unknown"
      : `headroom ${best.headroomAfterDrawPercent ?? best.headroomPercent}%`,
    `load ${best.recentLoad}`,
  ];
  const tail = next ? `; next ${next.key}` : "";
  const cap = task.capabilityReason
    ? `; capability reason: ${task.capabilityReason}`
    : "";
  return `${head} (${facts.join(", ")})${tail}${cap}`;
}
