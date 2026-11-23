import type { Candle, Interval, Market } from './market-types';
import type { AnalysisInput, Confluence, ConfluenceContext, ConfluenceDirection, ConfluenceEvidence, ConfluenceSide, HigherConfluence, MacdConfluence, VolumeConfluence } from './confluence-types';
import { candleAvailableAt, eligibleHigherCandles, exchangeClock, higherInterval } from './timeframe-context.ts';

type MacdPoint = { time: number; dif: number; dea: number; hist: number };
const intraday = (interval: Interval) => !['1d', '1w', '1M'].includes(interval);
const direction = (value: number, tolerance = 0): ConfluenceDirection => value > tolerance ? 'long' : value < -tolerance ? 'short' : 'neutral';

/** MACD is one correlated evidence family. Zero-axis position and histogram
 * change describe its state; they are never awarded separate votes or points. */
export function evaluateMacdConfluence(points: MacdPoint[], price: number): MacdConfluence {
  const valid = points.filter(p => [p.time, p.dif, p.dea, p.hist].every(Number.isFinite));
  const last = valid.at(-1), earlier = valid.slice(-4, -1);
  const empty: MacdConfluence = { status: 'insufficient', direction: 'neutral', momentum: 'flat', dif: last?.dif ?? null, dea: last?.dea ?? null, hist: last?.hist ?? null, samples: valid.length };
  if (valid.length < 35 || !last || !Number.isFinite(price) || price <= 0) return empty;
  const tolerance = Math.max(price * 0.00001, Number.EPSILON);
  const trend = direction(last.dif, tolerance), impulse = direction(last.hist, tolerance);
  const average = earlier.reduce((sum, p) => sum + Math.abs(p.hist), 0) / earlier.length;
  const change = Math.abs(last.hist) - average;
  const momentum = change > tolerance ? 'strengthening' : change < -tolerance ? 'weakening' : 'flat';
  return { ...empty, status: 'ready', direction: trend === impulse ? trend : 'neutral', momentum };
}

/** Stock intraday bars compare only the same exchange-local clock slot on
 * earlier dates. A shortened last session bar is never mixed with full bars.
 * Crypto has continuous sessions; longer bars use a rolling same-series base.
 * These are research defaults, not independently validated trading cutoffs. */
export function evaluateRelativeVolume(candles: Candle[], context?: ConfluenceContext): VolumeConfluence {
  const bars = candles.filter(c => c.closed !== false && [c.time,c.open,c.high,c.low,c.close,c.volume].every(Number.isFinite) && c.volume >= 0);
  const last = bars.at(-1), slot = !!context && context.market !== 'crypto' && intraday(context.interval);
  const result: VolumeConfluence = { status: 'insufficient', ratio: null, participation: 'unknown', priceDirection: last ? direction(last.close - last.open) : 'neutral', samples: 0, benchmark: slot ? 'same-session-slot' : 'rolling-bars', reason: context ? 'short-history' : 'no-context' };
  if (!context || !last) return result;
  let history = bars.slice(0, -1).filter(c => c.time < last.time);
  if (slot && context.market !== 'crypto') {
    const market = context.market, current = exchangeClock(last.time, market), dates = new Set<string>();
    history = history.filter(c => {
      const clock = exchangeClock(c.time, market);
      if (clock.date >= current.date || clock.minute !== current.minute || dates.has(clock.date)) return false;
      dates.add(clock.date); return true;
    });
  }
  history = history.slice(-20);
  result.samples = history.length;
  if (history.length < (slot ? 5 : 20)) return result;
  // The feeds may encode unavailable volume as zero. Dropping such rows or
  // averaging them as real turnover would invent a stronger volume expansion.
  if (last.volume <= 0 || history.some(c => c.volume <= 0)) return { ...result, reason: 'zero-volume' };
  const average = history.reduce((sum, c) => sum + c.volume, 0) / history.length;
  if (average <= 0) return { ...result, reason: 'zero-volume' };
  const ratio = last.volume / average;
  return { ...result, status: 'ready', ratio, participation: ratio >= 1.2 ? 'expanded' : ratio < 0.8 ? 'low' : 'normal', reason: 'ready' };
}

