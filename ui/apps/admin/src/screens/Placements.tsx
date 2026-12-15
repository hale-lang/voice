import { useEffect, useState } from 'react';
import { Panel, Table, Status, Loading, Unavailable, Missing, Contained, Kv, Mono, Form, Field, TextInput, NumberInput, Select, Checkbox, Button, Confirm, when, bytes } from '@hale/components';
import { useGet, useNodes, useRecipes, type Placement, type Schemas } from '../api/client';
import { useWrite } from '../api/mutate';
import type { ScreenProps } from '../App';
import { go, href } from '../route';
import { readout } from '../readout';
import { NodeMemory } from '../FleetMemory';
import { isDynamic, isTraining, placementSeatRefs, placementState, type SeatReport } from './placement-state';
import { EMPTY_FORM, MODELS_MAX, TENURE_MINUTES, kindOf, notReady, pick, placementBody, placementRow, trainableModels, trainerRuntimes, type PlaceForm } from './place-form';
import { sinceExact } from '../seat-since';
import { ScheduleGlance, SchedulePanels, ScheduleSummary, useSchedules } from './PlacementSchedule';
import { jobLine, jobTone, placementQueue } from './fine-tuning';

type PlacementModel = Schemas['PlacementModel'];

/**
 * A model put on nodes: voice picks the variant and runtime that fit the
 * nodes' hardware, fetches them, and runs the server as a seat on the
 * leader; across two nodes, a seat on the follower runs the other half.
 * A dynamic placement hands a node several models, a seat on standby each,
 * and voice's scheduler runs one at a time. A training placement hands a
 * node to the jobs voice trains, one run at a time, on the bases it lists
 * (or any trainable base), its one seat idle until a job's base is fetched
 * for its run; it serves none. Each placement's seats are
 * shown as their nodes report them: up, starting and how far, on standby,
 * or why no seat serves it. A dynamic one says the model it runs (or
 * idle) and how many callers wait for its models; opened, its schedule:
 * its tenure counting down, the scheduler's next choice, each model's
 * queue, the interests waiting and the scheduler's recent decisions.
 */
export function Placements({ route, setInspector }: ScreenProps) {
  const selected = route.parts[1];
  const q = useGet('/admin/v1/placements');
  const nodes = useNodes();
  const placement = q.data?.data.find((p) => p.id === selected);
  const creating = selected === 'new';
  // the form's kind, when a link names one (`new?kind=dynamic`)
  const kind = kindOf(route.query.get('kind') ?? '');
  const seatAt = (ref: string) => { const [n] = (ref ?? '').split('/'); return nodes.data?.data.find((x) => x.id === n)?.seats.find((s) => s.ref === ref); };
  // every dynamic placement's schedule, read only while one is listed
  const schedules = useSchedules(q.data?.data.some(isDynamic) ?? false);

  useEffect(() => {
    setInspector(creating ? <PlacementForm key={kind} kind={kind} /> : placement ? <PlacementInspector placement={placement} /> : null);
  }, [creating, kind, placement, setInspector]);

  if (q.isPending) return <Loading what="placements" />;
  if (q.isError) return <Unavailable what="Placements" detail={q.error.message} />;
  if (selected && !creating && !placement) return <Missing what={`placement ${selected}`} />;

  return (
    <>
      <h1>Placements</h1>
      <Panel title="Placements" readout={readout(q, `${q.data.data.length} placements`)}>
        <Table<Placement>
          rows={q.data.data}
          rowKey={(p) => p.id}
          selectedKey={selected}
          onSelect={(p) => go('placements', p.id)}
          columns={[
            { key: 'id', header: 'Placement', render: (p) => <Mono>{p.id}</Mono> },
            { key: 'kind', header: 'Kind', render: (p) => p.kind ?? 'pinned' },
            { key: 'model', header: 'Model', render: (p) => <ModelsCell p={p} schedules={schedules} /> },
            { key: 'nodes', header: 'Nodes', render: (p) => p.nodes.join(', ') },
            { key: 'variant', header: 'Variant · runtime', render: (p) => placementRow(p).form },
            { key: 'account', header: 'Account', render: (p) => <Mono>{p.account}</Mono> },
            { key: 'seat', header: 'Seat', render: (p) => <Seats p={p} seatAt={seatAt} ready={nodes.isSuccess} /> },
          ]}
          empty="Nothing placed. Place a catalog model that names a recipe on a node."
        />
        <p style={{ marginBottom: 0 }}>
          <Button onClick={() => go('placements', 'new')} tone="primary">place a model</Button>
        </p>
        {!q.data.data.some(isDynamic) && (
          <p className="faint" style={{ marginBottom: 0 }}>
            No placement is dynamic: one hands a node up to {MODELS_MAX} models, and voice's scheduler runs one at a time, by what callers ask for, each for its tenure.{' '}
            <a href={`${href('placements', 'new')}?kind=dynamic`}>Place one</a> of kind dynamic: a node, its models, a tenure.
          </p>
        )}
      </Panel>
      {placement && isDynamic(placement) && (
        <Contained what={`The schedule of ${placement.id}`} resetKey={placement}>
          <SchedulePanels id={placement.id} />
        </Contained>
      )}
    </>
  );
}

