import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { mutations } from './mutations.mjs';

const mutation = mutations.find(item => item.id === process.env.QA09C_MUTATION);
if (!mutation) throw new Error('A named QA09C_MUTATION is required');
const target = new URL(`../../../${mutation.target}`, import.meta.url).href;
let injected = false;
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== target) return loaded;
    if (injected) throw new Error(`Repeated injection: ${mutation.id}`);
    const source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');
    if (source.split(mutation.before).length !== 2) throw new Error(`Anchor must occur once: ${mutation.id}`);
    const changed = source.replace(mutation.before, mutation.after);
    const sha = text => createHash('sha256').update(text).digest('hex');
    console.error(`QA09C_MUTATION ${JSON.stringify({ id: mutation.id, target: mutation.target,
      originalSha256: sha(source), transformedSha256: sha(changed), replacements: 1 })}`);
    injected = true;
    return { ...loaded, source: changed };
  },
});
process.on('exit', () => {
  if (!injected) { console.error('Mutation target was never loaded'); process.exitCode = 1; }
});
