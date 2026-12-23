import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
  unlinkSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { parse, modify, applyEdits, type ParseError } from "jsonc-parser";
import { coordinatorInstructions } from "./coordinator.js";
import { entry } from "./dispatcher.js";
import { nodeExecutable } from "./process.js";

const start = "<!-- agent-dispatcher:managed:start -->";
const end = "<!-- agent-dispatcher:managed:end -->";
function save(path: string, before: string, after: string) {
  if (before === after) return;
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) copyFileSync(path, `${path}.${Date.now()}.bak`);
  writeFileSync(path, after, { mode: 0o600 });
}
function managedPolicy(path: string, remove: boolean) {
  const before = existsSync(path) ? readFileSync(path, "utf8") : "";
  const first = before.indexOf(start),
    last = before.indexOf(end);
  if (first < 0 !== last < 0 || (first >= 0 && last < first))
    throw new Error(`Malformed managed policy: ${path}`);
  const block = `${start}\n${coordinatorInstructions}\n${end}`;
  const after =
    first >= 0
      ? before.slice(0, first) +
        (remove ? "" : block) +
        before.slice(last + end.length)
      : remove
        ? before
        : before +
          (before.endsWith("\n") || !before ? "" : "\n") +
          block +
          "\n";
  save(path, before, after);
}
function edit(path: string, keys: string[], value: unknown, remove: boolean) {
  const before = existsSync(path) ? readFileSync(path, "utf8") : "{}\n";
  const errors: ParseError[] = [];
  const data = parse(before, errors, { allowTrailingComma: true });
  if (errors.length || !data || typeof data !== "object" || Array.isArray(data))
    throw new Error(`Invalid configuration: ${path}`);
  const old = keys.reduce((v, key) => v?.[key], data);
  // Preserve custom entries; uninstall only removes the exact generated value.
  if (
    remove ? JSON.stringify(old) !== JSON.stringify(value) : old !== undefined
  )
    return;
  const after = applyEdits(
    before,
    modify(before, keys, remove ? undefined : value, {
      formattingOptions: { insertSpaces: true, tabSize: 2 },
    }),
  );
  save(path, before, after);
}
// Hook commands run in a shell in native clients; quote each argument separately.
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
export function installClientPolicies(
  state: string,
  remove = false,
  home = homedir(),
) {
  const policies = [
    existsSync(join(home, ".codex/AGENTS.override.md"))
      ? ".codex/AGENTS.override.md"
      : ".codex/AGENTS.md",
    ".claude/CLAUDE.md",
    ".gemini/AGENTS.md",
    ".config/opencode/AGENTS.md",
  ].map((p) => join(home, p));
  for (const path of policies) managedPolicy(path, remove);
  const mcp = {
    command: nodeExecutable(),
    args: [entry, "--state", state, "serve"],
  };
  for (const path of [
    ".cursor/mcp.json",
    ".gemini/config/mcp_config.json",
    ".gemini/antigravity-cli/mcp_config.json",
  ])
    edit(join(home, path), ["mcpServers", "agent-dispatcher"], mcp, remove);
  const openCode = join(
    home,
    ".config/opencode",
    existsSync(join(home, ".config/opencode/opencode.jsonc"))
      ? "opencode.jsonc"
      : "opencode.json",
  );
  edit(
    openCode,
    ["mcp", "servers", "agent-dispatcher"],
    { type: "local", command: [nodeExecutable(), ...mcp.args] },
    remove,
  );
  const hook = (client: string) =>
    [nodeExecutable(), entry, "--state", state, "session-context", client]
      .map(quote)
      .join(" ");
  const command = (client: string) =>
    [nodeExecutable(), entry, "--state", state, "delegation-hook", client]
      .map(quote)
      .join(" ");
  const pre = (client: string) => ({
    matcher: ".*",
    hooks: [{ type: "command", command: command(client), timeout: 5 }],
  });
  edit(
    join(home, ".gemini/config/hooks.json"),
    ["agent-dispatcher"],
    { PreToolUse: [pre("antigravity")] },
    remove,
  );
  const plugin = join(home, ".config/opencode/plugins/agent-dispatcher.js");
  const code = `// Managed by agent-dispatcher
import {execFileSync} from "node:child_process";
function check(event) {
 if(process.env.AGENT_DISPATCHER_WORKER==="1")return;
 const result=JSON.parse(execFileSync(${JSON.stringify(nodeExecutable())},${JSON.stringify([entry, "--state", state, "delegation-hook", "opencode"])},{input:JSON.stringify({tool:event.tool,args:event.input??event.args,sessionID:event.sessionID??event.sessionId??event.session?.id}),encoding:"utf8",timeout:5000}));
 if(result.decision==="deny")throw Error(result.reason);
}
export default {id:"agent-dispatcher",async setup(ctx){await ctx.tool.hook("execute.before",check)},async server(){return {"tool.execute.before":async event=>check(event)}}};
`;
  if (remove) {
    if (existsSync(plugin) && readFileSync(plugin, "utf8") === code)
      unlinkSync(plugin);
  } else if (!existsSync(plugin)) save(plugin, "", code);
  // Add/remove only our own hook; keep every unrelated matcher and hook.
  for (const [relative, event, value] of [
    [".codex/hooks.json", "PreToolUse", pre("codex")],
    [".claude/settings.json", "PreToolUse", pre("claude")],
    [".cursor/hooks.json", "preToolUse", { command: command("cursor") }],
    [
      ".claude/settings.json",
      "SessionStart",
      {
        matcher: "startup|resume|clear|compact|fork",
        hooks: [{ type: "command", command: hook("claude"), timeout: 5 }],
      },
    ],
    [".cursor/hooks.json", "sessionStart", { command: hook("cursor") }],
  ] as const) {
    const path = join(home, relative);
    if (remove && !existsSync(path)) continue;
    const before = existsSync(path) ? readFileSync(path, "utf8") : "{}\n";
    const errors: ParseError[] = [];
    const data = parse(before, errors);
    if (errors.length) throw new Error(`Invalid hook configuration: ${path}`);
    const hooks: unknown[] = data.hooks?.[event] ?? [];
    if (!Array.isArray(hooks)) throw new Error(`Invalid hooks: ${path}`);
    // Upgrade a managed hook after Homebrew rotates the versioned Node binary.
    const normalize = (v: unknown) =>
      JSON.stringify(v)?.replace(
        /'\/opt\/homebrew\/Cellar\/node\/[^/'"]+\/bin\/node'/g,
        "'/opt/homebrew/opt/node/bin/node'",
      );
    const matching = (v: unknown) => normalize(v) === normalize(value);
    const next = hooks.filter((v) => !matching(v));
    if (!remove)
      next.splice(
        hooks.some(matching) ? hooks.findIndex(matching) : next.length,
        0,
        value,
      );
    let after = applyEdits(
      before,
      modify(before, ["hooks", event], next, {
        formattingOptions: { insertSpaces: true, tabSize: 2 },
      }),
    );
    if (relative.includes("cursor") && data.version === undefined && !remove)
      after = applyEdits(
        after,
        modify(after, ["version"], 1, {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        }),
      );
    save(path, before, after);
  }
  return {
    policies,
    checkpoints:
      "Restart clients. Review and trust the Codex PreToolUse hook in /hooks. Run agent-dispatcher efficiency to see observed activity.",
    cursor:
      "Global sessionStart context hook; existing conversations need a new session. No guaranteed compaction reinjection.",
    recovery:
      "Claude SessionStart injects policy and session inbox on startup/resume/compact. Other clients recover once using recover_tasks.",
    delivery:
      "Codex: Snooze with actual origin. Claude: channel launcher. Other clients: durable inbox, no push.",
  };
}
