import type { Agent, Config, TaskInput } from "./config.js";
import type { QuotaPacing } from "./pacing.js";
import type { Usage } from "./store.js";

/**
 * Measured exhaustion only blocks a worker while the observation is fresh.
 *
 * A stale "0% remaining" reading is not proof that the allowance is still
 * exhausted: allowance windows reset on their own, so an old measurement would
 * otherwise disable a worker forever. Stale exhaustion is therefore treated as
 * unknown eligibility instead. Codex keeps its strict behaviour: automatic Codex
 * launches need fresh measured headroom above the reserve, and an explicit Codex
 * request never bypasses a recorded exhaustion. An active quota cooldown always
 * excludes the agent regardless of measurement age.
 */
export function measuredExhausted(
  agent: Agent,
  usage: Usage | undefined,
  now: number,
  maxAgeMs: number,
): boolean {
  if (usage?.quality !== "measured" || usage.remainingPercent !== 0)
    return false;
  if (agent === "codex") return true;
  return now - usage.observedAt <= maxAgeMs;
}

export function route(
  input: TaskInput,
  config: Config,
  usage: Partial<Record<Agent, Usage>>,
  available: Partial<Record<Agent, boolean>>,
  excluded: Agent[] = [],
  now = Date.now(),
  pacing?: QuotaPacing,
): { agent: Agent; reason: string } {
  const taskType = input.taskType ?? "implementation";
  const maxAgeMs = config.usageMaxAgeSeconds * 1000;
  const pace = (agent: Agent) =>
    config.pacing.enabled ? pacing?.[agent] : undefined;
  const claudeLow = !input.prefer && input.bedrockEmergency?.claudeLow === true;
  const eligible = (agent: Agent) =>
    config.agents[agent].enabled &&
    available[agent] &&
    !excluded.includes(agent) &&
    !(agent === "claude" && claudeLow) &&
    pace(agent)?.status !== "exhausted" &&
    !measuredExhausted(agent, usage[agent], now, maxAgeMs) &&
    !(usage[agent]?.blockedUntil && usage[agent]!.blockedUntil! > now);
  const codexSafe = () => {
    const u = usage.codex;
    return (
      u?.quality === "measured" &&
      now - u.observedAt <= maxAgeMs &&
      u.remainingPercent !== undefined &&
      u.remainingPercent > config.reservePercent
    );
  };
  if (input.prefer) {
    if (!eligible(input.prefer))
      throw new Error(
        `Requested ${input.prefer} unavailable; check subscription login or quota cooldown`,
      );
    return {
      agent: input.prefer,
      reason: "Explicit agent override (reserve override permitted)",
    };
  }
  if (input.capabilityReason && eligible("codex") && codexSafe())
    return {
      agent: "codex",
      reason: `Capability advantage: ${input.capabilityReason}`,
    };
  const candidates = config.routing[taskType].filter(
    (agent) => eligible(agent) && (agent !== "codex" || codexSafe()),
  );
  const agent =
    candidates.find((candidate) => {
      const assessment = pace(candidate);
      return (
        assessment?.status !== "conserve" &&
        !(
          assessment?.status === "unknown" &&
          assessment.windows.some((w) => w.source === "manual")
        )
      );
    }) ?? candidates[0];
  if (agent)
    return {
      agent,
      reason: `${taskType} preference: ${agent}; Codex conversation reserve protected${agent !== candidates[0] ? "; deferred an over-pace pool" : ""}`,
    };
  throw new Error(
    "No eligible subscription worker: Codex reserve/unknown allowance or worker authentication prevents dispatch",
  );
}
