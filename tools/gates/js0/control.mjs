// Frozen driver/control: identical core inputs in the supported Node runtime.
import {run} from './core.mjs';
import {readFile,writeFile} from 'node:fs/promises';
const root=new URL('./',import.meta.url);
const result=await run(JSON.parse(await readFile(new URL('dist/inputs.json',root),'utf8')));
await writeFile(new URL('evidence/control-result.json',root),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({status:result.status,files:result.files.map(f=>({file:f.file,passed:f.passed,total:f.total,failures:f.cases.filter(c=>c.status!=='pass').map(c=>({name:c.name,error:c.error}))}))}));
if(result.status!=='pass')process.exitCode=1;
