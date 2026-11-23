import { readHigherSnapshot } from './confluence.ts';
import type { ConfluenceContext, HigherConfluenceStatus } from './confluence-types';
import { SAME_SOURCE_AGGREGATION } from './higher-from-primary.ts';
import { candleAvailableAt } from './timeframe-context.ts';
import type { Candle, Interval } from './market-types';
import type { ForecastContext } from './forecast-types';

export interface ForecastSnapshotOptions {
  penMode:'new'|'old';
  higher?:ConfluenceContext['higher'];
  /** 时间戳使用 Unix 秒。 */
  receivedAt?:number;
  publishedAt?:number;
}
export interface ForecastAuditMeta {asOf:number;receivedAt:number|null;publishedAt:number|null}
export interface HigherParity {
  status:HigherConfluenceStatus;
  sourceKind:'supplied-feed'|'derived-from-primary'|'none'|'unavailable';
  interval:Interval|null;
  source:string|null;
  adjustment:string|null;
  count:number;
  firstTime:number|null;
  lastTime:number|null;
  higherAsOf:number|null;
  fingerprint:string|null;
}
export interface ForecastInputParityKey extends Omit<ForecastContext,'asOf'> {
  penMode:ForecastSnapshotOptions['penMode'];
  structureAsOf:number|null;
  primaryClosedFingerprint:string;
  higherParity:HigherParity;
}

export function canonicalCandleFingerprint(closedBars:readonly Candle[]):string {
  let hash=0xcbf29ce484222325n;
  for(const b of closedBars) {
    if(b.closed===false)continue;
    const row=JSON.stringify([b.time,b.open,b.high,b.low,b.close,b.volume,b.closed??null,b.takerBuyShare??null])+'\n';
    for(let i=0;i<row.length;i++)hash=BigInt.asUintN(64,(hash^BigInt(row.charCodeAt(i)))*0x100000001b3n);
  }
  return `fnv1a64:${hash.toString(16).padStart(16,'0')}`;
}

export function canonicalForecastInput(closed:Candle[],context:ForecastContext,options:ForecastSnapshotOptions) {
  const {market,symbol,interval,source,adjustment,asOf}=context;
  const last=closed.at(-1);
  const structureAsOf=last?candleAvailableAt(last,market,interval,source):null;
  const {summary,bars}=readHigherSnapshot({market,symbol,interval,source,adjustment,higher:options.higher},structureAsOf??0);
  const data=options.higher?.status==='ready'?options.higher.data:undefined;
  const sourceKind=!data ? summary.status==='none'?'none':'unavailable'
    : data.source.endsWith(SAME_SOURCE_AGGREGATION)?'derived-from-primary':'supplied-feed';
  const higherParity:HigherParity={status:summary.status,sourceKind,interval:summary.interval,
    source:data?.source??null,adjustment:data?.adjustment??null,count:bars.length,
    firstTime:bars[0]?.time??null,lastTime:bars.at(-1)?.time??null,higherAsOf:summary.asOf,
    fingerprint:bars.length?canonicalCandleFingerprint(bars):null};
  const parityKey:ForecastInputParityKey={market,symbol,interval,source,adjustment,penMode:options.penMode,
    structureAsOf,primaryClosedFingerprint:canonicalCandleFingerprint(closed),higherParity};
  const auditMeta:ForecastAuditMeta={asOf:asOf??structureAsOf??0,receivedAt:options.receivedAt??null,publishedAt:options.publishedAt??null};
  return {parityKey,auditMeta};
}
