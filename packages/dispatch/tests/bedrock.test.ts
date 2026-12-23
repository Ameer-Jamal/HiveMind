import { test } from "node:test";
import assert from "node:assert/strict";
import {
  readFileSync,
  writeFileSync,
  symlinkSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import {
  bedrockCandidate,
  bedrockEnv,
  constrainBedrockArgs,
  reserveBedrockRun,
} from "../src/bedrock.js";
import { configSchema } from "../src/config.js";
import { runTask, submit } from "../src/dispatcher.js";
import { fixture } from "./helpers.js";

function configFor(f: ReturnType<typeof fixture>) {
  const awsCommand = join(f.root, "aws");
  writeFileSync(awsCommand, "#!/bin/sh\nprintf '%s\\n' 123456789012\n", {
    mode: 0o700,
  });
  return configSchema.parse({
    ...f.config,
    bedrock: {
      enabled: true,
      profile: "company",
      accountId: "123456789012",
      region: "us-east-1",
      model: "us.anthropic.claude-sonnet-fixture-v1:0",
      awsCommand,
    },
  });
}

test("a Bedrock worker uses a pinned AWS route only after normal routing is exhausted", async () => {
  const f = fixture("unauthenticated");
  try {
    const config = configFor(f);
    config.agents.codex.enabled = false;
    const denied = submit(f.store, config, {
      ...f.input,
      idempotencyKey: "normal",
    });
    f.store.update(denied.id, { status: "running" });
    await runTask(f.store, config, denied.id);
    assert.equal(f.store.get(denied.id).status, "blocked");

    f.store.setUsage({
      agent: "codex",
      pool: "chatgpt-primary",
      quality: "measured",
      observedAt: Date.now(),
      remainingPercent: 25,
    });
    const task = submit(f.store, config, {
      ...f.input,
      bedrockEmergency: { companyWork: true },
    });
    f.store.update(task.id, { status: "running" });
    await runTask(f.store, config, task.id);
    const result = f.store.get(task.id);
    assert.equal(result.status, "completed");
    assert.equal(result.attemptLog?.[0]?.provider, "aws-bedrock");
    assert.equal(result.attemptLog?.[0]?.resolvedModel, config.bedrock?.model);
    assert.equal(result.attempts, 1);
    const args = readFileSync(join(f.root, "calls.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[])
      .find((argv) => argv.includes("--max-budget-usd"));
    assert.ok(args);
    assert.equal(args[args.indexOf("--max-budget-usd") + 1], "1");
    assert.equal(args[args.indexOf("--max-turns") + 1], "6");
    assert.ok(args.includes("--strict-mcp-config"));
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
    assert.match(
      settings.awsCredentialExport,
      /--profile 'company' configure export-credentials --format process$/,
    );
    assert.ok(
      readFileSync(join(result.artifactDir!, "changes.patch"), "utf8").includes(
        "worker.txt",
      ),
    );
    assert.equal(bedrockEnv(config.bedrock!).AWS_PROFILE, "company");
    assert.equal(bedrockEnv(config.bedrock!).ANTHROPIC_API_KEY, undefined);
    assert.equal(f.store.usage("claude")?.lastTaskTokens, undefined);
  } finally {
    f.cleanup();
  }
});

test("emergency eligibility requires pressure, ignores permission work, and enforces run ceilings", () => {
  const f = fixture();
  try {
    const config = configFor(f);
    const now = Date.UTC(2026, 11, 7);
    const task = {
      ...f.input,
      bedrockEmergency: { companyWork: true as const },
    };
    assert.equal(bedrockCandidate(f.store, config, task, now), undefined);
    f.store.setUsage({
      agent: "codex",
      pool: "chatgpt-primary",
      quality: "measured",
      observedAt: now,
      remainingPercent: 25,
    });
    assert.ok(bedrockCandidate(f.store, config, task, now));
    assert.equal(
      bedrockCandidate(f.store, config, { ...task, prefer: "claude" }, now),
      undefined,
    );
    assert.equal(
      bedrockCandidate(
        f.store,
        config,
        { ...task, requiredAccess: ["connected_tools"] },
        now,
      ),
      undefined,
    );
    assert.equal(
      bedrockCandidate(
        f.store,
        config,
        { ...task, taskType: "maintenance" },
        now,
      ),
      undefined,
    );
    assert.equal(
      bedrockCandidate(f.store, config, task, now + 3600_000),
      undefined,
    );
    const budget = { ...config.bedrock!, maxRunsPerMonth: 2 };
    assert.ok(reserveBedrockRun(f.store, budget, "first", now));
    assert.equal(reserveBedrockRun(f.store, budget, "same-day", now), false);
    assert.equal(
      reserveBedrockRun(f.store, budget, "first", now + 86_400_000),
      false,
    );
    assert.ok(reserveBedrockRun(f.store, budget, "second", now + 86_400_000));
    assert.equal(
      reserveBedrockRun(f.store, budget, "third", now + 2 * 86_400_000),
      false,
    );
  } finally {
    f.cleanup();
  }
});

test("OpenCode Go quota maps used percentages to three provider windows", async () => {
  const { parseOpenCodeGoUsage } = await import("../src/usage.js");
  const reading = parseOpenCodeGoUsage(
    {
      usage: {
        rolling: { percent: 10, resetsAt: "2026-12-07T20:00:00Z" },
        weekly: { percent: 70, resetsAt: "2026-12-14T00:00:00Z" },
        monthly: { percent: 20, resetsAt: "2026-12-26T04:30:00Z" },
      },
    },
    "opencode-go-primary",
    Date.UTC(2026, 11, 7, 18),
  );
  assert.equal(reading.remainingPercent, 30);
  assert.equal(reading.resetsAt, Date.UTC(2026, 11, 14));
  assert.deepEqual(
    reading.windows?.map((w) => [w.kind, w.remainingPercent, w.windowMinutes]),
    [
      ["5h", 90, 300],
      ["weekly", 30, 10080],
      ["monthly", 80, null],
    ],
  );
});

test("claudeLow alone never authorizes Bedrock while Claude is not signed in", () => {
  const f = fixture();
  try {
    const config = configFor(f);
    const task = {
      ...f.input,
      bedrockEmergency: { companyWork: true as const, claudeLow: true },
    };
    const now = Date.now();
    assert.equal(bedrockCandidate(f.store, config, task, now), undefined);
    assert.equal(
      bedrockCandidate(f.store, config, task, now, { claude: false }),
      undefined,
    );
    assert.ok(bedrockCandidate(f.store, config, task, now, { claude: true }));
  } finally {
    f.cleanup();
  }
});

test("null Bedrock caps require unlimitedEmergency", () => {
  const f = fixture();
  try {
    const base = configFor(f);
    for (const cap of ["maxBudgetUsd", "maxRunsPerDay", "maxRunsPerMonth"]) {
      assert.throws(() =>
        configSchema.parse({
          ...f.config,
          bedrock: { ...base.bedrock, [cap]: null },
        }),
      );
      assert.ok(
        configSchema.parse({
          ...f.config,
          bedrock: { ...base.bedrock, [cap]: null, unlimitedEmergency: true },
        }),
      );
    }
  } finally {
    f.cleanup();
  }
});

test("AWS credential deny rules use home-relative and absolute path forms", () => {
  const f = fixture();
  try {
    const config = configFor(f);
    const args = ["--settings", JSON.stringify({ sandbox: {} })];
    constrainBedrockArgs(args, config.bedrock!);
    const deny = JSON.parse(args[1]!).permissions.deny as string[];
    assert.ok(deny.includes("Read(~/.aws/**)"));
    assert.ok(deny.includes("Edit(~/.aws/**)"));
    assert.ok(deny.some((rule) => /^Read\(\/\/.+\/\.aws\/\*\*\)$/.test(rule)));
  } finally {
    f.cleanup();
  }
});

test("Bedrock protects a custom AWS credentials file and its resolved target", () => {
  const f = fixture();
  const previous = process.env.AWS_SHARED_CREDENTIALS_FILE;
  try {
    const file = join(f.root, "credentials");
    const alias = join(f.root, "credential-alias");
    writeFileSync(file, "");
    symlinkSync(file, alias);
    process.env.AWS_SHARED_CREDENTIALS_FILE = alias;
    const config = configFor(f).bedrock!;
    const args = ["--settings", '{"sandbox":{"enabled":true}}'];
    constrainBedrockArgs(args, config);
    assert.equal(bedrockEnv(config).AWS_SHARED_CREDENTIALS_FILE, alias);
    const settings = JSON.parse(args[1]!);
    for (const path of [alias, realpathSync(file)]) {
      assert.ok(settings.sandbox.filesystem.denyRead.includes(path));
      assert.ok(settings.sandbox.filesystem.denyWrite.includes(path));
      assert.ok(settings.permissions.deny.includes(`Read(/${path})`));
      assert.ok(settings.permissions.deny.includes(`Edit(/${path})`));
    }
  } finally {
    if (previous === undefined) delete process.env.AWS_SHARED_CREDENTIALS_FILE;
    else process.env.AWS_SHARED_CREDENTIALS_FILE = previous;
    f.cleanup();
  }
});
