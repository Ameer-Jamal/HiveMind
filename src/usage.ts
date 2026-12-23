import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { run, subscriptionEnv } from "./process.js";
import type { Config, Agent } from "./config.js";
import { Store, type Usage } from "./store.js";
import { agents } from "./config.js";
import { isolateCommand } from "./isolation.js";
import { recordAccountPlan } from "./doctor-evidence.js";
const bucket = z.object({
  primary: z
    .object({
      usedPercent: z.number().min(0).max(100),
      windowDurationMins: z.number().nullable().optional(),
      resetsAt: z.number().nullable().optional(),
    })
    .nullable()
    .optional(),
  secondary: z
    .object({
      usedPercent: z.number().min(0).max(100),
      windowDurationMins: z.number().nullable().optional(),
      resetsAt: z.number().nullable().optional(),
    })
    .nullable()
    .optional(),
});
export function parseLimits(value: unknown, pool: string): Usage {
  const parsed = z
    .object({
      rateLimits: bucket.optional(),
      rateLimitsByLimitId: z.record(z.string(), bucket).optional(),
    })
    .parse(value);
  const buckets =
    parsed.rateLimitsByLimitId && Object.keys(parsed.rateLimitsByLimitId).length
      ? Object.entries(parsed.rateLimitsByLimitId)
      : parsed.rateLimits
        ? [["default", parsed.rateLimits] as const]
        : [];
  const windows = buckets
    .flatMap(([id, b]) => [
      b.primary ? { ...b.primary, id, kind: "primary" } : undefined,
      b.secondary ? { ...b.secondary, id, kind: "secondary" } : undefined,
    ])
    .filter((v): v is NonNullable<typeof v> => !!v);
  if (!windows.length)
    throw new Error("Rate limit response contains no measured windows");
  const limiting = windows.reduce((a, b) =>
    a.usedPercent > b.usedPercent ? a : b,
  );
  return {
    agent: "codex",
    pool,
    quality: "measured",
    observedAt: Date.now(),
    remainingPercent: Math.max(0, 100 - limiting.usedPercent),
    resetsAt: limiting.resetsAt ? limiting.resetsAt * 1000 : undefined,
    note: "Minimum headroom across all reported allowance windows",
    windows: windows.map((w) => ({
      id: w.id,
      kind: w.kind,
      windowMinutes: w.windowDurationMins,
      remainingPercent: Math.max(0, 100 - w.usedPercent),
      resetsAt: w.resetsAt ? w.resetsAt * 1000 : undefined,
    })),
  };
}
const loginCommands: Record<Agent, string> = {
  codex: "codex login",
  claude: "claude auth login",
  cursor: "agent login",
  antigravity: "agy (interactive sign-in)",
  opencode: "opencode auth login (opencode-go)",
};
// Sanitized categories only: raw provider messages may carry account or token details.
export function classifyAuthError(text: string): string | undefined {
  if (
    /(?:refresh[ _-]?token|access token)[^\n]{0,80}(?:expired|revoked|invalid)|(?:expired|revoked|invalid)[ _-]?(?:refresh[ _-]?)?token|invalid_grant/i.test(
      text,
    )
  )
    return "refresh token expired or invalid";
  if (/\b401\b|unauthori[sz]ed/i.test(text))
    return "provider rejected credentials (401 unauthorized)";
  if (
    /not logged in|login required|sign in again|log ?in again|authentication (failed|required)|not authenticated/i.test(
      text,
    )
  )
    return "provider reports sign-in required";
  return undefined;
}
export function loginNeeded(agent: Agent, reason: string) {
  return `${agent} sign-in needed: ${reason}. Run \`${loginCommands[agent]}\` in your own terminal, then \`agent-dispatcher doctor\`; the dispatcher never performs login.`;
}
export interface AuthRejection {
  at: number;
  reason: string;
  source: "remote-check" | "worker";
  action: string;
}
// A definitive rejection persists until a fresh successful remote check; local saved credentials cannot clear it.
export function authRejection(
  store: Store,
  agent: Agent,
): AuthRejection | undefined {
  const raw = store.meta(`authRejected:${agent}`);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as AuthRejection;
  } catch {
    return {
      at: 0,
      reason: "unreadable rejection record",
      source: "worker",
      action: loginNeeded(agent, "unreadable rejection record"),
    };
  }
}
export function rejectAuth(
  store: Store,
  agent: Agent,
  reason: string,
  source: AuthRejection["source"],
) {
  const rejection: AuthRejection = {
    at: Date.now(),
    reason,
    source,
    action: loginNeeded(agent, reason),
  };
  store.setMeta(`authRejected:${agent}`, JSON.stringify(rejection));
  store.setMeta(`auth:${agent}`, "false");
  return rejection;
}
export function providerReadiness(store: Store, config: Config) {
  const now = Date.now();
  return Object.fromEntries(
    agents.map((a) => {
      const enabled = config.agents[a].enabled;
      const rejection = authRejection(store, a);
      const signedIn = store.meta(`auth:${a}`) === "true" && !rejection;
      const blockedUntil = store.usage(a)?.blockedUntil;
      const cooling = !!blockedUntil && blockedUntil > now;
      const auth = !enabled
        ? "disabled"
        : rejection
          ? "rejected"
          : !signedIn
            ? "unavailable"
            : a === "codex" && store.meta("authCheck:codex") === "verified"
              ? "remote-verified"
              : "local-only";
      return [
        a,
        {
          ready: enabled && signedIn && !cooling,
          auth,
          ...(cooling ? { cooldownUntil: blockedUntil } : {}),
          ...(rejection ? { action: rejection.action } : {}),
        },
      ];
    }),
  );
}
export function subscriptionAuthenticated(store: Store) {
  return Object.fromEntries(
    agents.map((a) => [
      a,
      store.meta(`auth:${a}`) === "true" && !authRejection(store, a),
    ]),
  ) as Record<Agent, boolean>;
}
export const readinessNote =
  "workerHealthy is dispatcher service liveness only; providers[agent].ready reflects sign-in and cooldown. Neither proves a model began work.";
