import { context } from '../src/core.mjs';
import { onPrompt } from '../src/prompt.mjs';

const [agent, configDir, home] = process.argv.slice(2);
let output = agent === 'cursor' ? { continue: true } : {};
try {
  let raw = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    raw += chunk;
    if (raw.length > 131072) throw new Error('Oversize hook input');
  }
  if (configDir) output = await onPrompt(context({ configDir, home }), agent, JSON.parse(raw));
} catch {
  /* Never echo prompts or interrupt the client on memory errors. */
}
console.log(JSON.stringify(output));