/**
 * A placement's seats, as one state: up; starting, and how far (fetching,
 * loading the model); or why no seat serves it.
 */
export function Seats({ p, seatAt, ready = true }: { p: Placement; seatAt: (ref: string) => SeatReport | undefined; ready?: boolean }) {
  if (!ready) return <span className="faint">–</span>;
  const st = placementState(p, seatAt);
  const tone = st.state === 'up' || st.state === 'standby' ? 'quiet' : st.state === 'starting' ? 'wait' : 'fail';
  // the exact time each seat's state began, on hover
  const exact = placementSeatRefs(p)
    .map((ref) => seatAt(ref))
    .flatMap((s) => (s?.since ? [`${s.ref} ${sinceExact(s.since)}`] : []))
    .join('; ');
  return (
    <>
      <Status tone={tone} label={st.label} title={exact || undefined} />
      {st.detail && <span className="muted" title={exact || undefined}>: {st.detail}</span>}
    </>
  );
}

/**
 * A placement's model column: its models; a dynamic one's active model, or
 * idle until its scheduler starts one, and how many callers wait; a
 * training one's bases said so, or any trainable base when it lists none.
 */
function ModelsCell({ p, schedules }: { p: Placement; schedules: ReturnType<typeof useSchedules> }) {
  const row = placementRow(p);
  return (
    <>
      {row.anyBase ? <span>any trainable base</span> : <Mono>{row.models.join(', ')}</Mono>}
      {row.dynamic && <ScheduleGlance p={p} schedules={schedules} />}
      {row.training && <span className="muted"> · {row.anyBase ? 'its jobs train' : 'bases its jobs train'}</span>}
    </>
  );
}

