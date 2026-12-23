import { test } from "node:test";
import assert from "node:assert/strict";
import { configSchema } from "../src/config.js";
import {
  planRoute,
  poolAllowance,
  type PlanInput,
  type RoutingCandidate,
} from "../src/routing-plan.js";
import type { Usage } from "../src/store.js";

const now = 1_800_000_000_000;
const config = configSchema.parse({
  agents: {
    cursor: { enabled: true },
    antigravity: { enabled: true },
    opencode: { enabled: true },
  },
});
const allAvailable = {
  codex: true,
  claude: true,
  cursor: true,
  antigravity: true,
  opencode: true,
};
const stale = config.usageMaxAgeSeconds * 1000 + 60_000;

const usage = (
  agent: Usage["agent"],
  pool: string,
  short: number,
  long: number,
  extra: Partial<Usage> = {},
): Usage => ({
  agent,
  pool,
  quality: "measured",
  observedAt: now,
  remainingPercent: Math.min(short, long),
  windows: [
    { id: "a", kind: "primary", windowMinutes: 300, remainingPercent: short },
    {
      id: "a",
      kind: "secondary",
      windowMinutes: 10080,
      remainingPercent: long,
    },
  ],
  ...extra,
});

const base = (over: Partial<PlanInput> = {}): PlanInput => ({
  task: { taskType: "implementation" },
  config,
  usage: [],
  available: allAvailable,
  now,
  ...over,
});

const tiered: RoutingCandidate[] = [
  { agent: "claude", tier: 3 },
  { agent: "cursor", tier: 3 },
  { agent: "opencode", tier: 1 },
];

test("prefers a comparable qualified worker with more usable headroom", () => {
  const input = base({
    candidates: tiered,
    usage: [
      usage("claude", "claude-primary", 20, 80),
      usage("cursor", "cursor-primary", 70, 60),
      usage("opencode", "opencode-go-primary", 100, 100),
    ],
  });
  const plan = planRoute(input);
  assert.equal(plan.outcome, "selected");
  assert.equal(plan.selected?.agent, "cursor");
  assert.deepEqual(
    plan.ranked.map((e) => e.key),
    ["cursor:auto", "claude:default", "opencode:opencode-go/minimax-m3"],
  );
  const claude = plan.ranked.find((e) => e.agent === "claude")!;
  assert.equal(claude.headroomPercent, 20);
  assert.equal(claude.allowance[0]!.shortRemainingPercent, 20);
  assert.equal(claude.allowance[0]!.longRemainingPercent, 80);
  assert.match(plan.reason, /cursor:auto.*tier 3.*healthy.*headroom 60%/);
  // Deterministic: same input, same plan; candidate order does not matter.
  assert.deepEqual(planRoute(input), plan);
  assert.deepEqual(
    planRoute({ ...input, candidates: [...tiered].reverse() }).ranked.map(
      (e) => e.key,
    ),
    plan.ranked.map((e) => e.key),
  );
});

test("cannot select active cooldown or depleted fresh allowance", () => {
  const plan = planRoute(
    base({
      candidates: tiered,
      usage: [
        usage("claude", "claude-primary", 90, 90, {
          blockedUntil: now + 60_000,
        }),
        usage("cursor", "cursor-primary", 0, 90),
        usage("opencode", "opencode-go-primary", 50, 50),
      ],
    }),
  );
  assert.equal(plan.selected?.agent, "opencode");
  const reasons = Object.fromEntries(
    plan.rejected.map((r) => [r.agent, r.rejections.join("; ")]),
  );
  assert.match(reasons.claude!, /active quota cooldown/);
  assert.match(reasons.cursor!, /fresh allowance depleted/);
  // A cooldown applies even when the quota percentage is unknown or stale.
  const unknownCooldown = planRoute(
    base({
      candidates: [{ agent: "claude", tier: 3 }],
      usage: [
        {
          agent: "claude",
          pool: "claude-primary",
          quality: "unknown",
          observedAt: now - stale,
          blockedUntil: now + 1,
        },
      ],
    }),
  );
  assert.equal(unknownCooldown.outcome, "none_eligible");
});

test("explicit estimated draw that exceeds fresh headroom is rejected and draw breaks ties", () => {
  const plan = planRoute(
    base({
      candidates: [
        { agent: "claude", tier: 2, estimatedDrawPercent: 30 },
        { agent: "cursor", tier: 2, estimatedDrawPercent: 5 },
        { agent: "antigravity", tier: 2, estimatedDrawPercent: 2 },
      ],
      usage: [
        usage("claude", "claude-primary", 20, 90),
        usage("cursor", "cursor-primary", 50, 90),
        usage("antigravity", "antigravity-primary", 47, 90),
      ],
    }),
  );
  assert.match(plan.rejected[0]!.rejections[0]!, /exceeds fresh headroom/);
  // cursor 45% after draw, antigravity 45% after draw: lower draw wins.
  assert.deepEqual(
    plan.ranked.map((e) => [e.agent, e.headroomAfterDrawPercent]),
    [
      ["antigravity", 45],
      ["cursor", 45],
    ],
  );
});

