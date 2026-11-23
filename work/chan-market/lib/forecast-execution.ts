import type { MarketForecast, ReadyForecastSide } from './forecast-types';

export type ForecastExecutionPolicy = 'v2-legacy'|'v3-causal';

/** 未保存执行策略的旧记录沿用原始报价基线。 */
export function forecastExecutionBaseline(forecast:MarketForecast) {
  const executionPolicy=forecast.executionPolicy??'v2-legacy';
  const causal=executionPolicy==='v3-causal';
  return {executionPolicy,baselineBarTime:causal?forecast.lastClosedTime:forecast.referenceTime,
    baselineClose:causal?forecast.lastClosedPrice:forecast.referencePrice};
}

export function watchingInvalidationPrice(side:ReadyForecastSide,twoStage:boolean):number {
  if(!twoStage)return side.invalidationPrice;
  const price=side.preTriggerInvalidation;
  if(price===undefined||!Number.isFinite(price)||price<=0)throw new Error('Invalid pre-trigger invalidation price.');
  return price;
}
