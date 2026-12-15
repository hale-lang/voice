import type { UsageSummary } from '../api/client';
import { href } from '../nav.ts';

/**
 * The ledger summed by one of what served or paid for it, over the range
 * and filters the request list has (`summarizeUsage`): a row per group,
 * its totals and a series of its requests over the range, by the hour
 * for a range of two days or less, else by the day. Pure, so the tests
 * read it as the screen does.
 */

/** What the analytics group by, in the order the choice offers them. */
export const ANALYTICS_BY = ['project', 'node', 'seat', 'model', 'account'] as const;
export type AnalyticsBy = (typeof ANALYTICS_BY)[number];

/** `v` when it is a grouping the analytics offer, else "" (the request list). */
export function byOf(v: string | null | undefined): AnalyticsBy | '' {
  return (ANALYTICS_BY as readonly string[]).includes(v ?? '') ? (v as AnalyticsBy) : '';
}

/** One group of `summarizeUsage`, as the contract says it. */
export type SummaryGroup = UsageSummary['data'][number];

/** The most groups one answer of `summarizeUsage` holds, the most recently active first. */
export const SUMMARY_GROUPS = 1000;

export type Bucket = 'day' | 'hour';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const STEP: Record<Bucket, number> = { hour: HOUR_MS, day: DAY_MS };

/** The bucket a range's series is drawn in: the hour for two days back or less, else the day (any time too). */
export function bucketOf(since: string): Bucket {
  return since !== '' && Number(since) <= 2 * 86_400 ? 'hour' : 'day';
}

/** A group's totals over the range, its rows in each currency summed. */
export type AnalyticsRow = {
  /** The group's value: "" for requests no seat served (refused, or failed before one took them). */
  value: string;
  requests: number;
  input: number;
  output: number;
  audioMs: number;
  images: number;
  trained: number;
  /** Spend per currency, most first; none when nothing was spent. */
  spend: { currency: string; micros: number }[];
  lastAt: string;
};

/**
 * The summary's groups as a row each by `by` (a group in several
 * currencies is one row): the most spent first, then the most tokens,
 * then the most requests, then by value. Spend in several currencies
 * does not add up, so when the rows spent in more than one
 * (`oneCurrency`), they rank by tokens, then requests, then value.
 */
export function analyticsRows(groups: readonly SummaryGroup[], by: AnalyticsBy): AnalyticsRow[] {
  const rows = new Map<string, AnalyticsRow>();
  for (const g of groups) {
    const value = g.group[by] ?? '';
    const r = rows.get(value) ?? { value, requests: 0, input: 0, output: 0, audioMs: 0, images: 0, trained: 0, spend: [], lastAt: '' };
    r.requests += g.requests;
    r.input += g.input_tokens;
    r.output += g.output_tokens;
    r.audioMs += g.audio_ms ?? 0;
    r.images += g.images ?? 0;
    r.trained += g.trained_tokens ?? 0;
    if (g.price_micros !== 0) {
      const s = r.spend.find((x) => x.currency === g.currency);
      if (s) s.micros += g.price_micros;
      else r.spend.push({ currency: g.currency, micros: g.price_micros });
    }
    if (g.last_at > r.lastAt) r.lastAt = g.last_at;
    rows.set(value, r);
  }
  const all = [...rows.values()];
  const bySpend = oneCurrency(all);
  const spent = (r: AnalyticsRow) => (bySpend ? r.spend.reduce((n, s) => n + s.micros, 0) : 0);
  const tokens = (r: AnalyticsRow) => r.input + r.output;
  for (const r of all) r.spend.sort((a, b) => b.micros - a.micros || a.currency.localeCompare(b.currency));
  return all.sort((a, b) => spent(b) - spent(a) || tokens(b) - tokens(a) || b.requests - a.requests || a.value.localeCompare(b.value));
}

/** True when the rows spent in one currency at most: their spend ranks them. */
export function oneCurrency(rows: readonly AnalyticsRow[]): boolean {
  return new Set(rows.flatMap((r) => r.spend.map((s) => s.currency))).size <= 1;
}