test("stale and unknown quota are reported honestly and rank below known healthy headroom", () => {
  const plan = planRoute(
    base({
      candidates: [
        { agent: "claude", tier: 2 },
        { agent: "cursor", tier: 2 },
        { agent: "antigravity", tier: 2 },
      ],
      usage: [
        // Stale exhaustion is unknown eligibility, not proof of depletion.
        usage("claude", "claude-primary", 0, 0, { observedAt: now - stale }),
        {
          agent: "cursor",
          pool: "cursor-primary",
          quality: "estimated",
          observedAt: now,
          remainingPercent: 99,
        },
        usage("antigravity", "antigravity-primary", 40, 40),
      ],
    }),
  );
  assert.equal(plan.selected?.agent, "antigravity");
  const claude = plan.ranked.find((e) => e.agent === "claude")!;
  const cursor = plan.ranked.find((e) => e.agent === "cursor")!;
  assert.equal(claude.band, "unknown");
  assert.equal(claude.headroomPercent, undefined);
  assert.equal(claude.allowance[0]!.freshness, "stale");
  assert.equal(cursor.band, "unknown");
  assert.equal(cursor.headroomPercent, undefined);
  assert.match(cursor.evidence.join(" "), /estimated; not treated as measured/);
  // A window whose reset time has passed is no longer evidence of depletion.
  const reset = poolAllowance(
    "p",
    [
      usage("claude", "p", 0, 60, {
        windows: [
          {
            id: "a",
            kind: "primary",
            windowMinutes: 300,
            remainingPercent: 0,
            resetsAt: now - 1,
          },
          {
            id: "a",
            kind: "secondary",
            windowMinutes: 10080,
            remainingPercent: 60,
          },
        ],
      }),
    ],
    now,
    stale,
  );
  assert.equal(reset.shortRemainingPercent, undefined);
  assert.equal(reset.remainingPercent, 60);
  // Healthy known headroom is preferred over unknown, but unknown beats low.
  const low = planRoute(
    base({
      candidates: [
        { agent: "claude", tier: 2 },
        { agent: "antigravity", tier: 2 },
      ],
      usage: [usage("antigravity", "antigravity-primary", 5, 90)],
    }),
  );
  assert.deepEqual(
    low.ranked.map((e) => [e.agent, e.band]),
    [
      ["claude", "unknown"],
      ["antigravity", "low"],
    ],
  );
});

test("models on one plan share quota and load; child pools inherit parent depletion", () => {
  const plan = planRoute(
    base({
      candidates: [
        { agent: "opencode", model: "opencode-go/a", tier: 2 },
        { agent: "opencode", model: "opencode-go/b", tier: 2 },
        { agent: "cursor", tier: 2, pools: ["cursor-child", "cursor-primary"] },
      ],
      usage: [
        usage("opencode", "opencode-go-primary", 0, 80),
        usage("cursor", "cursor-child", 90, 90),
        usage("cursor", "cursor-primary", 10, 10, { blockedUntil: now + 5 }),
      ],
    }),
  );
  assert.equal(plan.outcome, "none_eligible");
  for (const r of plan.rejected.filter((e) => e.agent === "opencode"))
    assert.match(r.rejections.join(), /depleted on opencode-go-primary/);
  assert.match(
    plan.rejected.find((e) => e.agent === "cursor")!.rejections.join(),
    /cooldown on cursor-primary/,
  );
  // Recent runs on a shared pool count against every candidate on it.
  const loaded = planRoute(
    base({
      candidates: [
        { agent: "opencode", model: "opencode-go/a", tier: 2 },
        { agent: "claude", tier: 2 },
      ],
      usage: [
        usage("opencode", "opencode-go-primary", 60, 60),
        usage("claude", "claude-primary", 60, 60),
      ],
      recentRuns: [
        { agent: "opencode", startedAt: now - 1000 },
        { agent: "opencode", startedAt: now - 5000, finishedAt: now - 10 },
        {
          agent: "claude",
          startedAt: now - 3 * 3600_000,
          finishedAt: now - 3 * 3600_000 + 5,
        },
      ],
    }),
  );
  assert.deepEqual(
    loaded.ranked.map((e) => [e.agent, e.recentLoad]),
    [
      ["claude", 0],
      ["opencode", 2],
    ],
  );
});