/** Compare provider/adjustment identity, not presentation-only interval suffixes. */
function provider(source: string): string {
  const value = source.replace(/\s*·\s*真实同源聚合\s*$/i, '').replace(/\s*·\s*(?:30分(?:钟)?|1小时)聚合4小时\s*$/i, '').trim().toLowerCase();
  if (/^yahoo finance/.test(value)) return 'yahoo-finance';
  if (/^腾讯证券/.test(value)) return 'tencent';
  if (/^东方财富/.test(value)) return 'eastmoney';
  if (/^新浪财经/.test(value)) return 'sina';
  return value;
}
function adjustmentKind(value: string): string | null {
  if (/未独立核验|未知|unknown/i.test(value)) return null;
  if (/不复权|unadjusted|no adjustment/i.test(value)) return 'unadjusted';
  if (/后复权|backward adjusted/i.test(value)) return 'backward';
  if (/前复权|forward adjusted/i.test(value)) return 'forward';
  if (/按调整后收盘价等比例调整OHLC/i.test(value)) return 'adjusted-close-ratio';
  if (/来源原始OHLC|未请求复权/i.test(value)) return 'unadjusted';
  return null;
}

// Missing exchange holidays can conservatively withhold an old observation;
// they must never make a future completed candle available in a replay.
function elapsedTradingMinutes(from: number, to: number, market: 'cn' | 'us'): number {
  const start = exchangeClock(from, market), end = exchangeClock(to, market);
  const a = Date.parse(`${start.date}T00:00:00Z`), b = Date.parse(`${end.date}T00:00:00Z`);
  if (b < a || b - a > 370 * 86400000) return Infinity;
  const sessions = market === 'cn' ? [[570,690],[780,900]] : [[570,960]];
  let total = 0;
  for (let d = a; d <= b; d += 86400000) {
    const weekday = new Date(d).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const low = d === a ? start.minute : 0, high = d === b ? end.minute : 1440;
    for (const [open,close] of sessions) total += Math.max(0, Math.min(high,close) - Math.max(low,open));
  }
  return total;
}
function stale(lastAvailable: number, asOf: number, market: Market, interval: Interval): boolean {
  const duration: Record<Interval, number> = { '1m':60,'5m':300,'15m':900,'30m':1800,'1h':3600,'4h':14400,'1d':86400,'1w':604800,'1M':2678400 };
  if (market === 'crypto' || !intraday(interval)) return asOf - lastAvailable > duration[interval] * (interval === '1d' && market !== 'crypto' ? 5 : 2);
  return elapsedTradingMinutes(lastAvailable, asOf, market) > duration[interval] / 60 * 2;
}

/** 为高周期研判与指纹返回同一段合资格的已收盘历史。 */
export function readHigherSnapshot(context: ConfluenceContext, asOf: number): {summary:HigherConfluence;bars:Candle[]} {
  const expected = higherInterval(context.market, context.interval), supplied = context.higher;
  const base: HigherConfluence = { interval: expected, status: 'insufficient', direction: 'neutral', bars: 0, asOf: null };
  const empty = (status:HigherConfluence['status'] = base.status) => ({summary:{...base,status},bars:[]});
  if (supplied?.status === 'imported') return empty('imported');
  if (expected === null) return empty('none');
  if (!supplied) return empty();
  if (supplied.status !== 'ready') return empty(supplied.status);
  const data = supplied.data;
  if (!data || !context.symbol || !Number.isFinite(asOf) || asOf <= 0) return empty();
  if (supplied.interval !== expected || data.interval !== expected || data.instrument.market !== context.market || data.instrument.symbol.toUpperCase() !== context.symbol.toUpperCase()) return empty('mismatch');
  if (!context.source || !context.adjustment) return empty();
  const currentAdjustment = adjustmentKind(context.adjustment), higherAdjustment = adjustmentKind(data.adjustment);
  if (provider(context.source) !== provider(data.source) || !currentAdjustment || !higherAdjustment || currentAdjustment !== higherAdjustment) return empty('mismatch');
  // Validate order without sorting malformed data into apparently valid history.
  const capturedAt = Date.parse(data.asOf) / 1000;
  const eligible = eligibleHigherCandles(data, Math.min(asOf, capturedAt)), bars: Candle[] = [];
  for (const c of eligible) {
    if (![c.time,c.open,c.high,c.low,c.close,c.volume].every(Number.isFinite) || c.low <= 0 || c.high < Math.max(c.open,c.close) || c.low > Math.min(c.open,c.close) || c.volume < 0 || (bars.length && c.time <= bars[bars.length-1].time)) continue;
    bars.push(c);
  }
  const last = bars.at(-1), latest = last ? candleAvailableAt(last, context.market, expected, data.source) : null;
  const result = { ...base, bars: bars.length, asOf: latest };
  if (bars.length < 35 || latest === null) return {summary:result,bars};
  const status=stale(latest, asOf, context.market, expected)?'stale':'ready';
  return {summary:{...result,status},bars};
}

