/**
 * Images in Chat: attached to a user's message, sent inline as `data:` URIs
 * (`input_image` parts, the one form voice takes: spec/openapi.yaml,
 * *Images*), and kept in this browser alone, beside the conversations. A
 * message holds only its images' ids (`ImageRef`); their bytes live in
 * IndexedDB, which holds far more than the conversations' localStorage
 * document, or in memory for this visit where the browser keeps nothing.
 */
export type ImageRef = { id: string; name: string; media: string; /** its `data:` URI's length, what it adds to a request */ bytes?: number };

/** A turn Chat would not send, and why: the operator's to fix, not the api's answer. */
export class NotSent extends Error {}

/** The media types voice takes inline. */
export const ACCEPTED = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

/** The longest side an image is sent at: larger ones are scaled down first. */
export const MAX_SIDE = 1568;

/** An image under this many bytes, and within `MAX_SIDE`, is sent as it is. */
export const KEEP_BYTES = 1_500_000;

/**
 * What a turn's images may add up to, as `data:` URIs: under the api's
 * 12 MiB request cap, with room for the conversation's words.
 */
export const REQUEST_IMAGE_BYTES = 10 * 1024 * 1024;

/** `w`×`h` scaled so its longest side is at most `max`, its shape kept. */
export function scaled(w: number, h: number, max = MAX_SIDE): { w: number; h: number } {
  const long = Math.max(w, h);
  if (long <= max) return { w, h };
  const f = max / long;
  return { w: Math.max(1, Math.round(w * f)), h: Math.max(1, Math.round(h * f)) };
}

/** Why a file is not taken as an image, or "" when it is. */
export function refusedFile(type: string): string {
  return ACCEPTED.includes(type) ? '' : `${type || 'this file'} is not an image voice takes (PNG, JPEG, WebP or GIF)`;
}

/**
 * A user's message as `/v1/responses` content: its words alone, as a
 * string, when it carries no image; else its words, then each image as an
 * `input_image` part. `data` holds each image's `data:` URI by id; an image
 * whose bytes this browser no longer holds is an error, never left out.
 */
export function contentOf(text: string, refs: ImageRef[] | undefined, data: Map<string, string>): string | Record<string, unknown>[] {
  if (!refs?.length) return text;
  const parts: Record<string, unknown>[] = [];
  if (text.trim()) parts.push({ type: 'input_text', text });
  for (const r of refs) {
    const url = data.get(r.id);
    if (!url) throw new NotSent(`image ${r.name} is no longer in this browser: start a new chat to go on`);
    parts.push({ type: 'input_image', image_url: url });
  }
  return parts;
}

/** What a conversation's images add to each request, as their refs say. */
export function refBytes(refs: Iterable<ImageRef>): number {
  let n = 0;
  for (const r of refs) n += r.bytes ?? 0;
  return n;
}

/** The bytes a set of `data:` URIs adds to a request. */
export function urlBytes(urls: Iterable<string>): number {
  let n = 0;
  for (const u of urls) n += u.length;
  return n;
}

/** Read a blob as a `data:` URI. */
function dataUrl(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error('the image could not be read'));
    r.readAsDataURL(b);
  });
}

/**
 * A file the operator attached, as the `data:` URI Chat sends: as it is
 * when small enough, else scaled to `MAX_SIDE` and encoded as JPEG (a
 * transparent image on white). An animated GIF is sent as its first frame
 * when it must be scaled.
 */
export async function prepare(file: Blob): Promise<{ media: string; url: string }> {
  const why = refusedFile(file.type);
  if (why) throw new Error(why);
  const bitmap = await createImageBitmap(file);
  try {
    const size = scaled(bitmap.width, bitmap.height);
    if (size.w === bitmap.width && size.h === bitmap.height && file.size <= KEEP_BYTES) {
      return { media: file.type, url: await dataUrl(file) };
    }
    const canvas = document.createElement('canvas');
    canvas.width = size.w;
    canvas.height = size.h;
    const g = canvas.getContext('2d');
    if (!g) throw new Error('this browser cannot scale the image');
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, size.w, size.h);
    g.drawImage(bitmap, 0, 0, size.w, size.h);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    if (!blob) throw new Error('this browser cannot encode the image');
    return { media: 'image/jpeg', url: await dataUrl(blob) };
  } finally {
    bitmap.close();
  }
}

const DB = 'voice.chat.images';
const STORE = 'images';

