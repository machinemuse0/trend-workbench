import type { Candle } from './market-types';
import type { MarketForecast, ReadyForecastSide } from './forecast-types';

/** 计算 Phase 1a 消融中唯一变动的前置失效价。 */
export function withPreTriggerInvalidation(
  side:ReadyForecastSide, forecast:MarketForecast, closed:readonly Candle[],
):ReadyForecastSide|null {
  if(side.kind==='pullback'||side.kind==='rebound')return {...side,preTriggerInvalidation:side.invalidationPrice};
  const price=forecast.lastClosedPrice,vol=forecast.buffer;
  if(price===null||vol===null||!Number.isFinite(vol)||vol<=0||!closed.length)return null;
  const recent=closed.slice(-8),inner=.35*vol,outer=2.5*vol;
  const clamp=(raw:number,low:number,high:number)=>Math.max(low,Math.min(raw,high));
  let preTriggerInvalidation:number;
  if(side.kind==='breakout') {
    const support=forecast.support;
    const opposite=support&&!support.estimated?support.price:Math.min(...recent.map(b=>b.low));
    preTriggerInvalidation=clamp(Math.min(opposite,price)-inner,price-outer,price-inner);
    if(!(preTriggerInvalidation>0&&preTriggerInvalidation<price&&preTriggerInvalidation<side.triggerPrice))return null;
  } else {
    const resistance=forecast.resistance;
    const opposite=resistance&&!resistance.estimated?resistance.price:Math.max(...recent.map(b=>b.high));
    preTriggerInvalidation=clamp(Math.max(opposite,price)+inner,price+inner,price+outer);
    if(!(Number.isFinite(preTriggerInvalidation)&&preTriggerInvalidation>price&&preTriggerInvalidation>side.triggerPrice))return null;
  }
  return {...side,preTriggerInvalidation};
}
