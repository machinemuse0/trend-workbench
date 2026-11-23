import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import {
  enforceSinglePosition, freezeValidationForecast, replayValidationForecast, simulateFrozenForecast,
  validationClosedBars, type ForecastValidationInput, type ForecastValidationOutcome,
  type FrozenForecastObservation, type validateForecast,
} from '../lib/forecast-validation.ts';
import type { MarketData } from '../lib/market-types';
import { evidencePath, manifestSamples, readEvidenceJson, sha256 } from './forecast-evidence.ts';

type Report=ReturnType<typeof validateForecast> & {
  engine?:string;exit?:string;provenance:{inputSha256:string};engineSha256:Record<string,string>;
};
type HashRegistry={
  manifest:{path:string;sha256:string};
  inputs:Record<string,string>;
  baseline_reports:Record<string,string>;
};
type AblationRow={
  id:string;baseline:ForecastValidationOutcome;candidate:ForecastValidationOutcome;
  baselineSingle:ForecastValidationOutcome;candidateSingle:ForecastValidationOutcome;
};

async function readRegistry(path:string):Promise<HashRegistry> {
  const raw=await readFile(path,'utf8');
  const blocks=[...raw.matchAll(/^```json\r?\n([\s\S]*?)^```\s*$/gm)];
  const registries=blocks.map(block=>JSON.parse(block[1])).filter(value=>value?.manifest&&value?.inputs&&value?.baseline_reports);
  assert.equal(registries.length,1,'Expected exactly one evidence hash registry in the contract.');
  return registries[0];
}

function checkHash(actual:string,expected:string,label:string) {
  assert.match(expected,/^[a-f0-9]{64}$/,`Missing or invalid SHA-256 for ${label}`);
  assert.equal(actual,expected,`SHA-256 mismatch for ${label}`);
}

function byId<T extends {id:string}>(records:readonly T[],label:string):Map<string,T> {
  assert.ok(Array.isArray(records),`Missing ${label} rows`);
  const rows=new Map(records.map((row:T)=>[row.id,row]));
  assert.equal(rows.size,records.length,`Duplicate IDs in ${label}`);
  return rows;
}

/** 用发布前缀独立复算审批公式，避开候选的前置失效价实现。 */
function expectedPreTrigger(o:FrozenForecastObservation,primary:MarketData,input:ForecastValidationInput):number {
  const {forecast,analysis,prefix}=replayValidationForecast(primary,input,o.publicationIndex);
  const legacy=freezeValidationForecast(forecast,o.publicationIndex,o.window,analysis.ruleVersion);
  assert.deepStrictEqual(legacy?.forecast,o.forecast,`Legacy publication does not match the saved prefix for ${o.id}`);
  const last=prefix.at(-1)!.close,vol=forecast.buffer!;
  const recent=prefix.slice(-8);
  if(o.forecast.kind==='breakout') {
    const low=forecast.support?.estimated===false?forecast.support.price:Math.min(...recent.map(row=>row.low));
    const raw=Math.min(low,last)-.35*vol;
    return Math.min(last-.35*vol,Math.max(last-2.5*vol,raw));
  }
  const high=forecast.resistance?.estimated===false?forecast.resistance.price:Math.max(...recent.map(row=>row.high));
  const raw=Math.max(high,last)+.35*vol;
  return Math.min(last+2.5*vol,Math.max(last+.35*vol,raw));
}

export function classifyAblation(remaining:number,confirmed:number):'EFFECTIVE'|'PARTIAL'|'NO_EFFECT' {
  if(confirmed===0)return 'NO_EFFECT';
  return remaining<=88&&confirmed>=5?'EFFECTIVE':'PARTIAL';
}

function cohortCounts(rows:AblationRow[],independent:'baseline'|'candidate',single:'baselineSingle'|'candidateSingle') {
  const counts:Record<string,number>={};
  for(const row of rows) {
    const status=row[independent].status;
    counts[status]=(counts[status]??0)+1;
  }
  return {statuses:counts,confirmed:rows.filter(row=>row[independent].conditionAt!==undefined).length,
    independentEntries:rows.filter(row=>row[independent].entryAt!==undefined).length,
    independentCompleted:rows.filter(row=>row[independent].status==='closed').length,
    ambiguousConfirmations:counts['ambiguous-confirmation']??0,
    independentAmbiguousStopFirst:rows.filter(row=>row[independent].exitReason==='ambiguous-stop-first').length,
    singlePositionEntries:rows.filter(row=>row[single].entryAt!==undefined).length,
    singlePositionCompleted:rows.filter(row=>row[single].status==='closed').length,
    singlePositionAmbiguousStopFirst:rows.filter(row=>row[single].exitReason==='ambiguous-stop-first').length};
}