/** The columns only some ledgers have: shown when a row has any. */
export function mediaShown(rows: readonly AnalyticsRow[]): { audio: boolean; images: boolean; trained: boolean } {
  return {
    audio: rows.some((r) => r.audioMs > 0),
    images: rows.some((r) => r.images > 0),
    trained: rows.some((r) => r.trained > 0),
  };
}

/** Audio as minutes, to a tenth: `12.5 min`. */
export function minutesSaid(ms: number): string {
  return `${(ms / 60_000).toLocaleString('en', { maximumFractionDigits: 1 })} min`;
}

/** The most buckets a series draws: a range longer than this many shows its latest. */
export const SERIES_MAX = 400;

/**
 * Each group's requests per bucket over the range, every group on the
 * same buckets: from the bucket holding `from` (or, for any time, the
 * earliest bucket the answer has) to the one holding `now`, an empty
 * bucket a zero. An answer as long as one can be (`SUMMARY_GROUPS`) may
 * have left out the least recently active (group, bucket) pairs, so the
 * earliest bucket it has may be short: the series then starts after it,
 * and says it is `cut`; so too a range longer than `SERIES_MAX` buckets.
 * When the short bucket is the latest (every pair the answer holds is in
 * the current one), no whole bucket is left: the series is none, `count`
 * 0 and no values, and `cut`.
 */
export function seriesOf(
  groups: readonly SummaryGroup[],
  by: AnalyticsBy,
  bucket: Bucket,
  from: string,
  now: number,
): { start: string; bucket: Bucket; count: number; values: Map<string, number[]>; cut: boolean } {
  const step = STEP[bucket];
  const floor = (t: number) => Math.floor(t / step) * step;
  const end = floor(now);
  const at = groups.map((g) => Date.parse(g.group[bucket] ?? '')).filter((t) => Number.isFinite(t));
  const earliest = at.length ? Math.min(...at) : end;
  let start = from ? floor(Date.parse(from)) : earliest;
  let cut = false;
  if (groups.length >= SUMMARY_GROUPS && at.length && earliest + step > start) {
    start = earliest + step;
    cut = true;
    if (start > end) return { start: new Date(start).toISOString(), bucket, count: 0, values: new Map(), cut };
  }
  if (end - start >= SERIES_MAX * step) {
    start = end - (SERIES_MAX - 1) * step;
    cut = true;
  }
  if (start > end) start = end;
  const count = (end - start) / step + 1;
  const values = new Map<string, number[]>();
  for (const g of groups) {
    const value = g.group[by] ?? '';
    const series = values.get(value) ?? new Array<number>(count).fill(0);
    values.set(value, series);
    const t = Date.parse(g.group[bucket] ?? '');
    if (!Number.isFinite(t) || t < start || t > end) continue;
    series[(floor(t) - start) / step]! += g.requests;
  }
  return { start: new Date(start).toISOString(), bucket, count, values, cut };
}

/** A group's value as the table says it; "" is requests no seat served. */
export function valueSaid(value: string): string {
  return value === '' ? 'none' : value;
}

/**
 * Where a row leads: a project, model or account is a filter of the
 * request list, which then shows; a node or a seat (`<node>/<seat>`),
 * which the list does not filter by, opens on the Nodes screen. Nowhere
 * for "", the requests no seat served.
 */
export function rowTarget(by: AnalyticsBy, value: string): { filter: { project: string } | { model: string } | { account: string } } | { href: string } | null {
  if (value === '') return null;
  if (by === 'project') return { filter: { project: value } };
  if (by === 'model') return { filter: { model: value } };
  if (by === 'account') return { filter: { account: value } };
  if (by === 'node') return { href: href('nodes', value) };
  const slash = value.indexOf('/');
  return slash > 0 ? { href: href('nodes', value.slice(0, slash), value.slice(slash + 1)) } : null;
}