export async function codexAccount(config: Config): Promise<{
  subscription: boolean;
  limits: unknown;
  limitsError?: string;
  plan?: unknown;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      config.agents.codex.command,
      ["app-server", "--listen", "stdio://"],
      {
        env: subscriptionEnv(),
        cwd: homedir(),
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      },
    );
    let methodPending = "starting";
    let buffer = "",
      bytes = 0,
      seq = 0,
      finished = false;
    const requests = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void }
    >();
    const finish = (
      e?: Error,
      result?: {
        subscription: boolean;
        limits: unknown;
        limitsError?: string;
        plan?: unknown;
      },
    ) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        if (child.pid) process.kill(-child.pid, "SIGTERM");
      } catch {
        /* exited */
      }
      if (e) reject(e);
      else resolve(result!);
    };
    const timer = setTimeout(
      () =>
        finish(
          new Error(`Codex account inspection timed out at ${methodPending}`),
        ),
      30000,
    );
    const rpc = (method: string, params: unknown = {}) =>
      new Promise<unknown>((resolve, reject) => {
        methodPending = method;
        const id = ++seq;
        requests.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      });
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 2_000_000) {
        finish(new Error("Account inspection output limit"));
        return;
      }
      buffer += chunk.toString();
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const msg = JSON.parse(line);
          const pending = requests.get(msg.id);
          if (pending) {
            requests.delete(msg.id);
            if (msg.error) pending.reject(new Error(String(msg.error.message)));
            else pending.resolve(msg.result);
          }
        } catch {
          /* ignore diagnostic lines */
        }
      }
    });
    child.stderr.resume();
    child.on("error", (e) => finish(e));
    child.on("close", () => {
      if (!finished) finish(new Error("Codex account process exited"));
    });
    void (async () => {
      try {
        await rpc("initialize", {
          clientInfo: { name: "agent_dispatcher", version: "0.1.0" },
          capabilities: {},
        });
        child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
        const account = (await rpc("account/read", {
          refreshToken: false,
        })) as { account?: { type?: string; planType?: string } | null };
        const subscription = account.account?.type === "chatgpt";
        let limitsError: string | undefined;
        const limits = subscription
          ? await rpc("account/rateLimits/read").catch((e: Error) => {
              limitsError = e.message;
              return undefined;
            })
          : undefined;
        finish(undefined, {
          subscription,
          limits,
          limitsError,
          plan: account.account?.planType,
        });
      } catch (e) {
        finish(e instanceof Error ? e : new Error(String(e)));
      }
    })();
  });
}
// A probe without allowance evidence still preserves cooldown and prior token usage.
function unknownUsage(
  previous: Usage | undefined,
  agent: Agent,
  pool: string,
  note: string,
  now = Date.now(),
): Usage {
  return {
    agent,
    pool,
    quality: "unknown",
    observedAt: now,
    ...(previous?.blockedUntil !== undefined
      ? {
          blockedUntil: previous.blockedUntil,
          cooldownReason: previous.cooldownReason,
        }
      : {}),
    ...(previous?.resetsAt !== undefined
      ? { resetsAt: previous.resetsAt }
      : {}),
    ...(previous?.lastTaskTokens !== undefined
      ? { lastTaskTokens: previous.lastTaskTokens }
      : {}),
    note,
  };
}

