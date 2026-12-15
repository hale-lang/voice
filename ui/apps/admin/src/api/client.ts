import createClient, { type MaybeOptionalInit } from 'openapi-fetch';
import type { PathsWithMethod, RequiredKeysOf } from 'openapi-typescript-helpers';
import { useRefetchInterval } from './live';
import { useQuery, useQueries } from '@tanstack/react-query';
import type { paths, components } from './schema';
import { operatorToken, forgetOperatorToken } from './token';
import { clockOffset } from '../screens/dynamic-schedule';
import { QUERY_STYLE } from './query-style';

/** The one way the UI reaches voice: spec/openapi.yaml, typed, its query arrays as the contract writes them (query-style.ts). */
export const api = createClient<paths>({ baseUrl: '', querySerializer: QUERY_STYLE });

// Every admin request carries the operator token the admin plane takes
// (token.ts); a token it refuses (401) is forgotten, and the UI asks for it
// again. The probes take none.
const isAdmin = (url: string) => new URL(url, window.location.href).pathname.startsWith('/admin/');
api.use({
  onRequest({ request }) {
    const t = operatorToken();
    if (t && isAdmin(request.url)) request.headers.set('Authorization', `Bearer ${t}`);
    return request;
  },
  onResponse({ request, response }) {
    if (response.status === 401 && isAdmin(request.url)) forgetOperatorToken();
    return response;
  },
});

export type Schemas = components['schemas'];
export type Node = Schemas['Node'];
export type NodeSummary = Schemas['NodeSummary'];
export type SeatView = Schemas['SeatView'];
export type SeatSummary = Schemas['SeatSummary'];
export type Account = Schemas['Account'];
export type Project = Schemas['Project'];
export type UsageRecord = Schemas['UsageRecord'];
export type UsageRecordSummary = Schemas['UsageRecordSummary'];
export type UsageSummary = Schemas['UsageSummary'];
export type Change = Schemas['Change'];
export type ChangeSummary = Schemas['ChangeSummary'];
export type CatalogModel = Schemas['CatalogModel'];
export type Recipe = Schemas['Recipe'];
export type RecipeSummary = Schemas['RecipeSummary'];
export type Runtime = Schemas['Runtime'];
export type Placement = Schemas['Placement'];
export type Dataset = Schemas['Dataset'];
export type FineTuningJob = Schemas['FineTuningJob'];
export type FineTuningJobEvent = Schemas['FineTuningJobEvent'];

type GetPaths = PathsWithMethod<paths, 'get'>;

// openapi-fetch's own (unexported) shape for the optional init argument.
type InitParam<Init> = RequiredKeysOf<Init> extends never ? [(Init & { [key: string]: unknown })?] : [Init & { [key: string]: unknown }];

/**
 * A typed GET as a query. The response type follows from the path, so a
 * contract change is a type error here rather than a surprise on screen.
 */
export function useGet<P extends GetPaths>(path: P, ...init: InitParam<MaybeOptionalInit<paths[P], 'get'>>) {
  const refetchInterval = useRefetchInterval();
  return useQuery({
    queryKey: [path, init[0] ?? null],
    refetchInterval,
    queryFn: async () => {
      const r = await api.GET(path, ...init);
      if (r.error !== undefined || r.data === undefined) {
        throw new Error(describe(r.error, r.response.status));
      }
      return r.data;
    },
  });
}

/**
 * What a failure says. The control plane answers a class's variant,
 * `{"NotFound": {"code", "message"}}` (a transport refusal is
 * `{"refusal": {"kind", "reason"}}`); the data plane keeps the OpenAI-shaped
 * `{"error": {...}}`.
 */
export function describe(error: unknown, status: number): string {
  const body = (error ?? {}) as Record<string, unknown>;
  const problem = (body.error ?? Object.values(body).find((v) => v && typeof v === 'object' && 'message' in (v as object))) as { message?: string; code?: string } | undefined;
  const refusal = body.refusal as { kind?: string; reason?: string } | undefined;
  if (problem?.message !== undefined) return problem.code ? `${problem.code}: ${problem.message}` : problem.message;
  if (refusal) return `${refusal.kind ?? 'refused'}: ${refusal.reason ?? ''}`;
  return `${status}`;
}

/** A request's recording, as `getPeek` answers it. */
export type Peek = Schemas['Peek'];

/**
 * The recordings of `ids`, each read once and kept, as `useGetOnce` reads
 * one (the same cache): a request not recorded is an error, not retried.
 */
