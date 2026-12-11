import type { Schemas } from '../api/client';

/**
 * The Placements form, as the operator fills it, and the `PlacementCreate`
 * it asks for. A pinned placement names a model, its nodes (a leader, and
 * a follower to split it across) and, if the operator chooses, its variant
 * and runtime. A dynamic one hands one node to voice's scheduler: the
 * catalog models it may run there, one at a time, and how long one it
 * starts holds the node, in minutes here and seconds on the wire.
 */
export type PlaceForm = {
  kind: 'pinned' | 'dynamic';
  id: string;
  account: string;
  // a pinned placement's
  model: string;
  nodes: string[];
  variant: string;
  runtime: string;
  // a dynamic placement's
  models: string[];
  node: string;
  tenureMinutes: number | null;
};

/** A dynamic placement's tenure in minutes: an hour unless the operator says, 15 minutes to 24 hours. */
export const TENURE_MINUTES = { default: 60, min: 15, max: 24 * 60 };

/** The most models a dynamic placement names. */
export const MODELS_MAX = 8;

export const EMPTY_FORM: PlaceForm = {
  kind: 'pinned',
  id: '',
  account: '',
  model: '',
  nodes: [],
  variant: '',
  runtime: '',
  models: [],
  node: '',
  tenureMinutes: TENURE_MINUTES.default,
};

/**
 * What the form asks for: a pinned placement as it always was (no `kind`,
 * its variant and runtime only when chosen); a dynamic one its kind, its
 * models in the order picked, its one node and its tenure in seconds.
 */
export function placementBody(f: PlaceForm): Schemas['PlacementCreate'] {
  if (f.kind === 'dynamic') {
    return {
      id: f.id,
      kind: 'dynamic',
      account: f.account,
      nodes: f.node ? [f.node] : [],
      models: f.models.map((model) => ({ model })),
      tenure: Math.round((f.tenureMinutes ?? TENURE_MINUTES.default) * 60),
    };
  }
  return { id: f.id, model: f.model, nodes: f.nodes, account: f.account, variant: f.variant || undefined, runtime: f.runtime || undefined };
}

/** Why the form cannot be sent yet, in a few words; '' when it can. */
export function notReady(f: PlaceForm): string {
  if (!f.account) return 'name an account';
  if (f.kind === 'pinned') {
    if (!f.model) return 'pick a model';
    if (f.nodes.length === 0) return 'pick its node';
    return '';
  }
  if (f.models.length === 0) return 'pick its models';
  if (f.models.length > MODELS_MAX) return `at most ${MODELS_MAX} models`;
  if (!f.node) return 'pick its node';
  const t = f.tenureMinutes ?? TENURE_MINUTES.default;
  if (t < TENURE_MINUTES.min || t > TENURE_MINUTES.max) return 'a tenure of 15 minutes to 24 hours';
  return '';
}

/** `models` with `model` picked or not, in the order picked. */
export function pick(models: string[], model: string, on: boolean): string[] {
  const rest = models.filter((m) => m !== model);
  return on ? [...rest, model] : rest;
}

/**
 * A placement as the table lists it: its models (a pinned one's one), the
 * model its scheduler runs (a dynamic one's; null until it starts one),
 * and its variant and runtime (a dynamic one's are each model's).
 */
export function placementRow(p: Pick<Schemas['Placement'], 'kind' | 'model' | 'variant' | 'runtime'> & { models?: { model: string }[]; active?: { model: string } | null }): {
  dynamic: boolean;
  models: string[];
  active: string | null;
  form: string;
} {
  const dynamic = p.kind === 'dynamic';
  return {
    dynamic,
    models: dynamic ? (p.models ?? []).map((m) => m.model) : p.model ? [p.model] : [],
    active: dynamic ? (p.active?.model ?? null) : null,
    form: dynamic ? 'each its own' : `${p.variant ?? ''} · ${p.runtime ?? ''}`,
  };
}
