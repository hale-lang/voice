/**
 * Adding a model that is served by a remote API, with today's admin API: a catalog model (`createCatalogModel`), then a seat on
 * a node whose capabilities offer the engine (`createSeat`). A local model
 * is placed instead (Placements), which makes its own seat.
 */

/** A node as far as the add form reads it: its id, state and declared engines. */
export type NodeEngines = { id: string; status: string; capabilities?: { engines: { id: string; kind: string }[] } | null };

/** One node's engine of a kind, which a seat names. */
export type Offer = { node: string; engine: string };

/** Every node (not revoked) that declares an engine of `kind`, each with its first such engine. */
export function nodesOffering(nodes: NodeEngines[], kind: string): Offer[] {
  const out: Offer[] = [];
  for (const n of nodes) {
    if (n.status === 'revoked') continue;
    const e = n.capabilities?.engines.find((x) => x.kind === kind);
    if (e) out.push({ node: n.id, engine: e.id });
  }
  return out;
}

/** What to do when no node offers an openai-compatible engine, in plain words. */
export function noNodeOffers(): string {
  return "no node offers openai-compatible: declare an engine of that kind in a node's capabilities file";
}

/** A seat id made from a model's name: a slug of at most 63. */
export function seatIdFor(model: string): string {
  const s = model.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+/, '').slice(0, 63).replace(/-+$/, '');
  return s || 'seat';
}

/** `base`, else `base-2`, `base-3`…: the first a node's seats do not take. */
export function freshSeatId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const id = `${base.slice(0, 60)}-${n}`;
    if (!taken.has(id)) return id;
  }
}

/** What a model answers (`CatalogModel.contract`). */
export type Contract = 'generative' | 'decision' | 'transcription' | 'image';

/**
 * The contract a model will have once saved: the one chosen in the form;
 * else, editing a model, the one it has; else, making one from a recipe,
 * the recipe's; else text. The price's unit follows it.
 */
export function effectiveContract(chosen: '' | Contract, modelContract: Contract | undefined, recipeContract: Contract | undefined): Contract {
  return chosen || modelContract || recipeContract || 'generative';
}

/** The unit a contract is priced in. */
export function priceUnit(contract: Contract): 'tokens' | 'minutes' | 'images' {
  return contract === 'transcription' ? 'minutes' : contract === 'image' ? 'images' : 'tokens';
}

/** `ModelPrice`: a model is priced in its contract's unit, and the other units' fields are 0 (its training price too: the form prices serving). */
type Price = { input_per_mtok_micros: number; output_per_mtok_micros: number; audio_per_minute_micros: number; per_image_micros: number; currency: string; training_per_mtok_micros: number };

/** The two writes that add a model: the catalog model, then its seat on `node`. */
export type AddWrites = {
  model: { id: string; owned_by: string; kind: 'hosted'; context_length?: number; max_output_tokens?: number; price: Price | null };
  node: string;
  seat: {
    id: string;
    engine: string;
    account: string;
    serves: { model: string; as?: string | null }[];
    concurrency: number;
    enabled: boolean;
    config: Record<string, unknown>;
  };
};

/**
 * A price in USD as micros, in one unit: per million tokens (both halves
 * given), per minute of audio, or per image; null when its unit is not
 * given. The other units' fields are 0.
 */
export function priceOf(input: number | null, output: number | null, perMinute: number | null = null, perImage: number | null = null): Price | null {
  const micros = (n: number | null) => (n == null ? 0 : Math.round(n * 1e6));
  if (perMinute != null) return { input_per_mtok_micros: 0, output_per_mtok_micros: 0, audio_per_minute_micros: micros(perMinute), per_image_micros: 0, currency: 'USD', training_per_mtok_micros: 0 };
  if (perImage != null) return { input_per_mtok_micros: 0, output_per_mtok_micros: 0, audio_per_minute_micros: 0, per_image_micros: micros(perImage), currency: 'USD', training_per_mtok_micros: 0 };
  return input != null && output != null
    ? { input_per_mtok_micros: micros(input), output_per_mtok_micros: micros(output), audio_per_minute_micros: 0, per_image_micros: 0, currency: 'USD', training_per_mtok_micros: 0 }
    : null;
}

/** The host a URL names, or "" for one that is not a URL. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/**
 * A remote API's model: the openai-compatible seat sends requests to
 * `baseUrl` as the upstream's own model name, with the key from its vault
 * entry (none for an endpoint that takes none). Metered at the price given.
 */
export function apiWrites(a: {
  model: string;
  offer: Offer;
  account: string;
  baseUrl: string;
  keyVault: string;
  upstream: string;
  price: Price | null;
  contextLength: number | null;
}): AddWrites {
  const base = a.baseUrl.trim().replace(/\/+$/, '');
  return {
    model: {
      id: a.model,
      owned_by: hostOf(base) || 'hosted',
      kind: 'hosted',
      ...(a.contextLength ? { context_length: a.contextLength } : {}),
      price: a.price,
    },
    node: a.offer.node,
    seat: {
      id: seatIdFor(a.model),
      engine: a.offer.engine,
      account: a.account,
      serves: [{ model: a.model }],
      concurrency: 4,
      enabled: true,
      config: { base_url: base, model: a.upstream.trim(), ...(a.keyVault.trim() ? { api_key_vault: a.keyVault.trim() } : {}) },
    },
  };
}
