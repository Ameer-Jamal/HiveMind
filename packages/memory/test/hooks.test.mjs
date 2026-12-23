import { test as run } from 'node:test';
const test = process.platform === 'win32' ? run.skip : run;
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { context, install, uninstall, doctor, load, planSetup } from '../src/core.mjs';
import { onPrompt } from '../src/prompt.mjs';

const agents = ['codex', 'claude', 'cursor', 'opencode', 'antigravity'];
function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memory hooks-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return context({ home, configDir: path.join(home, 'state'), env: {} });
}
function put(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}
const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

test('registration is reversible with Dispatcher hooks, later edits and Claude permissions', (t) => {
  const ctx = fixture(t);
  const settings = path.join(ctx.home, '.claude/settings.json');
  const other = { hooks: [{ type: 'command', command: 'dispatcher' }] };
  put(settings, { hooks: { PreToolUse: [other], UserPromptSubmit: [other] } });
  const opts = { agents, allowCapture: true, hooks: true };
  const plan = planSetup(ctx, opts);
  assert.equal(plan.changes.filter((c) => c.path === settings).length, 1);
  assert.equal(read(settings).hooks.UserPromptSubmit.length, 1);
  install(ctx, opts);
  assert.equal(install(ctx, opts).changes.length, 0);
  assert.equal(read(settings).hooks.UserPromptSubmit.length, 2);
  assert.equal(doctor(ctx).ok, true);
  put(settings, { ...read(settings), later: true });
  uninstall(ctx);
  assert.deepEqual(read(settings), { hooks: { PreToolUse: [other], UserPromptSubmit: [other] }, later: true });
  assert.equal(fs.existsSync(path.join(ctx.home, '.config/opencode/plugins/agent-memory.js')), false);
});

test('a modified plugin or malformed hook file is never overwritten', (t) => {
  const ctx = fixture(t);
  const plugin = path.join(ctx.home, '.config/opencode/plugins/agent-memory.js');
  install(ctx, { agents, hooks: true });
  fs.appendFileSync(plugin, '// local edits');
  assert.throws(() => uninstall(ctx), /edited/);
  assert.equal(doctor(ctx).ok, false);
  const p = path.join(ctx.home, '.codex/hooks.json');
  put(p, { hooks: { UserPromptSubmit: 'broken' } });
  assert.throws(() => install(ctx, { hooks: true }), /array/);
  assert.match(fs.readFileSync(plugin, 'utf8'), /local edits/);
});

test('only opted-in direct Remember prompts create a note, once, and disabling leaves it intact', async (t) => {
  const ctx = fixture(t),
    input = { prompt: 'Remember: Prefer cobalt headers for the Neptune documentation.' };
  const { root } = install(ctx, { agents, hooks: true });
  const inbox = path.join(root, 'inbox');
  const count = () => fs.readdirSync(inbox).filter((n) => n.endsWith('.md')).length;
  const n = count();
  await onPrompt(ctx, 'codex', input);
  install(ctx, { hookCapture: true });
  await onPrompt(ctx, 'claude', { prompt: 'Remember: password = "dangerous-test-123"' });
  await onPrompt(ctx, 'cursor', { prompt: 'Remember: Some advice\nDo other things' });
  await onPrompt(ctx, 'opencode', input);
  await onPrompt({ ...ctx, env: { AGENT_DISPATCHER_WORKER: '1' } }, 'codex', input);
  assert.equal(count(), n);
  const large = path.join(root, 'topics', 'other.md');
  fs.writeFileSync(large, 'unrelated '.repeat(7500));
  assert.match(JSON.stringify(await onPrompt(ctx, 'codex', input)), /deferred/);
  assert.equal(count(), n);
  fs.writeFileSync(large, 'unrelated '.repeat(400));
  const result = await onPrompt(ctx, 'codex', input);
  assert.match(JSON.stringify(result), /saved/);
  await onPrompt(ctx, 'claude', input);
  assert.equal(count(), n + 1);
  install(ctx, { noHooks: true });
  assert.equal(load(ctx).hooks, undefined);
  assert.equal(count(), n + 1);
  assert.equal(fs.existsSync(path.join(ctx.home, '.codex/hooks.json')), false);
});

test('installed prompt command and protocol adapters return only bounded references', async (t) => {
  const ctx = fixture(t);
  const { root } = install(ctx, { agents, hooks: true });
  const prompt = 'Mercury compiler configuration';
  fs.writeFileSync(path.join(root, 'topics', 'compiler.md'), '# Mercury compiler configuration\nHidden details');
  const invocation = read(path.join(ctx.home, '.gemini/config/hooks.json'))['agent-memory'].PreInvocation[0];
  assert.equal(invocation.type, 'command');
  assert.match(invocation.command, /memory-hook/);
  const command = read(path.join(ctx.home, '.codex/hooks.json')).hooks.UserPromptSubmit[0].hooks[0].command;
  const run = (input) =>
    JSON.parse(
      execFileSync('/bin/sh', ['-c', command], {
        input,
        // The hook resolves client config paths relative to this home. Never inherit host overrides.
        env: { HOME: ctx.home, PATH: process.env.PATH },
      }),
    );
  const output = run(JSON.stringify({ prompt }));
  assert.match(output.hookSpecificOutput.additionalContext, /compiler.md/);
  assert.doesNotMatch(JSON.stringify(output), /Hidden details/);
  assert.deepEqual(run('malformed'), {});
  assert.match((await onPrompt(ctx, 'opencode', { prompt })).context, /compiler.md/);
  assert.deepEqual(await onPrompt(ctx, 'cursor', { prompt }), { continue: true });
  assert.ok((await onPrompt(ctx, 'antigravity', { invocationNum: 0, lastUserInput: prompt })).injectSteps);
  assert.deepEqual(await onPrompt(ctx, 'antigravity', { invocationNum: 1, lastUserInput: prompt }), {});
});

test('OpenCode plugin loads in a temporary home and adds bounded references to the request', async (t) => {
  const worker = process.env.AGENT_DISPATCHER_WORKER;
  delete process.env.AGENT_DISPATCHER_WORKER;
  t.after(() => { if (worker !== undefined) process.env.AGENT_DISPATCHER_WORKER = worker; });
  const ctx = fixture(t);
  const { root } = install(ctx, { agents: ['opencode'], hooks: true });
  fs.writeFileSync(path.join(root, 'topics', 'compiler.md'), '# Mercury compiler configuration\nHidden details');
  const { default: plugin } = await import(path.join(ctx.home, '.config/opencode/plugins/agent-memory.js'));
  let hook;
  await plugin.setup({
    session: {
      hook(name, run) {
        assert.equal(name, 'context');
        hook = run;
      },
    },
  });
  const event = {
    system: [],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Mercury compiler configuration' }] }],
  };
  await hook(event);
  assert.equal(event.system.length, 1);
  assert.match(event.system[0].text, /compiler.md/);
  event.messages.push({ role: 'tool', content: [] });
  event.system = [];
  await hook(event);
  await hook(event);
  assert.equal(event.system.length, 1);
  event.messages.push({ role: 'user', content: 'thanks' });
  event.system = [];
  await hook(event);
  assert.deepEqual(event.system, []);
});
