import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { realpathSync } from "node:fs";
import type { Config, TaskInput } from "./config.js";
import { run, subscriptionEnv } from "./process.js";
import type { Store, Usage } from "./store.js";

export type BedrockConfig = NonNullable<Config["bedrock"]>;

export function activeQuotaCooldown(usage: Usage | undefined, now: number) {
  return (
    !!usage &&
    (usage.blockedUntil ?? 0) > now &&
    (usage.cooldownReason === "quota" ||
      (usage.cooldownReason === undefined &&
        usage.note?.startsWith("Observed quota failure;")))
  );
}

export function bedrockBlocker(
  store: Store,
  config: Config,
  task: TaskInput,
  now: number,
  available?: Partial<Record<string, boolean>>,
) {
  if (!task.bedrockEmergency)
    return "Urgent company work must be explicitly authorized.";
  if (task.prefer)
    return "An explicit worker choice disables automatic fallback.";
  if (task.taskType === "maintenance")
    return "Routine maintenance stays on subscription workers.";
  if (task.requiredAccess?.length)
    return "The task requires coordinator-only access.";
  const codex = store.usage("codex");
  const measuredLow =
    codex?.pool === config.agents.codex.pool &&
    codex.quality === "measured" &&
    codex.observedAt <= now &&
    now - codex.observedAt <= config.usageMaxAgeSeconds * 1000 &&
    codex.remainingPercent !== undefined &&
    codex.remainingPercent <= config.reservePercent;
  const inCooldown = [codex, store.usage("claude")].some(
    (usage) =>
      usage &&
      usage.pool === config.agents[usage.agent].pool &&
      activeQuotaCooldown(usage, now),
  );
  const claudeLow =
    task.bedrockEmergency.claudeLow === true && available?.claude === true;
  if (!measuredLow && !inCooldown && !claudeLow)
    return "No fresh reserve warning, active quota cooldown, or signed-in Claude-low signal.";
}

/** The caller first tries eligible subscription routes. */
export function bedrockCandidate(
  store: Store,
  config: Config,
  task: TaskInput,
  now = Date.now(),
  available?: Partial<Record<string, boolean>>,
) {
  if (
    config.bedrock?.enabled &&
    !bedrockBlocker(store, config, task, now, available)
  )
    return config.bedrock;
}

const credentialVariables = [
  "AWS_CONFIG_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
] as const;

function awsPath(value: string) {
  return resolve(value.replace(/^~(?=\/)/, homedir()));
}

export function bedrockEnv(config: BedrockConfig): NodeJS.ProcessEnv {
  const env = subscriptionEnv();
  for (const key of Object.keys(env)) {
    if (/^(ANTHROPIC_|CLAUDE_CODE_PROVIDER_|CLAUDE_CODE_BEDROCK_)/.test(key))
      delete env[key];
  }
  // Keep non-secret AWS CLI location settings that subscriptionEnv strips, and make
  // the AWS CLI findable from a service with a minimal PATH.
  for (const key of [...credentialVariables, "AWS_CA_BUNDLE"])
    if (process.env[key]) env[key] = awsPath(process.env[key]!);
  const extraPath = ["/opt/homebrew/bin", "/usr/local/bin"].filter(
    (dir) => !(env.PATH ?? "").split(":").includes(dir),
  );
  if (extraPath.length)
    env.PATH = [env.PATH, ...extraPath].filter(Boolean).join(":");
  return {
    ...env,
    AWS_PROFILE: config.profile,
    AWS_REGION: config.region,
    AWS_DEFAULT_REGION: config.region,
    AWS_EC2_METADATA_DISABLED: "true",
    CLAUDE_CODE_USE_BEDROCK: "1",
    ANTHROPIC_MODEL: config.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: config.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: config.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: config.model,
    CLAUDE_CODE_SUBAGENT_MODEL: config.model,
    DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(config.maxOutputTokens),
  };
}

export async function bedrockIdentity(config: BedrockConfig) {
  const response = await run(
    config.awsCommand,
    [
      "sts",
      "get-caller-identity",
      "--query",
      "Account",
      "--output",
      "text",
      "--cli-connect-timeout",
      "4",
      "--cli-read-timeout",
      "5",
    ],
    { timeoutMs: 12_000, env: bedrockEnv(config), maxBytes: 16_384 },
  );
  const account = response.stdout.trim();
  return !response.code && !response.stopReason && account === config.accountId;
}

/** Retain the normal Claude sandbox and block tool access to the AWS credential directory. */
export function constrainBedrockArgs(args: string[], config: BedrockConfig) {
  const settingsIndex = args.indexOf("--settings") + 1;
  const settings = JSON.parse(args[settingsIndex]!);
  // Claude Code invokes the AWS credential exporter internally. SSO credentials stay
  // in its credential provider instead of becoming tool-shell environment variables.
  const shellArg = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
  settings.awsCredentialExport = `${shellArg(config.awsCommand)} --profile ${shellArg(config.profile)} configure export-credentials --format process`;
  const credentials = join(homedir(), ".aws");
  let resolvedHome = credentials;
  try {
    resolvedHome = realpathSync(credentials);
  } catch {
    /* No default directory yet. */
  }
  const paths = new Set([
    credentials,
    ...credentialVariables.flatMap((key) =>
      process.env[key] ? [awsPath(process.env[key]!)] : [],
    ),
  ]);
  for (const path of [...paths]) {
    try {
      paths.add(realpathSync(path));
    } catch {
      /* Keep protection for the configured path. */
    }
  }
  settings.sandbox.filesystem = {
    denyRead: [...paths],
    denyWrite: [...paths],
  };
  const deny = [...paths].flatMap((path) => {
    const rules = [`Read(/${path})`, `Edit(/${path})`];
    if (path === credentials || path === resolvedHome)
      rules.push(`Read(/${path}/**)`, `Edit(/${path}/**)`);
    return rules;
  });
  settings.permissions = {
    deny: [
      "Bash(aws *)",
      "Agent",
      "Task",
      "Read(~/.aws/**)",
      "Edit(~/.aws/**)",
      ...deny,
    ],
  };
  args[settingsIndex] = JSON.stringify(settings);
  args.push("--max-turns", String(config.maxTurns), "--effort", "medium");
  if (!config.unlimitedEmergency && config.maxBudgetUsd !== null)
    args.push("--max-budget-usd", String(config.maxBudgetUsd));
}

export function reserveBedrockRun(
  store: Store,
  config: BedrockConfig,
  id: string,
  now = Date.now(),
) {
  const today = new Date(now).toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  store.db.exec("BEGIN IMMEDIATE");
  try {
    const records = JSON.parse(store.meta("bedrockEmergencyRuns") ?? "[]") as {
      id: string;
      day: string;
    }[];
    const current = records.filter((record) => record.day.startsWith(month));
    const daily = current.filter((record) => record.day === today).length;
    if (
      store.meta(`bedrockRun:${id}`) ||
      records.some((record) => record.id === id) ||
      (!config.unlimitedEmergency &&
        config.maxRunsPerMonth !== null &&
        current.length >= config.maxRunsPerMonth) ||
      (!config.unlimitedEmergency &&
        config.maxRunsPerDay !== null &&
        daily >= config.maxRunsPerDay)
    ) {
      store.db.exec("COMMIT");
      return false;
    }
    store.setMeta(`bedrockRun:${id}`, today);
    store.setMeta(
      "bedrockEmergencyRuns",
      JSON.stringify([...current, { id, day: today }]),
    );
    store.db.exec("COMMIT");
    return true;
  } catch (error) {
    store.db.exec("ROLLBACK");
    throw error;
  }
}