/** The callback receives only eligible, completed historical higher bars.
 * Its Chan structure calculation stays in chan.ts; no higher price levels or
 * existing plan fields are spliced into the current timeframe. */
export function evaluateHigherConfluence(context: ConfluenceContext, asOf: number, deriveDirection: (candles: Candle[]) => ConfluenceDirection): HigherConfluence {
  const {summary,bars}=readHigherSnapshot(context,asOf);
  return summary.status==='ready'?{...summary,direction:deriveDirection(bars)}:summary;
}

export function assessConfluenceSide(side: 'long' | 'short', macd: MacdConfluence, volume: VolumeConfluence, higher: HigherConfluence): ConfluenceSide {
  const m: ConfluenceEvidence = macd.status !== 'ready' ? { factor:'macd',status:'insufficient',code:'macd-insufficient' }
    : macd.direction === 'neutral' ? { factor:'macd',status:'mixed',code:'macd-mixed' }
      : macd.direction !== side ? { factor:'macd',status:'opposed',code:'macd-opposed' }
        : macd.momentum === 'weakening' ? { factor:'macd',status:'mixed',code:'macd-weakening' }
          : { factor:'macd',status:'aligned',code:'macd-aligned' };
  const v: ConfluenceEvidence = volume.status !== 'ready' ? { factor:'volume',status:'insufficient',code:'volume-insufficient' }
    : volume.participation === 'low' ? { factor:'volume',status:'mixed',code:'volume-low' }
      : volume.participation !== 'expanded' || volume.priceDirection === 'neutral' ? { factor:'volume',status:'mixed',code:'volume-normal' }
        : volume.priceDirection === side ? { factor:'volume',status:'aligned',code:'volume-aligned' }
          : { factor:'volume',status:'opposed',code:'volume-opposed' };
  const h: ConfluenceEvidence = higher.status !== 'ready' ? { factor:'higher',status:'insufficient',code:`higher-${higher.status}` }
    : higher.direction === 'neutral' ? { factor:'higher',status:'mixed',code:'higher-neutral' }
      : higher.direction === side ? { factor:'higher',status:'aligned',code:'higher-aligned' }
        : { factor:'higher',status:'opposed',code:'higher-opposed' };
  const evidence = [m,v,h];
  // Conjunction and explicit disagreement, not a weighted indicator vote.
  const status = evidence.some(e => e.status === 'insufficient') ? 'insufficient'
    : evidence.every(e => e.status === 'aligned') ? 'aligned'
      : m.status === 'opposed' && h.status === 'opposed' ? 'opposed' : 'mixed';
  return { status, evidence };
}

export function buildConfluence(candles: Candle[], macdPoints: MacdPoint[], context: ConfluenceContext, deriveHigherDirection: (candles: Candle[]) => ConfluenceDirection): Confluence {
  const bars = candles.filter(c => c.closed !== false), last = bars.at(-1);
  const asOf = last ? candleAvailableAt(last, context.market, context.interval, context.source) : 0;
  const macd = evaluateMacdConfluence(macdPoints, last?.close ?? 0), volume = evaluateRelativeVolume(bars, context);
  const higher = evaluateHigherConfluence(context, asOf, deriveHigherDirection);
  const { market, interval, symbol, source, adjustment } = context;
  const input: AnalysisInput = { market, interval, symbol, source, adjustment, count:bars.length,
    firstTime:bars[0]?.time ?? null, lastBar:last ? {...last} : null };
  return { advisory:true,input,asOf,macd,volume,higher,long:assessConfluenceSide('long',macd,volume,higher),short:assessConfluenceSide('short',macd,volume,higher) };
}
