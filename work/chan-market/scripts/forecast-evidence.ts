import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export function sha256(value:Buffer):string {
  return createHash('sha256').update(value).digest('hex');
}

export async function readEvidenceJson(path:string) {
  const raw=await readFile(path);
  return {json:JSON.parse(raw.toString('utf8')),sha256:sha256(raw)};
}

/** 显式 CLI 参数优先。环境变量指向冻结证据目录。 */
export function evidencePath(path:string|undefined,file:string):string|undefined {
  const root=process.env.TREND_WORKBENCH_EVIDENCE_ROOT;
  return path!==undefined?resolve(path):root?resolve(root,file):undefined;
}

export function manifestSamples(raw:unknown):{name:string;inputPath:string}[] {
  if(!raw||typeof raw!=='object'||!('samples' in raw)||!Array.isArray(raw.samples)||!raw.samples.length)
    throw new Error('Expected a nonempty manifest samples array.');
  const names=new Set<string>();
  return raw.samples.map(sample=>{
    if(typeof sample?.name!=='string'||!/^[a-zA-Z0-9._-]+$/.test(sample.name)
      ||typeof sample.inputPath!=='string'||!sample.inputPath||names.has(sample.name))
      throw new Error('Manifest samples require unique simple names and input paths.');
    names.add(sample.name);
    return {name:sample.name,inputPath:sample.inputPath};
  });
}
