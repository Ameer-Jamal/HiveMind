import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  chmodSync,
} from "node:fs";
import { z } from "zod";

export const Agent = z.enum([
  "codex",
  "claude",
  "cursor",
  "antigravity",
  "opencode",
]);
export type Agent = z.infer<typeof Agent>;
export const agents = Agent.options;
export const TaskType = z.enum([
  "implementation",
  "investigation",
  "review",
  "maintenance",
]);
const workerConfig = (
  command: string,
  pool: string,
  enabled: boolean,
  model?: string,
) =>
  z
    .object({
      command: z.string().default(command),
      model: model ? z.string().default(model) : z.string().optional(),
      surplusModel: z.string().min(1).max(200).optional(),
      pool: z.string().default(pool),
      enabled: z.boolean().default(enabled),
    })
    .prefault({});
export const configSchema = z.object({
  bedrock: z
    .object({
      enabled: z.boolean().default(false),
      profile: z.string().min(1).max(128),
      region: z.string().regex(/^[a-z]{2}(?:-[a-z0-9]+)+-[0-9]+$/),
      accountId: z.string().regex(/^[0-9]{12}$/),
      model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:/._-]{1,199}$/),
      awsCommand: z.string().min(1).default("aws"),
      timeoutSeconds: z.number().int().min(30).max(900).default(300),
      unlimitedEmergency: z.boolean().default(false),
      maxBudgetUsd: z.number().positive().max(10).nullable().default(1),
      maxTurns: z.number().int().min(1).max(20).default(6),
      maxOutputTokens: z.number().int().min(512).max(16000).default(4096),
      maxRunsPerDay: z.number().int().min(1).max(10).nullable().default(1),
      maxRunsPerMonth: z.number().int().min(1).max(30).nullable().default(5),
    })
    .refine(
      (b) =>
        b.unlimitedEmergency ||
        (b.maxBudgetUsd !== null &&
          b.maxRunsPerDay !== null &&
          b.maxRunsPerMonth !== null),
      {
        message:
          "bedrock caps may be null only when unlimitedEmergency is true",
      },
    )
    .optional(),
  muse: z
    .object({
      enabled: z.boolean().default(false),
      transport: z.enum(["gadget-cli", "muse-client"]).default("gadget-cli"),
      credentialsDirectory: z.string().min(1).optional(),
      command: z.string().min(1).default("musegadget"),
      args: z.array(z.string()).default(["send-user-msg"]),
      waitSeconds: z.number().int().min(1).max(60).default(30),
    })
    .prefault({}),
  reservePercent: z.number().min(0).max(100).default(30),
  opencodeGoUsage: z.boolean().default(false),
  reportHistory: z
    .object({ codex: z.string().optional(), opencode: z.string().optional() })
    .optional(),
  pacing: z
    .object({
      enabled: z.boolean().default(false),
      tolerancePercent: z.number().min(0).max(25).default(5),
      manualMaxAgeSeconds: z.number().int().positive().default(86_400),
    })
    .prefault({}),
  usageMaxAgeSeconds: z.number().int().min(60).default(180),
  timeoutSeconds: z.number().int().min(10).max(14400).default(1800),
  maintenanceTimeoutSeconds: z.number().int().min(10).max(14400).default(300),
  maxOutputBytes: z.number().int().min(1024).max(50_000_000).default(2_000_000),
  allowedRoots: z.array(z.string()).default([]),
  agents: z
    .object({
      codex: workerConfig("codex", "chatgpt-primary", true),
      claude: workerConfig("claude", "claude-primary", true),
      cursor: workerConfig("agent", "cursor-primary", false, "auto"),
      antigravity: workerConfig("agy", "antigravity-primary", false),
      opencode: workerConfig(
        "opencode",
        "opencode-go-primary",
        false,
        "opencode-go/minimax-m3",
      ),
    })
    .prefault({}),
  routing: z
    .object({
      implementation: z
        .array(Agent)
        .min(1)
        .default(["claude", "cursor", "antigravity", "opencode", "codex"]),
      investigation: z
        .array(Agent)
        .min(1)
        .default(["claude", "antigravity", "cursor", "opencode", "codex"]),
      review: z
        .array(Agent)
        .min(1)
        .default(["antigravity", "claude", "cursor", "opencode", "codex"]),
      maintenance: z
        .array(Agent)
        .min(1)
        .default(["opencode", "claude", "antigravity", "cursor", "codex"]),
    })
    .prefault({}),
  snooze: z
    .object({
      command: z.string(),
      args: z.array(z.string()).default([]),
      state: z.string().optional(),
      codexHistory: z.string().optional(),
    })
    .optional(),
});
export type Config = z.infer<typeof configSchema>;
export function stateDir() {
  return resolve(
    process.env.AGENT_DISPATCHER_STATE ??
      join(homedir(), ".local/share/agent-dispatcher"),
  );
}
export function privateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}
export function loadConfig(state = stateDir()): Config {
  const path = join(state, "config.json");
  return configSchema.parse(
    existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {},
  );
}
export function initialize(state = stateDir()) {
  privateDir(state);
  const path = join(state, "config.json");
  if (!existsSync(path))
    writeFileSync(
      path,
      JSON.stringify(configSchema.parse({}), null, 2) + "\n",
      { mode: 0o600, flag: "wx" },
    );
  return path;
}
export const RequiredAccess = z.enum([
  "connected_tools",
  "external_credentials",
  "interactive_approval",
  "live_device",
  "signed_in_cli",
  "network_fetch",
  "host_file",
  "host_process",
]);
export type RequiredAccess = z.infer<typeof RequiredAccess>;
export const originSchema = z.object({
  client: z.enum(["codex", "claude"]),
  sessionId: z.string().uuid(),
});
export const taskSchema = z
  .object({
    goal: z.string().min(1).max(24000),
    cwd: z.string().min(1),
    files: z.array(z.string().min(1)).max(100).default([]),
    acceptanceChecks: z.array(z.string().min(1)).max(30).default([]),
    taskType: TaskType.default("implementation").describe(
      "Use maintenance for routine test updates, mechanical renames, formatting, dependency updates and small bounded fixes (OpenCode first). Use implementation for substantial features/complex fixes (Claude first), investigation for broad debugging/research, and review for independent review. Choose by the actual work, not by whether it edits code.",
    ),
    bedrockEmergency: z
      .object({
        companyWork: z.literal(true),
        claudeLow: z.boolean().optional(),
      })
      .strict()
      .optional()
      .describe(
        "Authorize one bounded Bedrock run for urgent company work when normal subscription routing is exhausted and either Codex or Claude quota is low. claudeLow is an explicit observed shortage.",
      ),
    prefer: Agent.optional(),
    model: z.string().min(1).max(200).optional(),
    capabilityReason: z.string().min(1).max(1000).optional(),
    requiredAccess: z
      .array(RequiredAccess)
      .max(RequiredAccess.options.length)
      .optional()
      .describe(
        "Coordinator-only access required to complete the worker task: connected tools, external credentials, interactive approval, a live device (attached hardware, simulator, emulator or running local app) a signed-in CLI/service account, mandatory network fetches, host-only files, or host-only process/IPC checks. Headless workers cannot use these, so the dispatcher rejects them before queueing. Leave them out of a separate local-only task.",
      ),
    requiredFiles: z
      .array(
        z
          .string()
          .min(1)
          .max(500)
          .refine((p) => !p.includes("\0"), "Path must not contain NUL"),
      )
      .max(50)
      .optional()
      .describe(
        "Checkout-relative files or directories the worker cannot proceed without. Each must exist inside cwd, must use the real checkout path without symlinks, and must be tracked or non-ignored so it reaches the worker snapshot. Checked before queueing and again in the snapshot before the worker starts.",
      ),
    requiredCommands: z
      .array(
        z
          .string()
          .regex(
            /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/,
            "Command must be a bare executable basename",
          ),
      )
      .max(20)
      .optional()
      .describe(
        "Executable basenames (no paths or arguments) the worker needs. The dispatcher only looks them up on the host PATH and never runs them; availability there does not guarantee the worker's sandbox or native permissions will allow them.",
      ),
    deadlineSeconds: z
      .number()
      .int()
      .min(60)
      .max(86400)
      .optional()
      .describe(
        "Optional end-to-end deadline measured from submission, covering queue wait and every attempt. A task still queued at the deadline ends as expired without starting; a running attempt is clamped to the remaining time. Omit for no end-to-end deadline (each attempt keeps the configured timeoutSeconds).",
      ),
    origin: originSchema.optional(),
    coordinatorClient: Agent.optional().describe(
      "Submitting client for delegation reporting when origin is unavailable",
    ),
    idempotencyKey: z.string().min(1).max(200),
  })
  .refine((input) => !input.model || !!input.prefer, {
    message: "model requires an explicit prefer agent",
    path: ["model"],
  });
export type TaskInput = z.infer<typeof taskSchema>;
