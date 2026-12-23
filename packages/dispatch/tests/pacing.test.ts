import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { configSchema, taskSchema } from "../src/config.js";
import {
  budgetSchema,
  pacedModel,
  quotaPacing,
  saveBudget,
} from "../src/pacing.js";
import { route } from "../src/routing.js";
import { Store } from "../src/store.js";

const day = 86_400_000;
const start = Date.UTC(2026, 10, 1);
const reset = start + 30 * day;
const early = start + 2 * day;
const late = reset - day;
const config = configSchema.parse({
  pacing: { enabled: true },
  agents: {
    claude: { surplusModel: "company-approved-model" },
    opencode: { enabled: true },
  },
});
const task = taskSchema.parse({
  goal: "Implement a test fixture",
  cwd: "/repo",
  idempotencyKey: "pacing-tests",
});
const authenticated = { claude: true, opencode: true, codex: true };

function withStore(run: (store: Store) => void) {
  const state = mkdtempSync(join(tmpdir(), "dispatcher-pacing-"));
  const store = new Store(state);
  try {
    run(store);
  } finally {
    store.close();
    rmSync(state, { recursive: true, force: true });
  }
}

function monthly(store: Store, remaining: number, observedAt: number) {
  saveBudget(
    store,
    config,
    budgetSchema.parse({
      agent: "claude",
      windows: [
        {
          name: "monthly",
          unit: "usd",
          allowance: 200,
          remaining,
          startedAt: start,
          resetsAt: reset,
          observedAt,
        },
      ],
    }),
    observedAt,
  );
}

test("the same balance conserves early and permits a configured surplus model late", () => {
  withStore((store) => {
    monthly(store, 120, early);
    let pace = quotaPacing(store, config, early);
    assert.equal(pace.claude.status, "conserve");
    assert.equal(pace.claude.windows[0]?.targetPercent, 93.3);
    assert.equal(
      route(task, config, {}, authenticated, [], early, pace).agent,
      "opencode",
    );
    assert.equal(pacedModel("claude", config, task, pace), undefined);

    monthly(store, 120, late);
    pace = quotaPacing(store, config, late);
    assert.equal(pace.claude.status, "surplus");
    assert.equal(
      route(task, config, {}, authenticated, [], late, pace).agent,
      "claude",
    );
    assert.equal(
      pacedModel("claude", config, task, pace),
      "company-approved-model",
    );
    assert.equal(
      pacedModel("claude", config, { ...task, taskType: "maintenance" }, pace),
      undefined,
    );
    assert.equal(
      pacedModel("claude", config, { ...task, model: "explicit" }, pace),
      undefined,
    );

    const stale = quotaPacing(store, config, reset);
    assert.equal(stale.claude.status, "unknown");
    assert.equal(pacedModel("claude", config, task, stale), undefined);
    assert.equal(
      route(task, config, {}, authenticated, [], reset, stale).agent,
      "opencode",
    );
  });
});

test("a restrictive shorter window wins and the Codex reserve still applies", () => {
  withStore((store) => {
    monthly(store, 120, late);
    store.setUsage({
      agent: "claude",
      pool: config.agents.claude.pool,
      quality: "measured",
      observedAt: late,
      remainingPercent: 8,
      windows: [
        {
          id: "short",
          kind: "primary",
          windowMinutes: 300,
          remainingPercent: 8,
          resetsAt: late + 4 * 3_600_000,
        },
      ],
    });
    store.setUsage({
      agent: "codex",
      pool: config.agents.codex.pool,
      quality: "measured",
      observedAt: late,
      remainingPercent: 28,
      windows: [
        {
          id: "weekly",
          kind: "weekly",
          windowMinutes: 10080,
          remainingPercent: 28,
          resetsAt: late + 3_600_000,
        },
      ],
    });
    const pace = quotaPacing(store, config, late);
    assert.equal(pace.claude.status, "conserve");
    assert.equal(pacedModel("claude", config, task, pace), undefined);
    const usage = { codex: store.usage("codex") };
    assert.throws(() =>
      route(task, config, usage, { codex: true }, [], late, pace),
    );

    monthly(store, 0, late);
    const exhausted = quotaPacing(store, config, late);
    assert.equal(exhausted.claude.status, "exhausted");
    assert.throws(() =>
      route(
        { ...task, prefer: "claude" },
        config,
        {},
        authenticated,
        [],
        late,
        exhausted,
      ),
    );
  });
});

test("manual budgets reject impossible observations and stay tied to the original pool", () => {
  withStore((store) => {
    monthly(store, 120, late);
    const other = configSchema.parse({
      agents: { claude: { pool: "separate-account" } },
    });
    assert.deepEqual(quotaPacing(store, other, late).claude.windows, []);
    assert.equal(
      budgetSchema.safeParse({
        agent: "claude",
        windows: [
          {
            name: "monthly",
            unit: "usd",
            allowance: 200,
            remaining: 201,
            startedAt: start,
            resetsAt: reset,
            observedAt: late,
          },
        ],
      }).success,
      false,
    );
  });
});