export function usePeeks(ids: string[]) {
  return useQueries({
    queries: ids.map((id) => {
      const init = { params: { path: { request_id: id } } };
      return {
        queryKey: ['/admin/v1/peeks/{request_id}', init] as const,
        queryFn: async () => {
          const r = await api.GET('/admin/v1/peeks/{request_id}', init);
          if (r.error !== undefined || r.data === undefined) throw new Error(describe(r.error, r.response.status));
          return r.data;
        },
        staleTime: Infinity,
        refetchInterval: false as const,
        retry: false,
      };
    }),
  });
}

/**
 * The usage records of `ids`, each read whole once and kept: a record
 * never changes once the ledger holds it.
 */
export function useUsageRecords(ids: string[]) {
  return useQueries({
    queries: ids.map((id) => {
      const init = { params: { path: { request_id: id } } };
      return {
        queryKey: ['/admin/v1/usage/{request_id}', init, 'once'] as const,
        queryFn: async () => {
          const r = await api.GET('/admin/v1/usage/{request_id}', init);
          if (r.error !== undefined || r.data === undefined) throw new Error(describe(r.error, r.response.status));
          return r.data;
        },
        staleTime: Infinity,
        refetchInterval: false as const,
        retry: false,
      };
    }),
  });
}

/**
 * The changes of `ids`, each read whole once and kept (`getChange`): a
 * change never changes once it is applied.
 */
export function useChangesWhole(ids: string[]) {
  return useQueries({
    queries: ids.map((id) => {
      const init = { params: { path: { change: id } } };
      return {
        queryKey: ['/admin/v1/changes/{change}', init, 'once'] as const,
        queryFn: async () => {
          const r = await api.GET('/admin/v1/changes/{change}', init);
          if (r.error !== undefined || r.data === undefined) throw new Error(describe(r.error, r.response.status));
          return r.data;
        },
        staleTime: Infinity,
        refetchInterval: false as const,
        retry: false,
      };
    }),
  });
}

/**
 * Every dynamic placement's schedule (`listInterestSchedules`): the model
 * it runs and the seconds of its tenure left, its interest weighed by
 * model, and what it would run next, one read, with when it was read
 * (`clock`: the wall and monotonic clocks at the fetch, and the api's clock
 * less the wall clock then), so a countdown runs from the read's own
 * seconds left. The admin events do not carry interest, and its weight
 * grows as it waits, so while it is shown it is read every `every` ms
 * whatever the events do; a placement's change (a scheduler's decision
 * among them) reads it again too (fleet-reads.ts `changeReads`). Not
 * `enabled`, it is not read at all.
 */
export function useInterestSchedules(every: number, enabled = true) {
  return useQuery({
    queryKey: ['/admin/v1/open-interest', 'snapshot'],
    enabled,
    refetchInterval: every,
    queryFn: async () => {
      const r = await api.GET('/admin/v1/open-interest');
      const mono = performance.now();
      const wall = Date.now();
      if (r.error !== undefined || r.data === undefined) throw new Error(describe(r.error, r.response.status));
      return { ...r.data, clock: { wall, mono, offset: clockOffset(r.data.data, wall) } };
    },
  });
}

/** Turns of one conversation read at most, newest first. */
const TURNS_MAX = 2000;

/** The most a page of the ledger holds (`listUsage`). */
export const USAGE_PAGE = 40;

/**
 * Every usage record `query` matches, summarized, oldest first, following
 * the ledger's pages to at most `TURNS_MAX`. Its key is under
 * `/admin/v1/usage`, so the event stream refreshes it as turns land.
 */
export function useAllUsage(query: { conversation: string }) {
  const refetchInterval = useRefetchInterval();
  return useQuery({
    queryKey: ['/admin/v1/usage', { all: query }],
    refetchInterval,
    queryFn: async () => {
      const out: UsageRecordSummary[] = [];
      let cursor: string | undefined;
      let more = false;
      do {
        const r = await api.GET('/admin/v1/usage', { params: { query: { ...query, limit: USAGE_PAGE, ...(cursor ? { cursor } : {}) } } });
        if (r.error !== undefined || r.data === undefined) throw new Error(describe(r.error, r.response.status));
        out.push(...r.data.data);
        cursor = r.data.next_cursor ?? undefined;
        more = !!cursor && out.length < TURNS_MAX;
      } while (more);
      return { turns: out.reverse(), truncated: !!cursor };
    },
  });
}

/** The query key of a whole list, read a page at a time (`useNodes`, `useRecipes`). */
export const ALL_PAGES = { pages: 'all' } as const;

/** The most pages a whole list is read in. */
const PAGES_MAX = 64;

type Page<T> = { data: T[]; next_cursor?: string | null };

