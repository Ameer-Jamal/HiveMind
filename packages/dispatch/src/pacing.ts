import { z } from "zod";
import { Agent, agents, type Config, type TaskInput } from "./config.js";
import type { Store, Usage } from "./store.js";

const manualWindow = z
  .object({
    name: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/),
    unit: z.enum(["usd", "credits", "requests"]),
    allowance: z.number().positive(),
    remaining: z.number().nonnegative(),
    startedAt: z.number().int().nonnegative(),
    resetsAt: z.number().int().positive(),
    observedAt: z.number().int().nonnegative(),
  })
  .strict()
  .refine(
    (window) =>
      window.remaining <= window.allowance &&
      window.startedAt <= window.observedAt &&
      window.observedAt < window.resetsAt,
    "Require remaining <= allowance and startedAt <= observedAt < resetsAt",
  );

export const budgetSchema = z
  .object({ agent: Agent, windows: z.array(manualWindow).max(12) })
  .strict()
  .refine(
    ({ windows }) =>
      new Set(windows.map((window) => window.name)).size === windows.length,
    "Budget window names must be unique",
  );

type Budget = z.infer<typeof budgetSchema>;
type PacingStatus =
  "unknown" | "conserve" | "on_pace" | "surplus" | "exhausted";
interface PacingWindow {
  name: string;
  source: "provider" | "manual";
  remainingPercent: number;
  resetsAt: number | null;
  targetPercent: number | null;
  status: PacingStatus;
}

export function saveBudget(
  store: Store,
  config: Config,
  budget: Budget,
  now = Date.now(),
) {
  if (budget.windows.some((window) => window.observedAt > now))
    throw new Error("Budget observation cannot be in the future");
  store.setMeta(
    `budget:${budget.agent}`,
    JSON.stringify({ ...budget, pool: config.agents[budget.agent].pool }),
  );
}

function manualBudget(store: Store, config: Config, agent: Agent) {
  const raw = store.meta(`budget:${agent}`);
  if (!raw) return [];
  try {
    const { pool, ...budget } = JSON.parse(raw);
    if (pool !== config.agents[agent].pool) return [];
    return budgetSchema.parse(budget).windows;
  } catch {
    return [];
  }
}

function paceWindow(
  name: string,
  source: PacingWindow["source"],
  remainingPercent: number,
  startedAt: number | undefined,
  resetsAt: number | undefined,
  observedAt: number,
  maxAgeSeconds: number,
  reserve: number,
  tolerance: number,
  now: number,
): PacingWindow {
  const report: PacingWindow = {
    name,
    source,
    remainingPercent,
    resetsAt: resetsAt ?? null,
    targetPercent: null,
    status: "unknown",
  };
  if (
    observedAt > now ||
    now - observedAt > maxAgeSeconds * 1000 ||
    resetsAt === undefined ||
    resetsAt <= now ||
    startedAt === undefined ||
    startedAt > observedAt ||
    startedAt >= resetsAt
  )
    return report;
  const target =
    reserve + ((100 - reserve) * (resetsAt - now)) / (resetsAt - startedAt);
  const delta = remainingPercent - target;
  return {
    ...report,
    targetPercent: Math.round(target * 10) / 10,
    status:
      remainingPercent === 0
        ? "exhausted"
        : remainingPercent <= reserve || delta < -tolerance
          ? "conserve"
          : delta > tolerance
            ? "surplus"
            : "on_pace",
  };
}

export function quotaPacing(store: Store, config: Config, now = Date.now()) {
  return Object.fromEntries(
    agents.map((agent) => {
      const reserve = agent === "codex" ? config.reservePercent : 0;
      const u: Usage | undefined = store.usage(agent);
      const provider: PacingWindow[] = [];
      if (u?.quality === "measured" && u.pool === config.agents[agent].pool) {
        for (const [index, window] of (u.windows ?? []).entries()) {
          provider.push(
            paceWindow(
              window.windowMinutes === 300
                ? "5-hour"
                : window.windowMinutes === 10080
                  ? "weekly"
                  : `window-${index + 1}`,
              "provider",
              window.remainingPercent,
              window.resetsAt != null && window.windowMinutes
                ? window.resetsAt - window.windowMinutes * 60_000
                : undefined,
              window.resetsAt,
              u.observedAt,
              config.usageMaxAgeSeconds,
              reserve,
              config.pacing.tolerancePercent,
              now,
            ),
          );
        }
      }
      const manual = manualBudget(store, config, agent).map((window) => ({
        ...paceWindow(
          window.name,
          "manual",
          (100 * window.remaining) / window.allowance,
          window.startedAt,
          window.resetsAt,
          window.observedAt,
          config.pacing.manualMaxAgeSeconds,
          reserve,
          config.pacing.tolerancePercent,
          now,
        ),
        unit: window.unit,
        allowance: window.allowance,
        remaining: window.remaining,
        observedAt: window.observedAt,
      }));
      const windows = [...provider, ...manual];
      const statuses = windows.map((window) => window.status);
      const status: PacingStatus = statuses.includes("exhausted")
        ? "exhausted"
        : statuses.includes("conserve")
          ? "conserve"
          : !statuses.length || statuses.includes("unknown")
            ? "unknown"
            : statuses.every((s) => s === "surplus")
              ? "surplus"
              : "on_pace";
      return [agent, { status, windows }];
    }),
  ) as Record<
    Agent,
    {
      status: PacingStatus;
      windows: (PacingWindow & {
        unit?: "usd" | "credits" | "requests";
        allowance?: number;
        remaining?: number;
        observedAt?: number;
      })[];
    }
  >;
}

export type QuotaPacing = ReturnType<typeof quotaPacing>;

export function pacedModel(
  agent: Agent,
  config: Config,
  task: TaskInput,
  pacing: QuotaPacing,
) {
  if (
    !config.pacing.enabled ||
    task.prefer ||
    task.model ||
    task.taskType === "maintenance"
  )
    return;
  if (pacing[agent].status === "surplus")
    return config.agents[agent].surplusModel;
}