/**
 * Where an image's bytes are kept: IndexedDB, else memory for this visit.
 * `kept` turns false once a write is not kept (no IndexedDB, or a write
 * refused or aborted, its quota full): those images are for this visit.
 */
export class ImageStore {
  private memory = new Map<string, string>();
  private db: Promise<IDBDatabase | null>;
  kept = true;

  constructor(idb: IDBFactory | null = globalThis.indexedDB ?? null) {
    this.db = new Promise((resolve) => {
      if (!idb) {
        this.kept = false;
        return resolve(null);
      }
      try {
        const open = idb.open(DB, 1);
        open.onupgradeneeded = () => open.result.createObjectStore(STORE);
        open.onsuccess = () => {
          // a later version opened elsewhere is let through, not blocked
          open.result.onversionchange = () => open.result.close();
          resolve(open.result);
        };
        open.onerror = () => {
          this.kept = false;
          resolve(null);
        };
        open.onblocked = () => {
          this.kept = false;
          resolve(null);
        };
      } catch {
        this.kept = false;
        resolve(null);
      }
    });
  }

  /** Run one request; its result once its transaction completes, `ok` false if it did not. */
  private async tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<{ ok: boolean; value?: T }> {
    const db = await this.db;
    if (!db) return { ok: false };
    return new Promise((resolve) => {
      try {
        const t = db.transaction(STORE, mode);
        const r = run(t.objectStore(STORE));
        t.oncomplete = () => resolve({ ok: true, value: r.result });
        t.onabort = () => resolve({ ok: false });
        t.onerror = () => resolve({ ok: false });
      } catch {
        resolve({ ok: false });
      }
    });
  }

  /**
   * Keep an image: in memory at once (a turn may be sent before IndexedDB
   * has it), then in IndexedDB. Resolves whether it was kept beyond this visit.
   */
  put(id: string, url: string): Promise<boolean> {
    this.memory.set(id, url);
    return this.tx('readwrite', (s) => s.put(url, id)).then((r) => {
      if (!r.ok) this.kept = false;
      return r.ok;
    });
  }

  async get(id: string): Promise<string | undefined> {
    const m = this.memory.get(id);
    if (m) return m;
    const r = await this.tx<unknown>('readonly', (s) => s.get(id));
    const v = r.value;
    if (typeof v === 'string') this.memory.set(id, v);
    return typeof v === 'string' ? v : undefined;
  }

  /** Each of `ids` this browser holds, by id. */
  async many(ids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const id of ids) {
      const v = await this.get(id);
      if (v) out.set(id, v);
    }
    return out;
  }

  async remove(ids: string[]): Promise<void> {
    for (const id of ids) {
      this.memory.delete(id);
      await this.tx('readwrite', (s) => s.delete(id));
    }
  }
}

export const images = new ImageStore();

type Catalog = { id: string; images?: boolean }[] | undefined;
type Aliases = { resolved_aliases?: { name: string; model: string }[] } | undefined;
type Choice = { id: string; voice: { capabilities?: { images?: boolean } } };

/**
 * Whether a model of the project's takes images, its seats up or not: its
 * own list says so (through its accounts and aliases), else the catalog's
 * word, so a seat on standby or restarting still does. A catalog model of
 * the name wins over an alias of it, as the api resolves one (aliases.hl).
 */
export function takesImages(m: Choice, project: Aliases, catalog: Catalog): boolean {
  if (m.voice.capabilities?.images) return true;
  const own = catalog?.find((c) => c.id === m.id);
  if (own) return !!own.images;
  const target = project?.resolved_aliases?.find((a) => a.name === m.id)?.model;
  return !!catalog?.find((c) => c.id === target)?.images;
}

/**
 * The project's models that take images, for a chat on one that does not
 * to name: each once, by its alias where one of the project's names it
 * (shorter to choose), aliases first.
 */
export function imageReaders(choices: Choice[], project: Aliases, catalog: Catalog): string[] {
  const readers = choices.filter((m) => takesImages(m, project, catalog)).map((m) => m.id);
  // an alias a catalog model's name shadows is no alias: the api serves the catalog model
  const named = new Map((project?.resolved_aliases ?? []).filter((a) => readers.includes(a.name) && !catalog?.some((c) => c.id === a.name)).map((a) => [a.name, a.model]));
  const aliased = new Set(named.values());
  return readers
    .filter((id) => named.has(id) || !aliased.has(id))
    .sort((a, b) => Number(named.has(b)) - Number(named.has(a)) || a.localeCompare(b));
}