test("protected Codex reserve covers every candidate drawing on the Codex pool", () => {
  const candidates: RoutingCandidate[] = [
    { agent: "codex", tier: 5 },
    // A worker billed against the same ChatGPT pool is protected too.
    {
      agent: "opencode",
      model: "openai/gpt",
      tier: 4,
      pools: ["chatgpt-primary"],
    },
    { agent: "claude", tier: 3 },
  ];
  for (const codex of [
    undefined,
    usage("codex", "chatgpt-primary", 25, 90),
    usage("codex", "chatgpt-primary", 90, 90, { observedAt: now - stale }),
  ]) {
    const plan = planRoute(base({ candidates, usage: codex ? [codex] : [] }));
    assert.equal(plan.selected?.agent, "claude");
    for (const r of plan.rejected)
      assert.match(r.rejections.join(), /protected Codex reserve/);
  }
  // Draw is subtracted before the reserve comparison.
  const draw = planRoute(
    base({
      candidates: [{ agent: "codex", tier: 5, estimatedDrawPercent: 15 }],
      usage: [usage("codex", "chatgpt-primary", 40, 90)],
    }),
  );
  assert.match(
    draw.rejected[0]!.rejections.join(),
    /headroom 25% not above reserve 30%/,
  );
  const ok = planRoute(
    base({
      candidates,
      usage: [usage("codex", "chatgpt-primary", 60, 90)],
    }),
  );
  assert.equal(ok.selected?.agent, "codex");
  assert.equal(ok.ranked[0]!.protectedPool, true);

  const override = planRoute(
    base({
      candidates: [{ agent: "codex", pools: ["another-pool"] }],
      protectedPools: [],
      usage: [usage("codex", "another-pool", 90, 90)],
    }),
  );
  assert.equal(override.outcome, "none_eligible");
  assert.ok(override.rejected[0]!.pools.includes("chatgpt-primary"));
});

test("ranks equal candidates consistently when some draw estimates are missing", () => {
  const candidates: RoutingCandidate[] = [
    { agent: "claude" },
    { agent: "cursor", estimatedDrawPercent: 4 },
    { agent: "antigravity", estimatedDrawPercent: 2 },
  ];
  const rank = (list: RoutingCandidate[]) =>
    planRoute(base({ candidates: list })).ranked.map((entry) => entry.agent);
  assert.deepEqual(rank(candidates), ["antigravity", "cursor", "claude"]);
  assert.deepEqual(rank([...candidates].reverse()), rank(candidates));
});

test("explicit preferred provider unavailable never silently falls back", () => {
  for (const [available, usageRecords, pattern] of [
    [{ ...allAvailable, cursor: false }, [], /not authenticated/],
    [
      allAvailable,
      [usage("cursor", "cursor-primary", 50, 50, { blockedUntil: now + 1 })],
      /cooldown/,
    ],
    [allAvailable, [usage("cursor", "cursor-primary", 0, 50)], /depleted/],
  ] as const) {
    const plan = planRoute(
      base({
        task: { taskType: "implementation", prefer: "cursor" },
        candidates: tiered,
        available,
        usage: [...usageRecords],
      }),
    );
    assert.equal(plan.outcome, "preferred_unavailable");
    assert.equal(plan.selected, undefined);
    assert.equal(plan.ranked.length, 0);
    assert.match(plan.reason, /Requested cursor unavailable/);
    assert.match(plan.reason, pattern);
    assert.ok(plan.rejected.every((r) => r.agent === "cursor"));
  }
  // An explicit Codex request may use the reserve but not a recorded exhaustion.
  const reserve = planRoute(
    base({
      task: { prefer: "codex" },
      usage: [usage("codex", "chatgpt-primary", 10, 90)],
    }),
  );
  assert.equal(reserve.selected?.agent, "codex");
  const exhausted = planRoute(
    base({
      task: { prefer: "codex" },
      usage: [
        usage("codex", "chatgpt-primary", 0, 90, { observedAt: now - stale }),
      ],
    }),
  );
  assert.equal(exhausted.outcome, "preferred_unavailable");
  // An explicit model outside the candidate list is still evaluated, not dropped.
  const model = planRoute(
    base({
      task: { prefer: "opencode", model: "opencode-go/other" },
      candidates: tiered,
    }),
  );
  assert.deepEqual(model.selected, {
    agent: "opencode",
    model: "opencode-go/other",
    pools: ["opencode-go-primary"],
  });
});

test("reports agreement with the live route and leaves inputs untouched", () => {
  const records = [usage("claude", "claude-primary", 80, 80)];
  const snapshot = structuredClone(records);
  const plan = planRoute(
    base({
      candidates: [{ agent: "claude", tier: 1 }],
      usage: records,
      liveAgent: "claude",
    }),
  );
  assert.equal(plan.mode, "shadow");
  assert.equal(plan.agreesWithLive, true);
  assert.deepEqual(records, snapshot);
  const disabled = planRoute(
    base({ config: configSchema.parse({}), candidates: [{ agent: "cursor" }] }),
  );
  assert.match(disabled.rejected[0]!.rejections.join(), /disabled in config/);
});