export async function runCompareForecastReportsCli(args:string[]) {
  const {values}=parseArgs({args,options:{
    'saved-baseline-dir':{type:'string'},'rerun-baseline-dir':{type:'string'},'candidate-dir':{type:'string'},
    manifest:{type:'string'},'expected-hashes':{type:'string'},'assert-phase1a':{type:'boolean'},out:{type:'string'},
  }});
  const savedDir=evidencePath(values['saved-baseline-dir'],'.');
  const manifestPath=evidencePath(values.manifest,'inputs/manifest.json');
  const registryPath=evidencePath(values['expected-hashes'],'00-contract.md');
  const rerunDir=values['rerun-baseline-dir'],candidateDir=values['candidate-dir'],out=values.out;
  if(!values['assert-phase1a']||!savedDir||!manifestPath||!registryPath||!rerunDir||!candidateDir||!out)
    throw new Error('Use --assert-phase1a with --saved-baseline-dir, --rerun-baseline-dir, --candidate-dir, --manifest, --expected-hashes and --out.');

  const registry=await readRegistry(registryPath),manifest=await readEvidenceJson(manifestPath);
  checkHash(manifest.sha256,registry.manifest.sha256,'manifest');
  const samples=manifestSamples(manifest.json);
  assert.equal(samples.length,8,'Expected eight evidence series.');
  assert.equal(Object.keys(registry.inputs).length,8,'Expected eight pinned inputs.');
  assert.equal(Object.keys(registry.baseline_reports).length,8,'Expected eight pinned reports.');
  assert.deepStrictEqual(samples.map(sample=>sample.inputPath).sort(),Object.keys(registry.inputs).sort(),'Pinned input set changed');
  assert.deepStrictEqual(samples.map(sample=>`${sample.name}.report.json`).sort(),
    Object.keys(registry.baseline_reports).sort(),'Pinned baseline report set changed');

  const counts={evidenceHashes:1,observations:0,baselineCompleted:0,identityOutcomes:0,breakoutChecks:0,retestUnchanged:0,
    retestInvalidated:0};
  const cohort:AblationRow[]=[];
  const singlePositionDelta:{id:string;baseline:ForecastValidationOutcome;candidate:ForecastValidationOutcome}[]=[];
  for(const sample of samples) {
    const name=`${sample.name}.report.json`;
    const [inputFile,savedFile,rerunFile,candidateFile]=await Promise.all([
      readEvidenceJson(resolve(dirname(manifestPath),sample.inputPath)),readEvidenceJson(resolve(savedDir,name)),
      readEvidenceJson(resolve(rerunDir,name)),readEvidenceJson(resolve(candidateDir,name)),
    ]);
    checkHash(inputFile.sha256,registry.inputs[sample.inputPath],sample.inputPath);
    checkHash(savedFile.sha256,registry.baseline_reports[name],name);
    counts.evidenceHashes+=2;
    const saved:Report=savedFile.json,rerun:Report=rerunFile.json,candidate:Report=candidateFile.json;
    for(const report of [saved,rerun,candidate])checkHash(report.provenance.inputSha256,inputFile.sha256,`${name} input provenance`);
    assert.equal(rerun.engine,'v2.1',name);
    assert.equal(candidate.engine,'v2.1-twostage',name);
    assert.equal(rerun.exit,'hold-to-t2',name);
    assert.equal(candidate.exit,rerun.exit,name);
    assert.deepStrictEqual(candidate.engineSha256,rerun.engineSha256,`${name} candidate and rerun source hashes differ`);
    assert.deepStrictEqual(rerun.data,saved.data,name);
    assert.deepStrictEqual(candidate.data,saved.data,name);
    assert.deepStrictEqual(rerun.method,saved.method,name);
    assert.deepStrictEqual(candidate.method,saved.method,name);
    assert.deepStrictEqual(rerun.baseline,saved.baseline,`${name} saved baseline aggregate changed`);
    assert.deepStrictEqual(rerun.shadow,saved.shadow,`${name} saved shadow aggregate changed`);
    assert.equal(rerun.windows.length,saved.windows.length,name);
    assert.equal(candidate.windows.length,saved.windows.length,name);

    const input:ForecastValidationInput=inputFile.json.primary?inputFile.json:{primary:inputFile.json};
    const primary={...input.primary,candles:validationClosedBars(input.primary)};
    for(const [index,old] of saved.windows.entries()) {
      const base=rerun.windows[index],next=candidate.windows[index],label=`${name} fold ${old.number}`;
      const {independentCandidateOutcomes:_,...baselineWindow}=base;
      assert.deepStrictEqual(baselineWindow,old,`${label} saved baseline replay diverged`);
      for(const field of ['number','startIndex','endIndex','startTime','endTime','coverage'] as const)
        assert.deepStrictEqual(next[field],old[field],`${label} changed ${field}`);

      const expected=byId(old.observations,label);
      const baselineIndependent=byId(base.independentCandidateOutcomes,`${label} baseline independent`);
      const candidateIndependent=byId(next.independentCandidateOutcomes,`${label} candidate independent`);
      const baselineSingle=byId(base.baselineOutcomes,`${label} baseline single position`);
      const candidateSingle=byId(next.baselineOutcomes,`${label} candidate single position`);
      assert.deepStrictEqual(next.baselineOutcomes,enforceSinglePosition(next.independentCandidateOutcomes),`${label} candidate single-position replay diverged`);
      for(const rows of [byId(next.observations,`${label} candidate observations`),baselineIndependent,candidateIndependent,baselineSingle,candidateSingle])
        assert.deepStrictEqual(new Set(rows.keys()),new Set(expected.keys()),`${label} observation ID set changed`);

      for(const change of next.observations) {
        const id=change.id,observation=expected.get(id)!;
        const {preTriggerInvalidation,...forecast}=change.forecast;
        assert.deepStrictEqual({...change,forecast},observation,`${id} frozen observation changed`);
        counts.observations++;
        const baseOutcome=baselineIndependent.get(id)!,candidateOutcome=candidateIndependent.get(id)!;
        const baseSingle=baselineSingle.get(id)!,nextSingle=candidateSingle.get(id)!;
        if(baseSingle.status==='closed')counts.baselineCompleted++;
        const identity={...observation,forecast:{...observation.forecast,preTriggerInvalidation:forecast.invalidationPrice}};
        assert.deepStrictEqual(simulateFrozenForecast(identity,primary,rerun.method.costs,old.endIndex,{twoStage:true}),
          baseOutcome,`${id} equal-price degeneration changed an independent outcome`);
        counts.identityOutcomes++;
        const isBreak=forecast.kind==='breakout'||forecast.kind==='breakdown';
        if(isBreak) {
          const expectedPrice=expectedPreTrigger(observation,primary,input);
          assert.equal(preTriggerInvalidation,expectedPrice,`${id} candidate pre-trigger invalidation differs from independent calculation`);
          assert.notEqual(preTriggerInvalidation,forecast.invalidationPrice,`${id} candidate copied the legacy stop`);
          assert.deepStrictEqual(simulateFrozenForecast(change,primary,rerun.method.costs,old.endIndex,{twoStage:true}),
            candidateOutcome,`${id} candidate did not use the two-stage simulator`);
          counts.breakoutChecks++;
          if(baseOutcome.status==='invalidated-before-entry')
            cohort.push({id,baseline:baseOutcome,candidate:candidateOutcome,baselineSingle:baseSingle,candidateSingle:nextSingle});
        } else {
          assert.equal(preTriggerInvalidation,forecast.invalidationPrice,`${id} retest pre-trigger invalidation changed`);
          assert.deepStrictEqual(candidateOutcome,baseOutcome,`${id} independent retest outcome drifted`);
          counts.retestUnchanged++;
          if(baseOutcome.status==='invalidated-before-entry')counts.retestInvalidated++;
        }
        if(isDeepStrictEqual(baseOutcome,candidateOutcome)&&!isDeepStrictEqual(baseSingle,nextSingle))
          singlePositionDelta.push({id,baseline:baseSingle,candidate:nextSingle});
      }
    }
  }

  assert.deepStrictEqual(counts,{evidenceHashes:17,observations:3350,baselineCompleted:101,identityOutcomes:3350,
    breakoutChecks:212,retestUnchanged:3138,retestInvalidated:518},'Phase 1a frozen evidence counts changed');
  assert.equal(cohort.length,176,'Frozen breakout/breakdown cohort changed');
  const baseline=cohortCounts(cohort,'baseline','baselineSingle'),candidate=cohortCounts(cohort,'candidate','candidateSingle');
  const remaining=candidate.statuses['invalidated-before-entry']??0;
  const result={counts,ablationVerdict:classifyAblation(remaining,candidate.confirmed),
    ablationCohort:{size:cohort.length,baseline,candidate,rows:cohort},singlePositionDelta};
  const output=resolve(out);
  await mkdir(dirname(output),{recursive:true});
  await writeFile(output,JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify({output,counts,ablationVerdict:result.ablationVerdict,baseline,candidate,
    indirectSinglePositionChanges:singlePositionDelta.length}));
  return result;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
  runCompareForecastReportsCli(process.argv.slice(2)).catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=1;});