export async function refreshUsage(
  store: Store,
  config: Config,
  force = false,
) {
  const previous = store.usage("codex");
  // A forced post-task refresh still respects the one-minute ceiling.
  if (!force && previous && Date.now() - previous.observedAt < 60000) return;
  const last = Number(store.meta("usageAttempt") ?? 0);
  if (Date.now() - last < 60000) return;
  store.setMeta("usageAttempt", String(Date.now()));
  let authVerified = false;
  try {
    const result = await codexAccount(config);
    if (!result.subscription) {
      const rejection = rejectAuth(
        store,
        "codex",
        "not signed in with ChatGPT",
        "remote-check",
      );
      store.setMeta("authCheck:codex", "rejected");
      throw new Error(rejection.action);
    }
    if (result.limitsError !== undefined) {
      const reason = classifyAuthError(result.limitsError);
      if (reason) {
        store.setMeta("authCheck:codex", "rejected");
        throw new Error(
          rejectAuth(store, "codex", reason, "remote-check").action,
        );
      }
      throw new Error(`Codex allowance read failed: ${result.limitsError}`);
    }
    // Only a successful remote allowance read proves the saved credentials still work.
    const limits = parseLimits(result.limits, config.agents.codex.pool);
    recordAccountPlan(store, "codex", result.plan);
    authVerified = true;
    store.setMeta("auth:codex", "true");
    store.setMeta("authCheck:codex", "verified");
    store.setMeta("authRejected:codex", "");
    store.setUsage({
      ...store.usage("codex"),
      ...limits,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (!authVerified && !authRejection(store, "codex")) {
      const reason = classifyAuthError(message);
      if (reason) {
        store.setMeta("authCheck:codex", "rejected");
        rejectAuth(store, "codex", reason, "remote-check");
      } else {
        // Transient/unknown: no definitive answer, so local login status may still decide.
        store.setMeta("authCheck:codex", "unverified");
        store.setMeta("auth:codex", "false");
      }
    }
    const rejection = authRejection(store, "codex");
    // A failed refresh keeps the active cooldown and the last token evidence.
    store.setUsage(
      unknownUsage(
        store.usage("codex"),
        "codex",
        config.agents.codex.pool,
        rejection && !authVerified ? rejection.action : message,
      ),
    );
  }
}
export async function availability(
  config: Config,
  store: Store,
): Promise<Record<Agent, boolean>> {
  const result = await run(
    config.agents.claude.command,
    ["auth", "status", "--json"],
    { env: subscriptionEnv(), cwd: homedir() },
  );
  let claude = false;
  try {
    const auth = JSON.parse(result.stdout);
    claude =
      result.code === 0 &&
      auth.loggedIn === true &&
      auth.authMethod === "claude.ai";
    if (claude)
      recordAccountPlan(
        store,
        "claude",
        auth.planTier ?? auth.subscriptionType,
      );
  } catch {
    /* unavailable */
  }
  store.setMeta("auth:claude", String(claude));
  if (!store.usage("claude"))
    store.setUsage({
      agent: "claude",
      pool: config.agents.claude.pool,
      quality: "unknown",
      observedAt: Date.now(),
      note: "No supported remaining-allowance API; subscription authentication checked separately",
    });
  // Saved local credentials say nothing about a definitive remote rejection.
  if (authRejection(store, "codex")) store.setMeta("auth:codex", "false");
  else if (store.meta("auth:codex") !== "true") {
    const local = await run(config.agents.codex.command, ["login", "status"], {
      env: subscriptionEnv(),
      cwd: homedir(),
    });
    store.setMeta(
      "auth:codex",
      String(
        local.code === 0 &&
          /logged in using chatgpt/i.test(local.stdout + local.stderr),
      ),
    );
  }
  const available: Record<Agent, boolean> = {
    codex: store.meta("auth:codex") === "true",
    claude,
    cursor: false,
    antigravity: false,
    opencode: false,
  };
  await Promise.all(
    agents
      .filter((a) => !["codex", "claude"].includes(a))
      .map(async (agent) => {
        if (!config.agents[agent].enabled) {
          store.setMeta(`auth:${agent}`, "false");
          return;
        }
        const last = Number(store.meta(`authAttempt:${agent}`) ?? 0);
        if (Date.now() - last < 60000) {
          available[agent] = store.meta(`auth:${agent}`) === "true";
          return;
        }
        store.setMeta(`authAttempt:${agent}`, String(Date.now()));
        try {
          if (process.platform !== "darwin")
            throw new Error(
              "Additional worker configuration isolation requires macOS",
            );
          if (agent === "antigravity") {
            const native = isolateCommand(
              agent,
              config.agents[agent].command,
              [
                "-p",
                "/usage",
                "--output-format",
                "json",
                "--print-timeout",
                "15s",
                "--settings",
                '{"modelProvider":"","useG1Credits":false}',
              ],
              homedir(),
            );
            const result = await run(native.command, native.args, {
              cwd: homedir(),
              env: subscriptionEnv(),
              timeoutMs: 20000,
            });
            if (result.code || result.stopReason)
              throw new Error("Antigravity subscription quota probe failed");
            const u = parseAntigravityUsage(
              JSON.parse(result.stdout),
              config.agents[agent].pool,
              config.agents[agent].model,
            );
            store.setUsage({ ...store.usage(agent), ...u });
            available[agent] = true;
          } else if (agent === "cursor") {
            const result = await run(config.agents[agent].command, ["status"], {
              cwd: homedir(),
              env: { ...subscriptionEnv(), NO_OPEN_BROWSER: "1" },
            });
            const text = stripVTControlCharacters(
              result.stdout + result.stderr,
            );
            available[agent] =
              result.code === 0 &&
              !/not logged in|api.?key/i.test(text) &&
              /logged in|login successful/i.test(text);
            if (!available[agent])
              throw new Error("Cursor account login is unavailable");
            const models = await run(config.agents[agent].command, ["models"], {
              cwd: homedir(),
              env: { ...subscriptionEnv(), NO_OPEN_BROWSER: "1" },
            });
            const modelIds = Array.from(
              stripVTControlCharacters(models.stdout).matchAll(
                /^\s*([\w./:-]+)[ \t]+-[ \t]+\S/gm,
              ),
              ([, id]) => id,
            );
            if (
              models.code ||
              models.stopReason ||
              (!modelIds.length &&
                stripVTControlCharacters(models.stdout)
                  .split("\n")
                  .filter((line) => line.trim()).length < 2) ||
              /no models available|authentication required|not logged in/i.test(
                models.stdout + models.stderr,
              )
            )
              throw new Error(
                "Cursor CLI has no accessible models; run agent login and verify agent models",
              );
            const configuredModel = config.agents[agent].model;
            if (
              configuredModel &&
              modelIds.length &&
              !modelIds.includes(configuredModel)
            )
              throw new Error(
                "Configured Cursor model is unavailable; check agent models and update dispatcher configuration",
              );
            store.setUsage(
              unknownUsage(
                store.usage(agent),
                agent,
                config.agents[agent].pool,
                "Account login verified; remaining Cursor allowance and plan tier are not exposed by this CLI",
              ),
            );
          } else if (agent === "opencode") {
            const version = await run(
              config.agents[agent].command,
              ["--version"],
              { cwd: homedir(), env: subscriptionEnv() },
            );
            if (version.code || !supportsOpenCodePolicy(version.stdout))
              throw new Error(
                "OpenCode V2 2.2.3+ is required for worker policies",
              );
            if (!config.agents.opencode.model?.startsWith("opencode-go/"))
              throw new Error(
                "OpenCode must be pinned to the Go subscription provider",
              );
            const result = await run(
              config.agents[agent].command,
              ["auth", "list", "--format", "json"],
              { cwd: homedir(), env: subscriptionEnv() },
            );
            const auth = z
              .array(
                z.object({
                  id: z.string(),
                  connections: z.array(
                    z.object({
                      type: z.string(),
                      method: z.string().optional(),
                    }),
                  ),
                }),
              )
              .parse(JSON.parse(result.stdout));
            available[agent] =
              result.code === 0 &&
              auth.some(
                (p) =>
                  p.id === "opencode-go" &&
                  p.connections.some((c) => c.type === "credential"),
              );
            if (!available[agent])
              throw new Error("OpenCode Go credential not configured");
            if (config.opencodeGoUsage)
              await refreshOpenCodeGoUsage(store, config);
            else if (store.usage(agent)?.quality !== "measured")
              store.setUsage(
                unknownUsage(
                  store.usage(agent),
                  agent,
                  config.agents[agent].pool,
                  "OpenCode Go allowance refresh is available with usage-refresh opencode",
                ),
              );
          }
          store.setMeta(`auth:${agent}`, String(available[agent]));
        } catch (e) {
          available[agent] = false;
          store.setMeta(`auth:${agent}`, "false");
          // A failed probe keeps the active cooldown and the last token evidence.
          store.setUsage(
            unknownUsage(
              store.usage(agent),
              agent,
              config.agents[agent].pool,
              String(e),
            ),
          );
        }
      }),
  );
  return Object.fromEntries(
    agents.map((a) => [a, config.agents[a].enabled && available[a]]),
  ) as Record<Agent, boolean>;
}

export function parseOpenCodeGoUsage(
  value: unknown,
  pool: string,
  now = Date.now(),
): Usage {
  const meter = z.object({
    percent: z.number().min(0),
    resetsAt: z.string().nullable().optional(),
    status: z.string().optional(),
  });
  const { usage } = z
    .object({
      usage: z.object({ rolling: meter, weekly: meter, monthly: meter }),
    })
    .parse(value);
  const windows = (["rolling", "weekly", "monthly"] as const).map((id) => {
    const { percent, resetsAt, status } = usage[id];
    const reset = resetsAt ? Date.parse(resetsAt) : NaN;
    return {
      id,
      kind: id === "rolling" ? "5h" : id,
      windowMinutes: id === "rolling" ? 300 : id === "weekly" ? 10080 : null,
      remainingPercent:
        status === "rate-limited" ? 0 : Math.max(0, 100 - percent),
      ...(Number.isFinite(reset) ? { resetsAt: reset } : {}),
    };
  });
  const limiting = windows.reduce((left, right) =>
    left.remainingPercent <= right.remainingPercent ? left : right,
  );
  return {
    agent: "opencode",
    pool,
    quality: "measured",
    observedAt: now,
    note: "OpenCode Go allowance endpoint, no inference",
    remainingPercent: limiting.remainingPercent,
    resetsAt: limiting.resetsAt,
    windows,
  };
}

export async function refreshOpenCodeGoUsage(store: Store, config: Config) {
  const agent = "opencode";
  const pool = config.agents[agent].pool;
  const previous = store.usage(agent);
  let issue: Usage["allowanceIssue"] = "unavailable";
  try {
    const path = join(
      process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
      "opencode",
      "auth.json",
    );
    const auth = z
      .object({
        "opencode-go": z.object({
          type: z.enum(["api", "key"]),
          key: z.string().min(1).max(4096),
        }),
      })
      .parse(JSON.parse(readFileSync(path, "utf8")));
    const response = await fetch("https://opencode.ai/inference/go/v1/usage", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${auth["opencode-go"].key}`,
        Accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(4000),
    });
    if (response.status === 401) issue = "credential_rejected";
    if (response.status === 403) issue = "access_denied";
    if (!response.ok) throw new Error("OpenCode Go usage endpoint unavailable");
    const reading = parseOpenCodeGoUsage(await response.json(), pool);
    store.setUsage({ ...previous, ...reading, allowanceIssue: undefined });
  } catch {
    // Preserve the age of the last good measurement if the endpoint fails.
    const cached =
      previous?.pool === pool && previous.quality === "measured"
        ? previous
        : unknownUsage(
            previous,
            agent,
            pool,
            "OpenCode Go allowance unavailable; local sign-in is tracked separately",
          );
    store.setUsage({ ...cached, allowanceIssue: issue });
  }
  return store.usage(agent);
}

export function parseAntigravityUsage(
  value: unknown,
  pool: string,
  model = "Gemini",
): Usage {
  const fraction = z.object({
    id: z.string(),
    window: z.string(),
    remaining_fraction: z.number().min(0).max(1),
    reset_time: z.string(),
  });
  const response = z
    .object({
      status: z.literal("SUCCESS"),
      num_turns: z.literal(0),
      usage: z.object({ total_tokens: z.literal(0) }),
      command: z.object({
        name: z.literal("usage"),
        data: z.object({
          groups: z.array(
            z.object({ name: z.string(), buckets: z.array(fraction) }),
          ),
        }),
      }),
    })
    .parse(value);
  const windows = response.command.data.groups.flatMap((group) =>
    group.buckets.map((b) => ({
      id: b.id,
      kind: b.window,
      group: group.name,
      windowMinutes:
        b.window === "5h" ? 300 : b.window === "weekly" ? 10080 : undefined,
      remainingPercent: b.remaining_fraction * 100,
      resetsAt: Date.parse(b.reset_time),
    })),
  );
  const thirdParty = /claude|gpt|opus|sonnet/i.test(model);
  const applicable = windows.filter((w) =>
    thirdParty ? /claude|gpt/i.test(w.group) : /gemini/i.test(w.group),
  );
  if (
    !applicable.length ||
    applicable.some((w) => !Number.isFinite(w.resetsAt))
  )
    throw new Error(
      "No valid Antigravity quota windows for the configured model group",
    );
  const limiting = applicable.reduce((a, b) =>
    a.remainingPercent < b.remainingPercent ? a : b,
  );
  return {
    agent: "antigravity",
    pool,
    quality: "measured",
    observedAt: Date.now(),
    remainingPercent: limiting.remainingPercent,
    resetsAt: limiting.resetsAt,
    windows,
    note: `Measured ${thirdParty ? "Claude/GPT" : "Gemini"} group headroom; /usage used zero turns and zero tokens`,
  };
}

export function supportsOpenCodePolicy(version: string) {
  const match = version.match(/(?:v)?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major === 2 && (minor! > 2 || (minor === 2 && patch! >= 3));
}
