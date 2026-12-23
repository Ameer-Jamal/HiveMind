import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { targets } from './adapters.mjs';
import { noLink, read } from './core.mjs';

const cli = fileURLToPath(new URL('../bin/memory-hook.mjs', import.meta.url));
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);

function spec(ctx, agent) {
  const base = path.dirname(targets(ctx)[agent]);
  const node =
    process.argv0.startsWith('/') &&
    fs.existsSync(process.argv0) &&
    fs.realpathSync(process.argv0) === fs.realpathSync(process.execPath)
      ? process.argv0
      : process.execPath;
  const args = [node, cli, agent, ctx.configDir, ctx.home];
  const command = args.map(quote).join(' ');
  const hook = { type: 'command', command, timeout: 5 };
  switch (agent) {
    case 'codex':
    case 'claude':
      return {
        file: path.join(base, agent === 'codex' ? 'hooks.json' : 'settings.json'),
        group: 'hooks',
        event: 'UserPromptSubmit',
        value: { hooks: [hook] },
      };
    case 'cursor':
      return {
        file: path.join(ctx.home, '.cursor/hooks.json'),
        group: 'hooks',
        event: 'beforeSubmitPrompt',
        value: { command },
      };
    case 'antigravity':
      return {
        file: path.join(base, 'config/hooks.json'),
        group: 'agent-memory',
        event: 'PreInvocation',
        value: hook,
      };
    case 'opencode':
      return {
        file: path.join(base, 'plugins/agent-memory.js'),
        value: `// Managed by HiveMind Memory
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
export default { id: 'agent-memory', async setup(ctx) {
  const hints = new Map();
  await ctx.session.hook('context', event => {
    if (process.env.AGENT_DISPATCHER_WORKER === '1') return;
    const message = event.messages.findLast(m => m.role === 'user');
    if (message?.role !== 'user') return;
    const prompt = typeof message.content === 'string' ? message.content : message.content?.filter(p => p.type === 'text').map(p => p.text).join(' ');
    if (!prompt || prompt.length > 4000) return;
    try {
      // OpenCode rebuilds the system context after every tool result.
      const key = createHash('sha256').update(JSON.stringify([event.sessionID, prompt])).digest('hex');
      const previous = hints.get(key);
      if (previous && Date.now() - previous.at < 60000) {
        if (previous.text && !event.system.some(p => p.text === previous.text)) event.system.push({type:'text',text:previous.text});
        return;
      }
      const info = JSON.parse(execFileSync(${JSON.stringify(node)}, ${JSON.stringify(args.slice(1))}, {
        input: JSON.stringify({prompt}), encoding:'utf8', timeout: 4000, stdio:['pipe','pipe','ignore']
      }));
      if (hints.size >= 32) hints.delete(hints.keys().next().value);
      hints.set(key,{text:info.context,at:Date.now()});
      if (info.context && !event.system.some(p => p.text === info.context)) event.system.push({type:'text', text:info.context});
    } catch { /* Memory is optional. */ }
  });
} };
`,
      };
  }
}

// Use the setup transaction, including any pending Claude permission change.
export function planHooks(ctx, state, changes, remove = false) {
  const installed = {};
  for (const agent of state.agents) {
    const item = spec(ctx, agent);
    if (!item) continue;
    const { file, group, event, value } = item;
    const old = state.hooks?.[agent];
    if (remove && !old) continue;
    noLink(file);
    const pending = changes.find((c) => c.path === file);
    const before = pending ? pending.after : read(file);
    let after;
    if (!event) {
      if (before !== null && before !== old?.value)
        throw new Error(
          'OpenCode memory plugin already exists or was edited. Keep a copy and resolve the conflict first.',
        );
      after = remove ? null : value;
    } else {
      if (before === null && remove) continue;
      const data = JSON.parse(before ?? '{}');
      if (!object(data) || (group in data && !object(data[group])))
        throw new Error('Invalid hook configuration: ' + file);
      const section = (data[group] ??= {});
      const entries = section[event] ?? [];
      if (!Array.isArray(entries)) throw new Error('Invalid hook array: ' + file);
      const index = old ? entries.findIndex((x) => same(x, old.value)) : -1;
      if (old && index < 0) throw new Error('Managed hook missing or edited: ' + file);
      if (remove) {
        entries.splice(index, 1);
        if (!entries.length && !old.hadEvent) delete section[event];
        if (!Object.keys(section).length && !old.hadGroup) delete data[group];
        if (agent === 'cursor' && old.addedVersion && data.version === 1 && !data.hooks) delete data.version;
        after = !Object.keys(data).length && old.created ? null : JSON.stringify(data, null, 2) + '\n';
      } else {
        if (!old && entries.some((x) => same(x, value))) throw new Error('Unmanaged HiveMind Memory hook: ' + file);
        const original = JSON.parse(before ?? '{}');
        installed[agent] = {
          ...(old ?? {
            created: before === null,
            hadGroup: group in original,
            hadEvent: event in (original[group] ?? {}),
            addedVersion: agent === 'cursor' && !('version' in data),
          }),
          value,
        };
        if (agent === 'cursor') data.version ??= 1;
        section[event] = entries;
        if (old) entries[index] = value;
        else entries.push(value);
        after = same(original, data) ? before : JSON.stringify(data, null, 2) + '\n';
      }
    }
    if (!event && !remove) installed[agent] = { value };
    if (before === after) continue;
    if (pending) pending.after = after;
    else
      changes.push({
        path: file,
        before,
        after,
        kind: 'hook',
        mode: before === null ? 0o600 : fs.statSync(file).mode & 0o777,
      });
  }
  return installed;
}

export function hooksPresent(ctx, state, agent) {
  try {
    const { file, group, event } = spec(ctx, agent);
    noLink(file);
    const data = read(file);
    const value = state.hooks[agent].value;
    return event ? JSON.parse(data)?.[group]?.[event]?.some((x) => same(x, value)) === true : data === value;
  } catch {
    return false;
  }
}
