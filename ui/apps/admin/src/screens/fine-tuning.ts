/**
 * Fine-tuning jobs as the admin UI reads them (docs/design/fine-tuning.md):
 * pure, so the tests read them as the screens do.
 */

/** A job as the list and the inspector read it (spec/openapi.yaml `FineTuningJob`). */
export type JobLike = {
  id: string;
  model: string;
  status: string;
  created_at: number;
  organization_id: string;
  fine_tuned_model: string | null;
  trained_tokens: number | null;
  error: { code: string; message: string } | null;
  voice: {
    placement: string | null;
    node: string | null;
    seat: string | null;
    waiting: { reason: string; message: string; progress?: { done_bytes: number; total_bytes: number } } | null;
    epochs: number | null;
    tokens: number | null;
  };
};

/** An event as the inspector reads it (`FineTuningJobEvent`). */
export type EventLike = { type: string; message: string; created_at: number; data?: unknown };

/** The status words of a job, as the instrument's tones read them. */
export function jobTone(status: string): 'quiet' | 'wait' | 'fail' {
  switch (status) {
    case 'queued':
    case 'validating_files':
    case 'running':
      return 'wait';
    case 'failed':
      return 'fail';
    default:
      return 'quiet';
  }
}

/** What a job says it is doing, in a line: why it waits (a placement, or its base fetched for it), what failed, what it made. */
export function jobLine(j: JobLike): string {
  if (j.status === 'queued') return j.voice.waiting?.message ?? 'queued';
  if (j.status === 'failed') return j.error ? `${j.error.code}: ${j.error.message}` : 'failed';
  if (j.status === 'succeeded') return j.fine_tuned_model ? `trained ${j.fine_tuned_model}` : 'succeeded';
  if (j.status === 'validating_files') return j.voice.waiting?.message ?? `validating its files on ${j.voice.node ?? 'its node'}`;
  if (j.status === 'running') {
    const of = j.voice.tokens && j.voice.epochs ? ` of ${(j.voice.tokens * j.voice.epochs).toLocaleString('en-US')}` : '';
    return `training on ${j.voice.node ?? 'its node'}: ${(j.trained_tokens ?? 0).toLocaleString('en-US')}${of} tokens`;
  }
  return j.status;
}

/** A metrics event's measures, when it carries the one named. */
function measured(e: EventLike, name: string): { step: number; value: number } | null {
  if (e.type !== 'metrics' || !e.data || typeof e.data !== 'object') return null;
  const d = e.data as Record<string, unknown>;
  const step = d.step;
  const value = d[name];
  return typeof step === 'number' && typeof value === 'number' ? { step, value } : null;
}

/**
 * The loss curves of a job's events (any order: the list is the newest
 * first): its training loss and its loss on the validation file, each by
 * step, in step order, each step once (a step trained again after a resume
 * keeps its latest).
 */
export function lossCurves(events: EventLike[]): { train: { step: number; value: number }[]; valid: { step: number; value: number }[] } {
  const oldest = [...events].sort((a, b) => a.created_at - b.created_at);
  const curve = (name: string) => {
    const by = new Map<number, number>();
    for (const e of oldest) {
      const m = measured(e, name);
      if (m) by.set(m.step, m.value);
    }
    return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([step, value]) => ({ step, value }));
  };
  return { train: curve('train_loss'), valid: curve('valid_loss') };
}

/**
 * A training placement's jobs: the one it runs, and those waiting for it in
 * the order they will be taken (the oldest first), those whose base is one
 * of its `models`, or any when it lists none (it takes any base voice
 * trains whose figure it holds). A queued job may wait for another
 * placement of its base as well; it is listed under each.
 */
export function placementQueue<J extends JobLike>(jobs: J[], placement: string, models: string[]): { running: J | undefined; waiting: J[] } {
  const running = jobs.find((j) => (j.status === 'validating_files' || j.status === 'running') && j.voice.placement === placement);
  const waiting = jobs
    .filter((j) => j.status === 'queued' && (models.length === 0 || models.includes(j.model)))
    .sort((a, b) => a.created_at - b.created_at);
  return { running, waiting };
}

/** Points of a curve as an SVG polyline's, scaled into `w` by `h`, the lowest loss at the bottom. */
export function polyline(points: { step: number; value: number }[], w: number, h: number, steps: [number, number], values: [number, number]): string {
  const [s0, s1] = steps;
  const [v0, v1] = values;
  const x = (s: number) => (s1 > s0 ? ((s - s0) / (s1 - s0)) * w : w / 2);
  const y = (v: number) => (v1 > v0 ? h - ((v - v0) / (v1 - v0)) * h : h / 2);
  return points.map((p) => `${x(p.step).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
}
