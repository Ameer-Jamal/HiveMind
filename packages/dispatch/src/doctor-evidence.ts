import type { Agent, Config } from "./config.js";
import type { Store } from "./store.js";

const planPattern =
  /^(?:free|hobby|go|plus|pro|premium|start|super|ultra|max|team|teams|business|enterprise|edu|education)(?:[ _+-][a-z0-9+]+|\+){0,4}$/i;

export function accountPlan(value: unknown) {
  return typeof value === "string" &&
    value.length <= 48 &&
    planPattern.test(value)
    ? value
    : undefined;
}

export function recordAccountPlan(
  store: Store,
  agent: Agent,
  value: unknown,
  now = Date.now(),
) {
  const plan = accountPlan(value);
  if (plan)
    store.setMeta(
      `doctorPlan:${agent}`,
      JSON.stringify({ plan, observedAt: now }),
    );
}

export function readAccountPlan(store: Store, agent: Agent) {
  try {
    const record: { plan?: unknown; observedAt?: unknown } = JSON.parse(
      store.meta(`doctorPlan:${agent}`) ?? "{}",
    );
    const plan = accountPlan(record.plan);
    if (
      plan &&
      typeof record.observedAt === "number" &&
      Number.isFinite(record.observedAt)
    )
      return { plan, observedAt: record.observedAt };
  } catch {
    // A missing or older cache does not establish a plan.
  }
}

export function quotaDiagnostic(
  store: Store,
  config: Config,
  agent: Agent,
  now = Date.now(),
) {
  const u = store.usage(agent);
  const current = u?.pool === config.agents[agent].pool ? u : undefined;
  if (!config.agents[agent].enabled) return { status: "disabled" };
  const checked = current && typeof current.remainingPercent === "number";
  if (checked && current.quality === "measured")
    return {
      status:
        now - current.observedAt > config.usageMaxAgeSeconds * 1000
          ? "stale"
          : "measured",
      observedAt: current.observedAt,
      ...(current.allowanceIssue
        ? { lastProbeIssue: current.allowanceIssue }
        : {}),
    };
  if (checked && current.quality === "estimated")
    return { status: "estimated", observedAt: current.observedAt };
  if (current?.allowanceIssue === "credential_rejected")
    return {
      status: "credential_rejected",
      action: "Reconnect OpenCode Go with a valid Go key and rerun doctor.",
    };
  if (current?.allowanceIssue === "access_denied")
    return {
      status: "access_denied",
      action:
        "Check whether the connected OpenCode workspace key has Go entitlement.",
    };
  if (agent === "claude" || agent === "cursor")
    return {
      status: "not_exposed",
      action:
        "The signed-in CLI reports account information but no live allowance for this route.",
    };
  return {
    status: "unavailable",
    action: "Check the native account and rerun doctor.",
  };
}
