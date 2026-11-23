import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../lib/chan.ts';
import { ACTIVE_FORECAST_ENGINE, buildForecast } from '../lib/forecast.ts';
import { buildForecastV2 } from '../lib/forecast-v2.ts';
import { canonicalCandleFingerprint } from '../lib/forecast-input.ts';
import { buildChartForecast } from '../lib/market-context-loader.ts';
import { buildWatchForecast } from '../lib/watch-monitor.ts';
import { replayValidationForecast } from '../lib/forecast-validation.ts';
import { deriveHigherFromPrimary } from '../lib/higher-from-primary.ts';
import type { MarketForecast } from '../lib/forecast-types';
import type { MarketData } from '../lib/market-types';
import { syntheticDaily } from './synthetic-daily.ts';

const candles=syntheticDaily(160).map((bar,i)=>({...bar,time:1704067200+i*3600}));
const asOf=candles.at(-1)!.time+3600;
const primary:MarketData={candles,asOf:new Date(asOf*1000).toISOString(),interval:'1h',
  instrument:{id:'crypto:X',market:'crypto',symbol:'X',name:'Fixture',exchange:'Fixture',currency:'USDT'},
  source:'Binance',adjustment:'不复权',delayNotice:'',warnings:[],availableIntervals:['1h']};
const context={market:'crypto' as const,symbol:'X',interval:primary.interval,source:primary.source,adjustment:primary.adjustment};
const parent=deriveHigherFromPrimary(primary)!;
const derived={status:'ready' as const,interval:parent.interval,data:parent};
const raw=analyze(candles,{penMode:'new',skipCalibration:true,skipTradePlans:true,context:{...context,higher:derived}});
const frozen=(forecast:MarketForecast)=>{
  const {referencePrice,referenceTime,referenceClosed,noticeCodes,auditMeta,...fields}=forecast;
  return {...fields,noticeCodes:noticeCodes.filter(code=>code!=='live-reference')};
};
const chart=(bars=candles,higher=derived,cutoff=asOf)=>buildChartForecast(bars,raw,
  {data:primary,higher,receivedAt:(asOf+3)*1000},{penMode:'new',asOf:cutoff,engine:'v3-causal'});

test('主图、自选和回放使用相同已收盘快照，不同接收时刻得到相同冻结预判',()=>{
  const forecasts=[chart(),buildWatchForecast(primary,asOf,(asOf+9)*1000,'v3-causal').forecast,
    replayValidationForecast(primary,{primary},candles.length-1,{engine:'v3-causal',receivedAt:asOf+15}).forecast];
  for(const forecast of forecasts) {
    assert.equal(forecast.mode,'structure');
    assert.equal(forecast.parityKey?.higherParity.sourceKind,'derived-from-primary');
    assert.ok(forecast.parityKey?.higherParity.fingerprint);
    assert.deepEqual(frozen(forecast),frozen(forecasts[0]));
  }
  assert.deepEqual(forecasts.map(f=>f.auditMeta?.receivedAt),[asOf+3,asOf+9,asOf+15]);
  assert.equal(forecasts[2].auditMeta?.publishedAt,asOf);
});

test('同一尾时刻的高周期更正改写指纹，趋势反转改写周期评估',()=>{
  const higher=(sign:number)=>({...derived,data:{...parent,source:primary.source,
    candles:parent.candles.map((bar,i)=>{
      const close=100+sign*(i*.8+5*Math.sin(i/2));
      return {...bar,open:close,close,low:close-1,high:close+1};
    })}});
  const up=higher(1),correction=structuredClone(up);
  correction.data.candles[18].volume+=1;
  const a=chart(candles,up),b=chart(candles,correction),down=chart(candles,higher(-1));
  assert.equal(a.parityKey?.higherParity.sourceKind,'supplied-feed');
  assert.equal(a.parityKey?.higherParity.higherAsOf,b.parityKey?.higherParity.higherAsOf);
  assert.notEqual(a.parityKey?.higherParity.fingerprint,b.parityKey?.higherParity.fingerprint);
  assert.equal(a.timeframeAssessment?.status,'aligned');
  assert.equal(down.timeframeAssessment?.status,'countertrend');
  assert.equal(down.timeframeAssessment.higherDirection,'short');
});

test('主动买量改变主周期指纹，盘中报价和运行截止只改变展示与审计字段',()=>{
  const buyShare=(share:number)=>candles.map((bar,i)=>i===17?{...bar,takerBuyShare:share}:bar);
  assert.notEqual(chart(buyShare(.35)).parityKey?.primaryClosedFingerprint,chart(buyShare(.65)).parityKey?.primaryClosedFingerprint);
  const quote={...candles.at(-1)!,time:asOf,open:50,high:53,low:49,close:52,closed:false};
  assert.equal(canonicalCandleFingerprint([...candles,quote]),canonicalCandleFingerprint(candles));
  const before=chart(),live=chart([...candles,quote],derived,asOf+10);
  assert.deepEqual(frozen(live),frozen(before));
  assert.equal(live.auditMeta?.asOf,asOf+10);
  assert.equal(live.referencePrice,52);
  assert.equal(live.referenceClosed,false);
  assert.equal(live.lastClosedPrice,before.lastClosedPrice);
});

test('现网页面、自选和回放仍走冻结 v2.1，引擎继续使用盘中参考价',()=>{
  assert.equal(ACTIVE_FORECAST_ENGINE,'v2.1');
  const quote={...candles.at(-1)!,time:asOf,open:50,high:53,low:49,close:52,closed:false};
  const rows=[...candles,quote],snapshot={...primary,candles:rows,asOf:new Date((asOf+10)*1000).toISOString()};
  const cutoff=asOf+10;
  const expected=buildForecastV2(rows,raw,{...context,asOf:cutoff});
  const current=buildChartForecast(rows,raw,{data:snapshot,higher:derived,receivedAt:cutoff*1000},{penMode:'new',asOf:cutoff});
  assert.deepEqual(current,expected);
  assert.deepEqual(buildForecast(rows,raw,{...context,asOf:cutoff}),expected);
  assert.deepEqual(buildWatchForecast(snapshot,cutoff,cutoff*1000).forecast,expected);
  assert.equal(current.referencePrice,52);
  assert.equal(current.parityKey,undefined);
  assert.deepEqual(replayValidationForecast(primary,{primary},candles.length-1).forecast,
    buildForecastV2(candles,raw,{...context,asOf}));
});