/**
 * A list read whole, following its pages' `next_cursor` to the last (at
 * most `pagesMax`), as one query under its path, so the events that
 * refresh the path refresh it.
 */
function useAllPages<T>(path: string, page: (cursor: string | undefined) => Promise<Page<T>>, pagesMax = PAGES_MAX) {
  const refetchInterval = useRefetchInterval();
  return useQuery({
    queryKey: [path, ALL_PAGES],
    refetchInterval,
    queryFn: async () => {
      const data: T[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const p = await page(cursor);
        data.push(...p.data);
        cursor = p.next_cursor ?? undefined;
        pages++;
      } while (cursor && pages < pagesMax);
      return { data };
    },
  });
}

/** Every node, summarized (`listNodes`): its seats without their configs. */
export function useNodes() {
  return useAllPages<NodeSummary>('/admin/v1/nodes', async (cursor) => {
    const r = await api.GET('/admin/v1/nodes', { params: { query: cursor ? { cursor } : {} } });
    if (r.error !== undefined || r.data === undefined) throw new Error(describe(r.error, r.response.status));
    return r.data;
  });
}

/**
 * Each of `ids` read whole (`getNode`), as `useGet` reads one (the same
 * cache, the same refresh): what each declared, its engines among it.
 */
export function useNodesWhole(ids: string[]) {
  const refetchInterval = useRefetchInterval();
  return useQueries({
    queries: ids.map((node) => {
      const init = { params: { path: { node } } };
      return {
        queryKey: ['/admin/v1/nodes/{node}', init] as const,
        refetchInterval,
        queryFn: async (): Promise<Node> => {
          const r = await api.GET('/admin/v1/nodes/{node}', init);
          if (r.error !== undefined || r.data === undefined) throw new Error(describe(r.error, r.response.status));
          return r.data;
        },
      };
    }),
  });
}

/** Every recipe, summarized (`listRecipes`): its variants' files counted, not listed. */
export function useRecipes() {
  return useAllPages<RecipeSummary>('/admin/v1/recipes', async (cursor) => {
    const r = await api.GET('/admin/v1/recipes', { params: { query: cursor ? { cursor } : {} } });
    if (r.error !== undefined || r.data === undefined) throw new Error(describe(r.error, r.response.status));
    return r.data;
  });
}

/**
 * How every recipe fits the fleet now (`listRecipeFits`): the nodes and
 * pairs judged against, from the first page, and every recipe's variants
 * judged on each, following the pages to the last. One query under its
 * path, so the events that change a fit (fleet-reads.ts `FITS`) read it
 * again; the answer shown stays until the new one lands.
 */
export function useRecipeFits() {
  const refetchInterval = useRefetchInterval();
  return useQuery({
    queryKey: ['/admin/v1/recipe-fits', ALL_PAGES],
    refetchInterval,
    queryFn: async (): Promise<Schemas['RecipeFits']> => {
      const page = async (cursor?: string) => {
        const r = await api.GET('/admin/v1/recipe-fits', { params: { query: cursor ? { cursor } : {} } });
        if (r.error !== undefined || r.data === undefined) throw new Error(describe(r.error, r.response.status));
        return r.data;
      };
      const first = await page();
      const data = [...first.data];
      let cursor = first.next_cursor ?? undefined;
      for (let pages = 1; cursor && pages < PAGES_MAX; pages++) {
        const next = await page(cursor);
        data.push(...next.data);
        cursor = next.next_cursor ?? undefined;
      }
      return { ...first, data, next_cursor: null };
    },
  });
}

type TotalsQuery = NonNullable<paths['/admin/v1/usage/totals']['get']['parameters']['query']>;

/**
 * The usage totals `query` asks for (`getUsageTotals`), from the hourly
 * rollup. Under its path, so a usage event reads them again, at most every
 * few seconds (events.ts `PACED`); the totals shown stay while the next
 * are read, a window changed included, though not into another project's.
 */
export function useUsageTotals(query: TotalsQuery) {
  const refetchInterval = useRefetchInterval();
  return useQuery({
    queryKey: ['/admin/v1/usage/totals', { params: { query } }],
    refetchInterval,
    // the last totals of the same project (or of all of them), never another's
    placeholderData: (previous, last) => (last && (last.queryKey[1] as { params: { query: TotalsQuery } }).params.query.project === query.project ? previous : undefined),
    queryFn: async () => {
      const r = await api.GET('/admin/v1/usage/totals', { params: { query } });
      if (r.error !== undefined || r.data === undefined) throw new Error(describe(r.error, r.response.status));
      return r.data;
    },
  });
}
