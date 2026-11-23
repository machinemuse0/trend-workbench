import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,unlink,rmdir,mkdir,rm} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runForecastValidationCli} from '../scripts/validate-forecast.ts';
import type {MarketData} from '../lib/market-types';
import type {ForecastValidationOutcome,FrozenForecastObservation} from '../lib/forecast-validation';
import {classifyAblation} from '../scripts/compare-forecast-reports.ts';
import {syntheticDaily} from './synthetic-daily.ts';

test('CLI saves a reproducible source-hashed current-model report without inventing results for short history',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'forecast-validation-')),input=join(dir,'input.json'),output=join(dir,'report.json');
  const start=Date.UTC(2025,0,1)/1000;
  const primary:MarketData={instrument:{id:'crypto:X',market:'crypto',symbol:'XUSDT',name:'Fixture',exchange:'Fixture',currency:'USDT'},interval:'1h',source:'fixture',adjustment:'不复权',asOf:new Date((start+70*3600)*1000).toISOString(),delayNotice:'test fixture only',warnings:[],availableIntervals:['1h'],candles:Array.from({length:70},(_,i)=>({time:start+i*3600,open:100,high:101,low:99,close:100,volume:100,closed:true}))};
  try {
    await writeFile(input,JSON.stringify({primary}));await runForecastValidationCli([input,output]);
    const report=JSON.parse(await readFile(output,'utf8'));
    assert.equal(report.status,'insufficient-history');assert.equal(report.baseline.completed,0);assert.equal(report.baseline.meanNetReturnPct,null);
    assert.equal(report.method.model,'current buildForecast; legacy tradePlans disabled');assert.equal(report.evidenceSufficient,false);
    assert.match(report.provenance.inputSha256,/^[a-f0-9]{64}$/);assert.match(report.engineSha256['lib/forecast.ts'],/^[a-f0-9]{64}$/);
    assert.equal(report.method.minimumCompleted,30);assert.equal(report.method.costs.feeBps,5);
  }finally {
    await Promise.all([input,output].map(p=>unlink(p).catch(()=>{})));await rmdir(dir);
  }
});

test('CLI 固定行情分叉，旧版提前失效而两段版确认、成交并从 T2 退出',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'forecast-ablation-'));
  const script=fileURLToPath(new URL('../scripts/validate-forecast.ts',import.meta.url));
  try {
    const original=syntheticDaily(198);
    // 缩放固定前缀，使第一条参与评估的多头突破分别使用 99 和 95。
    const baselineStop=1078.8657192744404,preTriggerStop=1052.1878573618667;
    const price=(n:number)=>99+4/(baselineStop-preTriggerStop)*(n-baselineStop);
    const candles=original.map(b=>({...b,open:price(b.open),high:price(b.high),low:price(b.low),close:price(b.close)}));
    candles[80]={...candles[80],open:98.73,high:99,low:97,close:98.73};
    candles[81]={...candles[81],open:98.73,high:100.1,low:98.7,close:100};
    candles[82]={...candles[82],open:100,high:105,low:99.8,close:102};
    const primary:MarketData={candles,interval:'1d',source:'Binance',adjustment:'不复权',
      instrument:{id:'crypto:X',market:'crypto',symbol:'X',name:'Fixture',exchange:'Binance',currency:'USDT'},
      asOf:new Date((candles.at(-1)!.time+86400)*1000).toISOString(),delayNotice:'',warnings:[],availableIntervals:['1d']};
    const inputs=join(directory,'inputs');
    await mkdir(inputs);
    const manifest=join(inputs,'manifest.json');
    await writeFile(manifest,JSON.stringify({samples:[{name:'fixed',inputPath:'fixed.json'}]}));
    await writeFile(join(inputs,'fixed.json'),JSON.stringify({primary}));

    const run=async(engine:string,root:string,manifestArg:string[])=>{
      const out=join(directory,engine);
      const result=spawnSync(process.execPath,['--experimental-strip-types',script,'--engine',engine,
        '--exit','hold-to-t2',...manifestArg,'--out-dir',out],{encoding:'utf8',
        env:{...process.env,TREND_WORKBENCH_EVIDENCE_ROOT:root}});
      assert.equal(result.status,0,result.stderr);
      const report=JSON.parse(await readFile(join(out,'fixed.report.json'),'utf8'));
      const window=report.windows[0],o=window.observations[0] as FrozenForecastObservation;
      assert.equal(o.publicationIndex,79);
      assert.equal(o.forecast.kind,'breakout');
      const outcome=window.independentCandidateOutcomes.find((r:ForecastValidationOutcome)=>r.id===o.id) as ForecastValidationOutcome;
      const single=window.baselineOutcomes.find((r:ForecastValidationOutcome)=>r.id===o.id) as ForecastValidationOutcome;
      return {o,outcome,single};
    };
    // 显式 manifest 优先。省略参数时，使用冻结证据目录下的 inputs/manifest.json。
    const legacy=await run('v2.1',join(directory,'unused'),['--manifest',manifest]);
    const split=await run('v2.1-twostage',directory,[]);
    assert.ok(Math.abs(legacy.o.forecast.invalidationPrice-99)<1e-10);
    assert.ok(Math.abs(split.o.forecast.preTriggerInvalidation!-95)<1e-10);
    assert.equal(legacy.outcome.status,'invalidated-before-entry');
    assert.equal(split.outcome.conditionIndex,81);
    assert.equal(split.outcome.entryIndex,82);
    assert.equal(split.outcome.exitReason,'target2');
    assert.equal(split.outcome.status,'closed');
    assert.equal(split.single.status,'closed');
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
});
test('消融裁决覆盖 88 条残留／5 条确认的门槛和零确认',()=>{
  assert.equal(classifyAblation(88,4),'PARTIAL');
  assert.equal(classifyAblation(88,5),'EFFECTIVE');
  assert.equal(classifyAblation(89,5),'PARTIAL');
  assert.equal(classifyAblation(70,0),'NO_EFFECT');
});
