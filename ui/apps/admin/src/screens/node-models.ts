import type { Placement, SeatSummary, Schemas } from '../api/client';

type Download = Schemas['NodeDownload'];

/**
 * A model on a node, as its page leads with it: one a seat serves here
 * (`seat`), with the placement it is (when it is one) and what the disk
 * holds of it; or a variant the disk holds that no seat here serves.
 */
export type NodeModel = {
  key: string;
  model: string;
  seat?: SeatSummary;
  placement?: Placement;
  /** Across two nodes: this node leads (`leader`), or runs the other half. */
  part?: 'leader' | 'follower';
  /** The placement's form of the model this seat serves: a pinned one's own, a dynamic one's of that model. */
  form?: { variant: string; runtime: string };
  download?: Download;
};

/**
 * The placement seat `s` is, its model and its form of it: a pinned one's by
 * id; a dynamic one's, its models' seats each its own; a training one's,
 * its one seat, the base it holds now (`SeatSummary.base`), which it serves
 * none of, in the form its config names (none while it is idle).
 */
function placedAs(s: SeatSummary, here: Placement[]): { p?: Placement; model?: string; recipe?: string; form?: { variant: string; runtime: string } } {
  for (const x of here) {
    const models = (x.models ?? []) as Schemas['PlacementModel'][];
    if (x.kind === 'training') {
      if (x.seat !== s.ref) continue;
      if (!s.base) return { p: x, model: 'no base: an idle training seat' };
      const listed = models.find((y) => y.model === s.base);
      return { p: x, model: `${s.base} (training base)`, recipe: listed?.recipe, form: { variant: s.variant ?? listed?.variant ?? '', runtime: s.runtime ?? x.runtime ?? '' } };
    }
    const m = models.find((y) => y.seat === s.ref);
    if (m) return { p: x, model: m.model, recipe: m.recipe, form: { variant: m.variant, runtime: m.runtime } };
  }
  const p = here.find((x) => !x.models && x.id === s.id);
  return p ? { p, recipe: p.recipe, form: { variant: p.variant ?? '', runtime: p.runtime ?? '' } } : {};
}

/**
 * What node `node` runs and holds, model by model: each seat, the models
 * it serves (a placement's when it serves none by name); then each variant
 * on the disk that no seat here serves, as `listNodeDownloads` lists them.
 */
export function nodeModels(node: string, seats: SeatSummary[], placements: Placement[], downloads: Download[]): NodeModel[] {
  const here = placements.filter((p) => p.nodes.includes(node));
  const out: NodeModel[] = [];
  for (const s of seats) {
    const { p, model, recipe, form } = placedAs(s, here);
    const named = s.serves.map((m) => (m.as ? `${m.model} as ${m.as}` : m.model));
    out.push({
      key: `seat ${s.id}`,
      model: named.length ? named.join(', ') : model ?? p?.model ?? s.id,
      seat: s,
      placement: p,
      part: p && p.nodes.length > 1 ? (p.leader === node ? 'leader' : 'follower') : undefined,
      form,
      download: p && form ? downloads.find((v) => (v.placed === p.id && !p.models) || (v.recipe === recipe && v.variant === form.variant)) : undefined,
    });
  }
  const served = new Set(out.map((r) => r.download).filter(Boolean));
  for (const v of downloads) {
    if (served.has(v)) continue;
    out.push({ key: `held ${v.recipe} ${v.variant}`, model: v.recipe, placement: v.placed ? here.find((p) => p.id === v.placed) : undefined, download: v });
  }
  return out;
}

/** What the disk holds of a model's variant: its size, or how far along. */
export function heldSaid(v: Download | undefined): string {
  if (!v) return '';
  if (v.complete) return 'whole';
  return `${Math.floor((100 * v.bytes_held) / Math.max(1, v.bytes))}%`;
}
