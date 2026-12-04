import { build } from 'esbuild';
import { mkdir,readFile,writeFile } from 'node:fs/promises';
import {createHash} from 'node:crypto';
const root=new URL('./',import.meta.url), dist=new URL('dist/',root);
await mkdir(dist,{recursive:true});
const result=await build({entryPoints:[new URL('core.mjs',root).pathname],bundle:true,format:'iife',globalName:'JS0',platform:'browser',target:'es2022',minify:true,legalComments:'eof',inject:[new URL('shims.mjs',root).pathname],define:{'process.env.NODE_ENV':'"production"','process.env':'{}',global:'globalThis'},write:false,metafile:true});
const code=result.outputFiles[0].contents;
const sha=value=>createHash('sha256').update(value).digest('hex');
await writeFile(new URL('core.js',dist),code);
const vectors=new URL('../../../packages/vectors/out/squads/',root);
const manifest=JSON.parse(await readFile(new URL('manifest.json',vectors),'utf8'));
const files=[];
for (const [name,entry] of Object.entries(manifest.files)) {
  const data=await readFile(new URL(name,vectors));
  if(sha(data)!==entry.sha256) throw Error(`Vector integrity mismatch: ${name}`);
  const parsed=JSON.parse(data);
  if(parsed.format!=='vectors-v1'||parsed.cases.length!==entry.cases) throw Error(`Vector count mismatch: ${name}`);
  files.push({name:`squads/${name}`,sha256:sha(data),cases:parsed.cases});
}
await writeFile(new URL('inputs.json',dist),JSON.stringify(files));
await writeFile(new URL('bundle.json',dist),JSON.stringify({bytes:code.length,sha256:sha(code),inputsSha256:sha(JSON.stringify(files)),vectorManifestSha256:sha(await readFile(new URL('manifest.json',vectors))),esbuildInputs:Object.keys(result.metafile.inputs)},null,2)+'\n');
console.log(JSON.stringify({bytes:code.length,sha256:sha(code),files:files.length,cases:files.reduce((n,f)=>n+f.cases.length,0)}));
