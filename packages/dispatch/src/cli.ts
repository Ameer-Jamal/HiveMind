#!/usr/bin/env node
import { guard, efficiency } from "./delegation.js";
import { parseArgs } from "node:util";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { run, subscriptionEnv } from "./process.js";
import {
  quotaDiagnostic,
  readAccountPlan,
  recordAccountPlan,
} from "./doctor-evidence.js";
import {
  stateDir,
  initialize,
  loadConfig,
  Agent,
  agents,
  taskSchema,
} from "./config.js";
import { sessionContext, recoverTasks } from "./coordinator.js";
import { Store, taskDispositions } from "./store.js";
import { serve, view } from "./mcp.js";
import { worker, runTask, submit, cancel, health } from "./dispatcher.js";
import {
  availability,
  refreshUsage,
  refreshOpenCodeGoUsage,
  providerReadiness,
  readinessNote,
} from "./usage.js";
import { applyPatch, taskContinuation } from "./worktree.js";
import { bedrockIdentity } from "./bedrock.js";
import { buildReport, renderReport } from "./report.js";
import { renderReportHtml } from "./report-html.js";
import { budgetSchema, saveBudget } from "./pacing.js";
import { previewRoute } from "./routing-preview.js";
import { MuseRequests, museRequestSchema, museStatus } from "./muse.js";
import {
  setup,
  setAgentEnabled,
  registerClients,
  unregisterClients,
  service,
  launchClaude,
} from "./setup.js";
const help = `HiveMind dispatch 0.1.0-alpha.2\nUsage: hivemind dispatch [--state ABS_PATH] COMMAND\n\nefficiency               Show delegation checkpoints and outcomes by client\nsetup [--all-git | --root ABS_PATH]  Initialize private config; detect Snooze; preserve defaults\nregister                 Register native MCP and persistent coordinator policies\nunregister               Remove matching MCP entries; retain state\nenable|disable AGENT     Control worker eligibility; preserve other settings\ndoctor                   Check subscription authentication and allowance (no inference)\nbedrock-status           Verify the configured emergency AWS identity (no inference)\nusage-refresh opencode   Read the OpenCode Go allowance (no inference)\nserve [--channel]        Serve stdio MCP; channels require the Claude launcher\nworker [--once]          Run the durable single-worker scheduler\nservice install|start|stop|uninstall\nclaude [--resume UUID]   Launch Claude Code with completion delivery enabled\ndispatch TASK.json       Queue a task (cwd must be an allowed Git root)\nstatus                   Show health, cached usage and recent task summaries\nreport [--json|--html|--open]  Read-only usage and allowance across 24h, 7d, 30d, 90d\nroute-preview TASK.json [--urgent-company-work] [--claude-low]  Explain cached routing and emergency criteria\nrecord-outcome TASK_ID KIND  Record accepted, applied, partial_applied, finished_elsewhere, or rejected\nbudget-set FILE.json       Record observed budget windows for quota pacing\nrecover ABS_CWD          Recover active/unacknowledged workspace work\nget TASK_ID              Read saved task including input and artifacts\ncancel TASK_ID           Stop a task and retain partial work\napply TASK_ID [--partial] Apply a reviewed completed or explicitly selected partial patch\nmuse-status              Show configured personal Muse transport (no send)\nmuse-send REQUEST.json   Send one idempotent request via a paired Muse Gadget\nmuse-get REQUEST_UUID    Read a saved Muse receipt without resending\nusage-set AGENT.json     Save a manual estimated allowance/cooldown\n--help | --version\n`;
async function main() {
  const raw = process.argv.slice(2);
  const stateIndex = raw.indexOf("--state");
  let state = stateDir();
  if (stateIndex >= 0) {
    if (!raw[stateIndex + 1]) throw new Error("--state requires a path");
    state = resolve(raw[stateIndex + 1]!);
    raw.splice(stateIndex, 2);
  }
  const command = raw.shift();
  if (!command || command === "--help" || command === "-h") {
    console.log(help);
    return;
  }
  if (command === "--version") {
    console.log("0.1.0-alpha.2");
    return;
  }
  if (["muse-status", "muse-send", "muse-get"].includes(command)) {
    if (process.env.AGENT_DISPATCHER_WORKER === "1")
      throw new Error("Worker Muse access is disabled");
    if (command === "muse-status") {
      console.log(JSON.stringify(museStatus(loadConfig(state)), null, 2));
      return;
    }
    const muse = new MuseRequests(state);
    try {
      const result =
        command === "muse-get"
          ? muse.get(raw[0] ?? "")
          : await muse.send(
              loadConfig(state),
              museRequestSchema.parse(
                JSON.parse(readFileSync(raw[0] ?? "", "utf8")),
              ),
            );
      console.log(JSON.stringify(result, null, 2));
    } finally {
      muse.close();
    }
    return;
  }
  if (command === "delegation-hook") {
    console.log(
      JSON.stringify(
        guard(state, raw[0] ?? "", JSON.parse(readFileSync(0, "utf8"))),
      ),
    );
    return;
  }
  if (command === "setup") {
    const { values } = parseArgs({
      args: raw,
      options: {
        "all-git": { type: "boolean" },
        root: { type: "string", multiple: true },
      },
      strict: true,
    });
    console.log(
      JSON.stringify(
        await setup(
          state,
          (values.root ?? []).map((p) => resolve(p)),
          values["all-git"],
        ),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "session-context") {
    console.log(
      JSON.stringify(
        sessionContext(state, JSON.parse(readFileSync(0, "utf8")), raw[0]),
      ),
    );
    return;
  }
  if (command === "unregister") {
    console.log(JSON.stringify(unregisterClients(state), null, 2));
    return;
  }
  if (command === "enable" || command === "disable") {
    const agent = Agent.parse(raw[0]);
    console.log(
      JSON.stringify(
        setAgentEnabled(state, agent, command === "enable"),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "register") {
    console.log(JSON.stringify(registerClients(state), null, 2));
    return;
  }
  if (command === "service") {
    const action = raw[0];
    if (!["install", "start", "stop", "uninstall"].includes(action ?? ""))
      throw new Error("Specify service install|start|stop|uninstall");
    console.log(
      JSON.stringify(
        await service(
          state,
          action as "install" | "start" | "stop" | "uninstall",
        ),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "claude") {
    process.exitCode = await launchClaude(state, loadConfig(state), raw);
    return;
  }
  if (command === "serve") {
    await serve(state, raw.includes("--channel"));
    return;
  }
  if (command === "worker") {
    await worker(state, raw.includes("--once"));
    return;
  }
  if (command === "bedrock-status") {
    const config = loadConfig(state).bedrock;
    console.log(
      JSON.stringify(
        config
          ? {
              enabled: config.enabled,
              profile: config.profile,
              region: config.region,
              model: config.model,
              identityVerified: await bedrockIdentity(config),
              maxRunsPerDay: config.unlimitedEmergency
                ? null
                : config.maxRunsPerDay,
              maxRunsPerMonth: config.unlimitedEmergency
                ? null
                : config.maxRunsPerMonth,
              maxBudgetUsdEstimate: config.unlimitedEmergency
                ? null
                : config.maxBudgetUsd,
            }
          : { enabled: false, identityVerified: false },
        null,
        2,
      ),
    );
    return;
  }
  if (command === "report") {
    const { values } = parseArgs({
      args: raw,
      options: {
        json: { type: "boolean" },
        html: { type: "boolean" },
        open: { type: "boolean" },
      },
      strict: true,
    });
    if ([values.json, values.html, values.open].filter(Boolean).length > 1)
      throw new Error("Choose one of --json, --html, or --open");
    if (values.open && !["darwin", "linux"].includes(process.platform))
      throw new Error(
        "--open supports macOS and Linux; use --html on this platform",
      );
    // Read-only: no config initialization, usage refresh or provider calls.
    const store = new Store(state, { readOnly: true });
    try {
      const config = loadConfig(state);
      const now = Date.now();
      const report = buildReport(store, now, config);
      if (values.open) {
        const path = join(
          mkdtempSync(join(tmpdir(), "dispatcher-report-")),
          "index.html",
        );
        writeFileSync(path, renderReportHtml(report), {
          mode: 0o600,
          flag: "wx",
        });
        console.log(path);
        execFileSync(process.platform === "darwin" ? "open" : "xdg-open", [
          path,
        ]);
      } else if (values.html) {
        console.log(renderReportHtml(report));
      } else {
        console.log(
          values.json ? JSON.stringify(report, null, 2) : renderReport(report),
        );
      }
    } finally {
      store.close();
    }
    return;
  }
  if (command === "route-preview") {
    const { values, positionals } = parseArgs({
      args: raw,
      options: {
        "urgent-company-work": { type: "boolean" },
        "claude-low": { type: "boolean" },
      },
      allowPositionals: true,
    });
    if (positionals.length !== 1)
      throw new Error("Specify route-preview TASK.json");
    const task = taskSchema.parse(
      JSON.parse(readFileSync(positionals[0]!, "utf8")),
    );
    const store = new Store(state, { readOnly: true });
    try {
      console.log(
        JSON.stringify(
          previewRoute(store, loadConfig(state), task, {
            urgentCompanyWork: values["urgent-company-work"] ?? false,
            claudeLow: values["claude-low"] ?? false,
          }),
          null,
          2,
        ),
      );
    } finally {
      store.close();
    }
    return;
  }
  initialize(state);
  const store = new Store(state);
  const config = loadConfig(state);
  try {
    let result: unknown;
    switch (command) {
      case "doctor": {
        await refreshUsage(store, config);
        const subscriptions = await availability(
          { ...config, opencodeGoUsage: false },
          store,
        );
        await Promise.all([
          config.agents.opencode.enabled && config.opencodeGoUsage
            ? refreshOpenCodeGoUsage(store, config)
            : undefined,
          subscriptions.cursor
            ? (async () => {
                const r = await run(
                  config.agents.cursor.command,
                  ["about", "--format", "json"],
                  {
                    cwd: homedir(),
                    env: { ...subscriptionEnv(), NO_OPEN_BROWSER: "1" },
                    timeoutMs: 8000,
                  },
                );
                if (!r.code && !r.stopReason) {
                  try {
                    recordAccountPlan(
                      store,
                      "cursor",
                      JSON.parse(r.stdout).subscriptionTier,
                    );
                  } catch {
                    // Older Cursor versions may lack structured account metadata.
                  }
                }
              })()
            : undefined,
        ]);
        result = {
          providerDiagnostics: Object.fromEntries(
            agents.map((agent) => [
              agent,
              {
                account: readAccountPlan(store, agent),
                quota: quotaDiagnostic(store, config, agent),
              },
            ]),
          ),
          ...health(store),
          enabled: Object.fromEntries(
            agents.map((a) => [a, config.agents[a].enabled]),
          ),
          subscriptions,
          providers: providerReadiness(store, config),
          readinessNote,
          ...Object.fromEntries(agents.map((a) => [a, store.usage(a)])),
          allowedRoots: config.allowedRoots,
          snooze: !!config.snooze,
          delivery: {
            codex: "Snooze required; doctor does not send messages",
            claude:
              "Use claude launcher; custom channel preview must be enabled",
          },
        };
        break;
      }
      case "dispatch":
        result = view(
          submit(store, config, JSON.parse(readFileSync(raw[0] ?? "", "utf8"))),
        );
        break;
      case "recover":
        result = recoverTasks(store, { cwd: raw[0] });
        break;
      case "get": {
        const task = store.get(raw[0] ?? "");
        result = { ...task, continuation: taskContinuation(task) };
        break;
      }
      case "cancel":
        result = cancel(store, raw[0] ?? "");
        break;
      case "apply": {
        const { values, positionals } = parseArgs({
          args: raw,
          options: { partial: { type: "boolean" } },
          allowPositionals: true,
        });
        if (positionals.length !== 1)
          throw new Error("Specify apply TASK_ID [--partial]");
        const task = store.get(positionals[0]!);
        result = await applyPatch(task, values.partial);
        if (result !== "No changes")
          store.recordDisposition(
            task.id,
            values.partial ? "partial_applied" : "applied",
          );
        break;
      }
      case "record-outcome": {
        const [id, kind] = z
          .tuple([z.string().uuid(), z.enum(taskDispositions)])
          .parse(raw);
        result = store.recordDisposition(id, kind).disposition;
        break;
      }
      case "usage-refresh":
        if (raw.length !== 1 || raw[0] !== "opencode")
          throw new Error("Specify usage-refresh opencode");
        result = await refreshOpenCodeGoUsage(store, config);
        break;
      case "efficiency":
        result = efficiency(state, store);
        break;
      case "status":
        result = {
          ...health(store),
          enabled: Object.fromEntries(
            agents.map((a) => [a, config.agents[a].enabled]),
          ),
          ...Object.fromEntries(agents.map((a) => [a, store.usage(a)])),
          providers: providerReadiness(store, config),
          readinessNote,
          tasks: store.list(20).map(view),
        };
        break;
      case "run-task":
        await runTask(store, config, raw[0] ?? "");
        return;
      case "budget-set": {
        if (raw.length !== 1) throw new Error("Specify budget-set FILE.json");
        const budget = budgetSchema.parse(
          JSON.parse(readFileSync(raw[0]!, "utf8")),
        );
        saveBudget(store, config, budget);
        result = { agent: budget.agent, windows: budget.windows.length };
        break;
      }
      case "usage-set": {
        const data = z
          .object({
            agent: Agent,
            remainingPercent: z.number().min(0).max(100).optional(),
            resetsAt: z.number().optional(),
            blockedUntil: z.number().optional(),
            note: z.string().max(1000).optional(),
          })
          .parse(JSON.parse(readFileSync(raw[0] ?? "", "utf8")));
        store.setUsage({
          ...data,
          pool: config.agents[data.agent].pool,
          quality: "estimated",
          ...(data.blockedUntil ? { cooldownReason: "manual" } : {}),
          observedAt: Date.now(),
        });
        result = store.usage(data.agent);
        break;
      }
      default:
        throw new Error(`Unknown command: ${command}`);
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    store.close();
  }
}
main().catch((e) => {
  console.error(
    `agent-dispatcher: ${e instanceof Error ? e.message : String(e)}`,
  );
  process.exitCode = 1;
});
