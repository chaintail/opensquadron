import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { mutations } from './mutations.mjs';

const mutation = mutations.find(item => item.id === process.env.QA09_MUTATION);
if (!mutation) throw new Error('A named QA09_MUTATION is required for the injection hook');
const target = new URL(`../../../${mutation.target}`, import.meta.url).href;
let injected = false;
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== target) return loaded;
    if (injected) throw new Error(`Repeated injection: ${mutation.id}`);
    const source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');
    if (source.split(mutation.before).length !== 2) throw new Error(`Mutation anchor must occur once: ${mutation.id}`);
    const changed = source.replace(mutation.before, mutation.after);
    const sha = value => createHash('sha256').update(value).digest('hex');
    process.stderr.write(`QA09_MUTATION ${JSON.stringify({ id: mutation.id, target: mutation.target,
      originalSha256: sha(source), transformedSha256: sha(changed), replacements: 1 })}\n`);
    injected = true;
    return { ...loaded, source: changed };
  },
});
process.on('exit', () => {
  if (!injected) { process.stderr.write('Mutation target was never loaded\n'); process.exitCode = 1; }
});
