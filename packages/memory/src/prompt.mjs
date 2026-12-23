import { load } from './core.mjs';
import { findSecret } from './notebook.mjs';
import { hookContext } from './hook-context.mjs';

async function capture(ctx, text) {
  const { createMemoryTools } = await import('./mcp.mjs');
  const tool = createMemoryTools(ctx, { allowWrite: true }).memory_remember;
  const lesson = {
    title: text.slice(0, 90),
    scope: 'User preference',
    status: 'user-stated',
    symptom: 'Preference for future work',
    cause: 'Explicit user request',
    fix: text,
    evidence: 'User statement, not independently verified.',
    source: 'Remember: prompt',
  };
  const preview = await tool.run(tool.inputSchema.parse({ lesson }));
  if (preview.overlaps?.some((item) => item.overlap >= 0.8) || preview.candidates.length || preview.partial)
    return 'Automatic capture deferred. Review related notes with memory_remember before saving.';
  const result = await tool.run({ review_id: preview.review_id, decision: 'save_new' });
  return result.saved
    ? 'HiveMind Memory saved this user-stated preference in ' + result.path + '. Do not save it again.'
    : 'HiveMind Memory found an existing note.';
}

export async function onPrompt(ctx, agent, input) {
  const empty = agent === 'cursor' ? { continue: true } : {};
  if (ctx.env.AGENT_DISPATCHER_WORKER === '1') return empty;
  const state = load(ctx);
  if (!state?.hooks?.[agent]) return empty;
  if (agent === 'antigravity' && input.invocationNum !== 0) return empty;
  const prompt = agent === 'antigravity' ? input.lastUserInput : input.prompt;
  if (typeof prompt !== 'string' || prompt.length > 20000 || findSecret(prompt)) return empty;
  const request = /^remember:[ \t]+([^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{3,360})$/iu.exec(prompt.trim());
  if (
    request &&
    /\b(?:passwords?|passphrases?|tokens?|credentials?|secrets?|api[ _-]?keys?|private[ _-]?keys?|recovery codes?|PIN|SSN)\b/iu.test(
      prompt,
    )
  )
    return empty;
  let context = '';
  // Only direct user prompt events may capture. Model request/context events are read-only.
  if (state.hookCapture && request && ['codex', 'claude', 'cursor'].includes(agent)) {
    try {
      context = await capture(ctx, request[1].trim());
    } catch {
      context = 'HiveMind Memory could not confirm capture. Check memory before retrying.';
    }
  } else if (agent !== 'cursor') context = hookContext(ctx, prompt);
  if (
    !request &&
    agent !== 'cursor' &&
    /\b(?:regression|root cause|correction|you misunderstood|I corrected|repeated failures?)\b/iu.test(prompt)
  )
    context +=
      (context ? '\n' : '') +
      'If you verify a reusable fix or receive an explicit correction, preview it with memory_remember and check duplicates before saving. Skip routine status and secrets.';
  if (!context || agent === 'cursor') return empty;
  if (agent === 'opencode') return { context };
  if (agent === 'antigravity') return { injectSteps: [{ systemMessage: { systemMessage: context } }] };
  return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context } };
}
