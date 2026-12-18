import type { MemoryModel } from '@hale/components';
import type { Schemas } from './api/client';

type NodeDownloads = Schemas['NodeDownloads'];
type Placement = Schemas['Placement'];

/** The block of what voice holds that no variant lists: a runtime's archive, a withdrawn recipe's weights. */
export const OTHER_KEY = 'voice: other files';

/**
 * A node's disk as a memory card draws it (`MemoryCard`): the disk is the
 * card, what is not voice's is held back, each model a block of its hue,
 * the rest free. A model's block is its files (each counted once,
 * `bytes_counted`) and, drawn as its overhead, the folders its prepare
 * step made (`prepared`). A model a placement uses on the node is keyed by
 * the placement, as the memory view keys it, so it keeps its hue between
 * the two; another by its recipe and variant. Null for a node that has not
 * said its disk's size (one from before).
 */
export function diskModel(d: NodeDownloads | undefined, placements: Placement[]): MemoryModel | null {
  if (!d || d.disk_total_bytes == null) return null;
  const total = d.disk_total_bytes;
  const free = Math.min(d.disk_free_bytes ?? 0, total);
  const byKey = new Map<string, { label: string; files: number; prepared: number }>();
  const add = (key: string, label: string, files: number, prepared: number) => {
    const b = byKey.get(key) ?? { label, files: 0, prepared: 0 };
    b.files += files;
    b.prepared += prepared;
    byKey.set(key, b);
  };
  const modelOf = (placement: string | null | undefined) => {
    const p = placements.find((x) => x.id === placement);
    return p ? (p.model ?? (p.models ?? []).map((m) => m.model).join(', ')) : undefined;
  };
  for (const v of d.data) {
    if (v.bytes_counted <= 0) continue;
    const key = v.placed ?? `${v.recipe}/${v.variant}`;
    add(key, v.placed ? (modelOf(v.placed) ?? v.recipe) : `${v.recipe} · ${v.variant}`, v.bytes_counted, 0);
  }
  for (const p of d.prepared) {
    // a folder its placement still uses joins that placement's block; one
    // a removed placement made stands apart, under the model it was for
    const live = p.placement != null && placements.some((x) => x.id === p.placement && x.nodes.includes(d.node));
    const key = live ? p.placement! : `prepared: ${p.model ?? p.key}${p.variant ? ` · ${p.variant}` : ''}`;
    add(key, live ? (modelOf(p.placement) ?? p.model ?? p.key) : `${p.model ?? 'earlier inputs'}${p.variant ? ` · ${p.variant}` : ''} (prepared)`, 0, p.bytes);
  }
  if (d.other_bytes > 0) add(OTHER_KEY, 'other voice files', d.other_bytes, 0);
  const blocks = [...byKey.entries()]
    .map(([key, b]) => ({ key, label: b.label, bytes: b.files + b.prepared, coreBytes: b.files }))
    .sort((a, b) => b.bytes - a.bytes || a.key.localeCompare(b.key));
  const voice = blocks.reduce((t, b) => t + b.bytes, 0);
  // what is neither free nor voice's is the disk's other files: held back
  const others = Math.max(0, total - free - voice);
  return { totalBytes: total, budgetBytes: total - others, blocks };
}

/** The keys `diskModel` draws, so the memory and disk views share one hue map. */
export function diskKeys(ds: (NodeDownloads | undefined)[], placements: Placement[]): string[] {
  return ds.flatMap((d) => diskModel(d, placements)?.blocks.map((b) => b.key) ?? []);
}

/** A disk block as a tip says it: its label, and on each node that has it, its files and its prepared inputs. */
export type DiskSaid = { label: string; on: { node: string; bytes: number; files: number; prepared: number }[] };

/** What the disk view says of a hovered block, from the cards drawn (`diskModel`, by node id); null for a key no card has. */
export function diskSaid(key: string, models: Record<string, MemoryModel | null>): DiskSaid | null {
  let label: string | null = null;
  const on: DiskSaid['on'] = [];
  for (const [node, m] of Object.entries(models)) {
    const b = m?.blocks.find((x) => x.key === key);
    if (!b) continue;
    label ??= b.label;
    const files = b.coreBytes ?? b.bytes;
    on.push({ node, bytes: b.bytes, files, prepared: b.bytes - files });
  }
  return label == null ? null : { label, on };
}