function PlacementInspector({ placement: p }: { placement: Placement }) {
  const w = useWrite();
  const nodes = useNodes();
  const seatAt = (ref: string) => nodes.data?.data.find((x) => x.id === ref.split('/')[0])?.seats.find((s) => s.ref === ref);
  const seatLink = (ref: string) => { const [node, seat] = ref.split('/'); return <a href={href('nodes', node ?? '', seat ?? '')}><Mono>{ref}</Mono></a>; };
  const dynamic = isDynamic(p);
  const training = isTraining(p);
  const several = dynamic || training;
  const models = (p.models ?? []) as PlacementModel[];
  const pinnedRows = several ? [] : [
    { k: 'model', v: <a href={href('models', p.model ?? '')}><Mono>{p.model}</Mono></a> },
    { k: 'recipe', v: <a href={href('recipes', p.recipe ?? '')}><Mono>{p.recipe}</Mono></a> },
    { k: 'variant', v: <><Mono>{p.variant}</Mono> <span className="muted">· chosen by the {p.chosen_by}</span></> },
    { k: 'runtime', v: <a href={href('runtimes', p.runtime ?? '')}><Mono>{p.runtime}</Mono></a> },
  ];
  const dynamicRows = !dynamic ? [] : [
    { k: 'kind', v: <>dynamic <span className="muted">· voice's scheduler runs one of its models at a time</span></> },
    ...models.map((m) => ({ k: m.model, v: <><Mono>{m.variant}</Mono> under <a href={href('runtimes', m.runtime)}><Mono>{m.runtime}</Mono></a> <span className="muted">· {bytes(m.held_bytes)} · seat </span>{seatLink(m.seat)}</> })),
  ];
  // a training placement's seat's base now: the run's, or the last run's kept
  const base = training && p.seat ? seatAt(p.seat)?.base : undefined;
  const trainingRows = !training ? [] : [
    { k: 'kind', v: <>training <span className="muted">· voice's jobs train its bases, one run at a time; it serves none of them</span></> },
    { k: 'trainer', v: <a href={href('runtimes', p.runtime ?? '')}><Mono>{p.runtime}</Mono></a> },
    ...(models.length === 0
      ? [{ k: 'bases', v: <>any trainable base <span className="muted">· a catalog model voice trains whose training figure it holds the memory for</span></> }]
      : models.map((m) => ({ k: m.model, v: <><Mono>{m.variant}</Mono> <span className="muted">· {bytes(m.held_bytes)} to train</span></> }))),
    { k: 'base now', v: base ? <><Mono>{base}</Mono> <span className="muted">· fetched for its run, kept after it</span></> : <span className="faint">none: idle, fetched when a job is given it</span> },
  ];
  return (
    <>
      <h2 style={{ marginBottom: 'var(--space-3)' }}>
        <Mono>{p.id}</Mono>
      </h2>
      <div style={{ marginBottom: 'var(--space-4)' }}>
        <NodeMemory ids={p.nodes} lit={p.id} compact />
      </div>
      <Kv
        rows={[
          ...pinnedRows,
          ...dynamicRows,
          ...trainingRows,
          { k: 'nodes', v: p.nodes.join(', ') },
          { k: 'state', v: <Seats p={p} seatAt={seatAt} ready={nodes.isSuccess} /> },
          ...(p.seat ? [{ k: 'seat', v: seatLink(p.seat) }] : []),
          ...(p.follower_seat ? [{ k: 'follower', v: <>{seatLink(p.follower_seat)} <span className="muted">· runs the other half, serves nothing itself</span></> }] : []),
          { k: 'account', v: <><Mono>{p.account}</Mono>{training && <span className="muted"> · what its runs spend</span>}</> },
          ...(several ? [] : [{ k: 'cache', v: p.cache_tokens ? `${p.cache_tokens.toLocaleString()} tokens, shared by the conversations it holds` : <span className="faint">32k, placed before voice sized it</span> }]),
          { k: 'holds', v: p.held_bytes ? <>{bytes(p.held_bytes)} of {p.nodes.length > 1 ? `each of ${p.nodes.join(' and ')}'s` : `${p.leader}'s`} memory for models{dynamic ? <span className="muted"> · its largest model's, one running at a time</span> : training ? <span className="muted"> · the largest training figure it allows, one run at a time</span> : p.reserved_bytes ? <span className="muted"> · {bytes(p.reserved_bytes)} reserved, the rest its server's</span> : null}</> : '–' },
          { k: 'placed', v: when(p.created_at) },
        ]}
      />
      {dynamic && <ScheduleSummary key={p.id} id={p.id} />}
      {training && <TrainingQueue placement={p.id} models={models.map((m) => m.model)} />}
      {(p.fit ?? []).length > 0 && (
        <>
          <h3 style={{ margin: 'var(--space-4) 0 var(--space-2)' }}>Fit on {p.nodes.join(' and ')}</h3>
          <Kv rows={(p.fit ?? []).map((f) => ({ k: f.variant, v: <span className={f.fits ? undefined : 'muted'}>{f.fits ? `fits, under ${f.runtime}` : f.reason}</span> }))} />
        </>
      )}
      <p style={{ marginTop: 'var(--space-4)' }}>
        <Confirm label="remove" confirm={training ? 'remove: its seat stops, and a job it runs fails' : several ? `remove: its ${models.length} seats stop` : p.follower_seat ? 'remove: both its seats stop' : 'remove: its seat stops serving'} onConfirm={async () => { const x = await w.write('delete', '/admin/v1/placements/{placement}', { params: { path: { placement: p.id } } }); if (x) go('placements'); }} />
      </p>
      {w.pending && <p className="c-wait">Proposed, pending review: {w.pending}</p>}
      {w.error && <p className="c-fail">{w.error}</p>}
    </>
  );
}

/**
 * A training placement's jobs: the one it runs (and, while its node fetches
 * its base, how far), and those waiting for one of its bases (any, when it
 * lists none), the oldest first, each saying what it waits for.
 */
function TrainingQueue({ placement, models }: { placement: string; models: string[] }) {
  const q = useGet('/admin/v1/fine-tuning/jobs', { params: { query: { limit: 100 } } });
  if (!q.isSuccess) return null;
  const { running, waiting } = placementQueue(q.data.data, placement, models);
  const job = (id: string) => <a href={href('fine-tuning', id)}><Mono>{id}</Mono></a>;
  return (
    <>
      <h3 style={{ margin: 'var(--space-4) 0 var(--space-2)' }}>Jobs</h3>
      <Kv
        rows={[
          { k: 'running', v: running ? <>{job(running.id)} <Mono>{running.model}</Mono> <Status tone={jobTone(running.status)} label={running.status} /> <span className="muted">· {jobLine(running)}</span></> : <span className="faint">none: its seat stands by</span> },
          ...(waiting.length === 0
            ? [{ k: 'waiting', v: <span className="faint">none</span> }]
            : waiting.map((j, i) => ({ k: i === 0 ? 'waiting' : '', v: <>{job(j.id)} <Mono>{j.model}</Mono> <span className="muted">· {jobLine(j)}</span></> }))),
        ]}
      />
    </>
  );
}

function PlacementForm({ kind }: { kind: PlaceForm['kind'] }) {
  const w = useWrite();
  const catalog = useGet('/admin/v1/models');
  const recipes = useRecipes();
  const runtimes = useGet('/admin/v1/runtimes');
  const nodes = useNodes();
  const accounts = useGet('/admin/v1/accounts');
  const [f, setF] = useState<PlaceForm>({ ...EMPTY_FORM, kind });
  const set = (x: Partial<PlaceForm>) => setF({ ...f, ...x });
  // a local catalog model that names a recipe: its weights are what is placed
  const placeable = (catalog.data?.data ?? []).filter((m) => m.recipe);
  const recipe = recipes.data?.data.find((r) => r.id === placeable.find((m) => m.id === f.model)?.recipe);
  const live = (nodes.data?.data ?? []).filter((n) => n.status !== 'revoked');
  const waiting = notReady(f);
  const dynamic = f.kind === 'dynamic';
  const training = f.kind === 'training';
  const several = dynamic || training;
  // a training placement's bases: catalog models whose recipe has a variant that carries a training figure
  const trainable = trainableModels(placeable, recipes.data?.data ?? []);
  const offered = training ? trainable : placeable;
  // and its trainer: voice's, a runtime whose server is unsloth
  const trainers = trainerRuntimes(runtimes.data?.data ?? []);
  return (
    <>
      <h2 style={{ marginBottom: 'var(--space-3)' }}>Place a model</h2>
      <Form
        error={w.error}
        onSubmit={async () => {
          const r = await w.write('post', '/admin/v1/placements', { body: placementBody(f) });
          if (r && 'id' in r) go('placements', r.id);
        }}
        actions={
          <>
            <Button type="submit" tone="primary" disabled={w.busy || !!waiting}>place</Button>
            <Button onClick={() => go('placements')}>cancel</Button>
            {waiting && <span className="faint">{waiting}</span>}
          </>
        }
      >
        <Field label="kind" help="pinned: one model, always running; dynamic: voice's scheduler runs one of several on a node, by what callers ask for; training: voice's jobs train on a node, one run at a time, each fetching its base as it starts">
          <Select value={f.kind} onChange={(v) => set({ kind: kindOf(v), models: [] })} options={[{ value: 'pinned' }, { value: 'dynamic' }, { value: 'training' }]} />
        </Field>
        <Field label="id" required help={training ? 'its one seat is named <id>-1 on the node' : several ? 'its seats are named <id>-1, <id>-2, … on the node' : "the seat's name on the node, too"}>
          <TextInput mono value={f.id} onChange={(v) => set({ id: v })} required pattern={several ? '^[a-z0-9][a-z0-9-]{0,60}$' : '^[a-z0-9][a-z0-9-]{0,62}$'} placeholder={training ? 'training-on-node-a' : dynamic ? 'models-on-node-a' : 'qwen-on-node-a'} />
        </Field>
        {several ? (
          <>
            <Field
              label={training ? 'bases' : 'models'}
              required={!training}
              help={
                training
                  ? `catalog models whose recipe carries a training figure, at most ${MODELS_MAX}, each fitted to the node by that figure; none for any trainable base that fits the node. A base is fetched when a job of it runs`
                  : `catalog models that name a recipe, at most ${MODELS_MAX}: each fitted to the node and fetched, one running at a time`
              }
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-1)' }}>
                {offered.map((m) => (
                  <Checkbox key={m.id} checked={f.models.includes(m.id)} onChange={(c) => set({ models: pick(f.models, m.id, c) })} label={`${m.id} · ${m.recipe}`} />
                ))}
                {training && offered.length === 0 && <span className="faint">no catalog model's recipe carries a training figure</span>}
              </div>
            </Field>
            <Field label="node" required help={training ? 'the node its runs take, which must say it keeps training seats' : 'the node the scheduler runs them on'}>
              <Select value={f.node} onChange={(v) => set({ node: v })} options={live.map((n) => ({ value: n.id, label: `${n.id}${n.hardware ? '' : ' (no hardware measured)'}` }))} required empty="" />
            </Field>
          </>
        ) : (
          <>
            <Field label="model" required help="a catalog model that names a recipe">
              <Select value={f.model} onChange={(v) => set({ model: v, variant: '' })} options={placeable.map((m) => ({ value: m.id, label: `${m.id} · ${m.recipe}` }))} required empty="" />
            </Field>
            <Field label="nodes" required help="the first is the leader, which serves; a second, cabled to it with its link checked, takes the other half of a model too large for one">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-1)' }}>
                {live.map((n) => (
                  <Checkbox key={n.id} checked={f.nodes.includes(n.id)} onChange={(c) => set({ nodes: c ? [...f.nodes, n.id] : f.nodes.filter((x) => x !== n.id) })} label={`${n.id}${n.hardware ? '' : ' (no hardware measured)'}`} />
                ))}
              </div>
            </Field>
          </>
        )}
        <Field label="account" required help={training ? 'what its runs spend' : dynamic ? 'what its seats spend' : 'what the seat spends'}>
          <Select value={f.account} onChange={(v) => set({ account: v })} options={(accounts.data?.data ?? []).filter((a) => a.status === 'active').map((a) => ({ value: a.id, label: `${a.id} · ${a.billing}` }))} required empty="" />
        </Field>
        {training ? (
          <Field label="trainer" help="the runtime its jobs train under, pinned; empty lets voice pick one the node runs">
            <Select value={f.trainer} onChange={(v) => set({ trainer: v })} options={trainers.map((r) => ({ value: r.id }))} empty="voice picks" />
          </Field>
        ) : dynamic ? (
          <Field label="tenure" help="minutes a model the scheduler starts holds the node before it chooses again: 15 to 1440, an hour unless you say">
            <NumberInput value={f.tenureMinutes} onChange={(v) => set({ tenureMinutes: v })} min={TENURE_MINUTES.min} max={TENURE_MINUTES.max} step={1} />
          </Field>
        ) : (
          <>
            <Field label="variant" help="empty lets voice pick the one that fits">
              <Select value={f.variant} onChange={(v) => set({ variant: v })} options={(recipe?.variants ?? []).map((v) => ({ value: v.id, label: `${v.id} (${v.format})` }))} empty="voice picks" />
            </Field>
            <Field label="runtime" help="empty lets voice pick one the node can run">
              <Select value={f.runtime} onChange={(v) => set({ runtime: v })} options={(runtimes.data?.data ?? []).map((r) => ({ value: r.id }))} empty="voice picks" />
            </Field>
          </>
        )}
      </Form>
    </>
  );
}
