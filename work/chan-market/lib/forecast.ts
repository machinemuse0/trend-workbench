import { analyze } from './chan.ts';
import { buildForecastV2, validForecastInputCandles } from './forecast-v2.ts';
import { canonicalForecastInput, type ForecastSnapshotOptions } from './forecast-input.ts';
import type { Analysis, Candle } from './market-types';
import type { ForecastContext, MarketForecast } from './forecast-types';

export { availableForecastCandles, buildForecastV2 as buildForecast, marketSnapshotCutoff,
  FORECAST_MODEL_VERSION, FORECAST_PARAMETER_VERSION } from './forecast-v2.ts';

export const ACTIVE_FORECAST_ENGINE = 'v2.1';
export type ForecastSnapshotEngine = typeof ACTIVE_FORECAST_ENGINE | 'v3-causal';

/** 主图、自选监测和离线回放共用的引擎入口。 */
export function buildSnapshotForecast(
  candles:Candle[], analysis:Analysis, context:ForecastContext, options:ForecastSnapshotOptions,
  engine:ForecastSnapshotEngine=ACTIVE_FORECAST_ENGINE,
):MarketForecast {
  if(engine==='v2.1')return buildForecastV2(candles,analysis,context);

  const eligible=validForecastInputCandles(candles,context);
  const closed=eligible.filter(c=>c.closed!==false);
  const {parityKey,auditMeta}=canonicalForecastInput(closed,context,options);
  const structuralContext={...context,asOf:parityKey.structureAsOf??0};
  const structuralAnalysis=analyze(closed,{penMode:options.penMode,skipCalibration:true,skipTradePlans:true,
    context:{...context,higher:options.higher}});
  const frozen=buildForecastV2(closed,structuralAnalysis,structuralContext);
  const last=eligible.at(-1);
  const quote=last?.closed===false?last:undefined;

  return {...frozen,modelVersion:'forecast-3.0-causal',executionPolicy:'v3-causal',parityKey,auditMeta,
    ...(quote?{referencePrice:quote.close,referenceTime:quote.time,referenceClosed:false,
      noticeCodes:[...frozen.noticeCodes,'live-reference' as const]}:{})};
}
