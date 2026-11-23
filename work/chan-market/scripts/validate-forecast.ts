import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { validateForecast, type ForecastValidationEngine, type ForecastValidationInput } from '../lib/forecast-validation.ts';
import { evidencePath, manifestSamples, readEvidenceJson, sha256 } from './forecast-evidence.ts';

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const defaultOutput=resolve(repo,'../../outputs/forecast-validation');
const engineFiles=['lib/chan.ts','lib/market-types.ts','lib/trade-plans.ts','lib/forecast.ts','lib/forecast-v2.ts','lib/forecast-input.ts','lib/forecast-execution.ts','lib/forecast-two-stage.ts','lib/forecast-types.ts','lib/market-regime.ts','lib/confluence.ts','lib/confluence-types.ts','lib/timeframe-context.ts','lib/forecast-journal.ts','lib/forecast-audit.ts','lib/higher-from-primary.ts','lib/equity-four-hour.ts','lib/forecast-validation.ts','scripts/forecast-evidence.ts','scripts/validate-forecast.ts'];
async function engineHashes(){
  return Object.fromEntries(await Promise.all(engineFiles.map(async path=>[path,sha256(await readFile(resolve(repo,path)))])));
}

export async function runForecastValidationCli(args:string[]):Promise<unknown> {
  const {values,positionals}=parseArgs({args,allowPositionals:true,options:{
    engine:{type:'string'},exit:{type:'string'},manifest:{type:'string'},'out-dir':{type:'string'},
  }});
  const [inputArg,outputArg]=positionals;
  const manifest=evidencePath(values.manifest,'inputs/manifest.json');
  if(positionals.length>2||inputArg&&(values.manifest!==undefined||values['out-dir']!==undefined)||!inputArg&&!manifest)
    throw new Error('Usage: validate-forecast.ts INPUT.json REPORT.json or --engine v2.1|v2.1-twostage --exit hold-to-t2 --manifest MANIFEST.json --out-dir DIRECTORY');
  const engine=values.engine??'v2.1';
  if(engine!=='v2.1'&&engine!=='v2.1-twostage')throw new Error(`Unsupported engine: ${engine}`);
  if(values.exit!==undefined&&values.exit!=='hold-to-t2')throw new Error(`Unsupported exit: ${values.exit}`);
  const path=inputArg?resolve(inputArg):manifest!;
  const source=await readEvidenceJson(path);
  const before=await engineHashes();

  async function writeReport(sample:Awaited<ReturnType<typeof readEvidenceJson>>,output:string,engine:ForecastValidationEngine) {
    const input:ForecastValidationInput=sample.json.primary?sample.json:{primary:sample.json};
    const report=validateForecast(input,engine);
    const after=await engineHashes();
    if(JSON.stringify(before)!==JSON.stringify(after))throw new Error('Source changed during validation. Re-run.');
    const result={...report,engine,exit:'hold-to-t2',provenance:{inputSha256:sample.sha256},engineSha256:before};
    await mkdir(dirname(output),{recursive:true});
    await writeFile(output,JSON.stringify(result,null,2));
    console.log(JSON.stringify({output,engine,baseline:report.baseline,shadow:report.shadow,windows:report.windows.length}));
    return result;
  }

  if(!inputArg||Array.isArray(source.json.samples)) {
    const directory=resolve(values['out-dir']??outputArg??defaultOutput);
    const results=[];
    for(const sample of manifestSamples(source.json)) {
      const input=await readEvidenceJson(resolve(dirname(path),sample.inputPath));
      results.push(await writeReport(input,resolve(directory,`${sample.name}.report.json`),engine));
    }
    return results;
  }
  return writeReport(source,resolve(outputArg??`${path}.forecast-report.json`),engine);
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
  runForecastValidationCli(process.argv.slice(2)).catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=1;});
