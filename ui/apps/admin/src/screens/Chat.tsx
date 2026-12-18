import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Panel, Field, TextArea, TextInput, NumberInput, Select, Checkbox, Button, Confirm, Empty, Mono, micros, count, ago, bytes } from '@hale/components';
import { api, describe, useGet, type CatalogModel, type Project } from '../api/client';
import { operatorToken } from '../api/token';
import type { ScreenProps } from '../App';
import { go, href } from '../route';
import { Fold } from '../peek';
import { chats, useChats, isRunning, save, remove, stop, answer } from '../chat/run';
import { newConversation, newId, titleFrom, type Conversation, type Message, type Options } from '../chat/store';
import { Markdown, CopyButton } from '../chat/MarkdownView';
import { webFetchOffered } from '../chat/tools';
import { ACCEPTED, images, imageReaders, prepare, refBytes, REQUEST_IMAGE_BYTES, takesImages, type ImageRef } from '../chat/images';
import type { FetchStep } from '../chat/responses';
import s from '../chat/Chat.module.css';

/** The project a new chat starts in: the one used last, in this browser. */
const LAST_PROJECT = 'voice.chat.project';

function lastProject(): string {
  try {
    return localStorage.getItem(LAST_PROJECT) ?? '';
  } catch {
    return '';
  }
}

function keepProject(p: string): void {
  try {
    localStorage.setItem(LAST_PROJECT, p);
  } catch {
    // for this visit
  }
}

/**
 * Chat: the operator asks a model as a project's caller would. Each
 * request is the caller plane's own `/v1/responses`, streamed, charged to
 * the chat's project (its limits, its budget, its usage records) under
 * the project's operator key. The conversations are this browser's alone.
 */
export function Chat({ route }: ScreenProps) {
  useChats();
  const selected = route.parts[1];
  const list = chats.list();
  const conv = selected ? chats.get(selected) : undefined;
  const projects = useGet('/admin/v1/projects');
  const active = (projects.data?.data ?? []).filter((p) => p.status === 'active');

  const start = () => {
    const p = active.find((x) => x.id === (conv?.project ?? lastProject()))?.id ?? active[0]?.id ?? '';
    const c = newConversation(p, conv?.project === p ? conv.model : '');
    save(c);
    go('chat', c.id);
  };

  return (
    <>
      <h1>Chat</h1>
      <div className={s.layout}>
        <aside className={s.side}>
          <Panel title="Conversations" readout={`${list.length} kept · ${chats.persisted ? 'this browser' : 'this visit only'}`}>
            <p style={{ marginTop: 0 }}>
              <Button tone="primary" onClick={start} disabled={!active.length}>new chat</Button>
            </p>
            {!chats.persisted && <p className="c-wait" style={{ fontSize: 'var(--size-sm)' }}>◐ this browser keeps nothing: the conversations last this visit</p>}
            <Conversations list={list} selected={selected} />
          </Panel>
        </aside>
        <section className={s.main}>
          {projects.isError ? (
            <p className="c-fail">✕ projects are unavailable: {projects.error.message}</p>
          ) : !conv ? (
            <Empty>{selected ? `No conversation ${selected} in this browser. ` : ''}Start a new chat: it is charged to a project, as that project's callers' requests are.</Empty>
          ) : (
            <Thread key={conv.id} conv={conv} projects={active} />
          )}
        </section>
      </div>
    </>
  );
}

/** The conversations, the latest first: each a line to open, rename or delete. */
function Conversations({ list, selected }: { list: Conversation[]; selected?: string }) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const [name, setName] = useState('');
  if (!list.length) return <p className="faint">No conversations yet.</p>;
  return (
    <ul className={s.list}>
      {list.map((c) => (
        <li key={c.id} className={c.id === selected ? s.selected : undefined}>
          {renaming === c.id ? (
            <form
              className={s.rename}
              onSubmit={(e) => {
                e.preventDefault();
                save({ ...c, title: name.trim() || c.title });
                setRenaming(null);
              }}
            >
              <TextInput value={name} onChange={setName} />
              <Button type="submit">save</Button>
              <Button onClick={() => setRenaming(null)}>cancel</Button>
            </form>
          ) : (
            <>
              <a href={href('chat', c.id)} className={s.item}>
                <span className={s.itemTitle}>
                  {isRunning(c.id) && <span className="c-active pulse">● </span>}
                  {c.title}
                </span>
                <span className="faint mono">{c.project || 'no project'} · {c.model || 'no model'} · {ago(new Date(c.updated).toISOString())}</span>
              </a>
              {c.id === selected && (
                <span className={s.itemActions}>
                  <button
                    type="button"
                    className={s.quiet}
                    onClick={() => {
                      setName(c.title);
                      setRenaming(c.id);
                    }}
                  >
                    rename
                  </button>
                  <Confirm
                    label="delete"
                    confirm="delete it"
                    onConfirm={() => {
                      remove(c.id);
                      go('chat');
                    }}
                  />
                </span>
              )}
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

/** The models the project may name (`/v1/models`, as charged to it): aliases among them. */
function useProjectModels(project: string) {
  return useQuery({
    queryKey: ['/v1/models', { project }],
    enabled: !!project,
    queryFn: async () => {
      const r = await api.GET('/v1/models', {
        params: { header: { 'Voice-Project': project } },
        headers: { authorization: `Bearer ${operatorToken() ?? ''}` },
      });
      if (r.error !== undefined || r.data === undefined) throw new Error(describe(r.error, r.response.status));
      return r.data.data;
    },
  });
}

/** Whether a model reasons: the catalog's word for it, through the project's alias when it is one. */
function reasons(model: string, project: Project | undefined, catalog: CatalogModel[] | undefined): boolean | undefined {
  if (!catalog) return undefined;
  const target = project?.resolved_aliases?.find((a) => a.name === model)?.model ?? model;
  return catalog.find((m) => m.id === target)?.reasoning;
}


/** An image attached to the draft: its ref, and its bytes to show and keep. */
type Attached = { ref: ImageRef; url: string };

/** A message's image, read back from this browser's store. */
function Thumb({ r }: { r: ImageRef }) {
  // undefined while it is read, null when this browser does not hold it
  const [url, setUrl] = useState<string | null | undefined>();
  useEffect(() => {
    let live = true;
    void images.get(r.id).then((u) => live && setUrl(u ?? null));
    return () => {
      live = false;
    };
  }, [r.id]);
  if (url) return <img className={s.thumb} src={url} alt={r.name} title={r.name} />;
  return <span className={`${s.thumb} faint`} title={r.name}>{url === null ? `${r.name} · not in this browser` : r.name}</span>;
}

function Thread({ conv, projects }: { conv: Conversation; projects: Project[] }) {
  const models = useProjectModels(conv.project);
  const catalog = useGet('/admin/v1/models');
  const tools = useGet('/admin/v1/tools');
  const project = projects.find((p) => p.id === conv.project);
  const busy = isRunning(conv.id);
  const [draft, setDraft] = useState('');
  const [attached, setAttached] = useState<Attached[]>([]);
  const [imageErrors, setImageErrors] = useState<string[]>([]);
  // images kept for this visit alone (IndexedDB refused a write, or is absent)
  const [imagesKept, setImagesKept] = useState(images.kept);
  const picker = useRef<HTMLInputElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const last = conv.messages.at(-1);

  // the newest words in view as they come, the page itself left where it is
  useEffect(() => {
    const p = pane.current;
    if (p) p.scrollTop = p.scrollHeight;
  }, [conv.messages.length, last?.text.length, last?.reasoning?.length]);

  // a chat with no model takes the project's first one that can answer:
  // a text model, not one that answers decisions, transcriptions or images
  const choices = useMemo(() => (models.data ?? []).filter((m) => (m.voice.contract ?? 'generative') === 'generative'), [models.data]);
  useEffect(() => {
    if (!conv.model && choices.length) save({ ...conv, model: (choices.find((m) => m.voice.available) ?? choices[0]!).id });
  }, [conv, choices]);
  // the hosted web fetch: offered where the operator has it on and the model takes tools
  const fetchOffered = webFetchOffered(tools.data, choices.find((m) => m.id === conv.model));
  const webFetch = fetchOffered && !!conv.options.web_fetch;

  // images: offered for a model of the project's whose seats take them,
  // up now (its own list says, through its accounts and aliases) or not
  // (the catalog's word, so a seat on standby or restarting still does)
  const projectModel = choices.find((m) => m.id === conv.model);
  const imagesOffered = !!projectModel && takesImages(projectModel, project, catalog.data?.data);
  // where they are not, the models of the project's that would take them;
  // said only once both lists are in, so it never says none while they load
  const listsIn = !!models.data && !!catalog.data;
  const readers = imagesOffered || !listsIn ? [] : imageReaders(choices, project, catalog.data?.data);
  const earlier = conv.messages.flatMap((m) => m.images ?? []);
  const pending = refBytes(attached.map((a) => a.ref));
  const tooMany = earlier.length + attached.length > 0 && refBytes(earlier) + pending > REQUEST_IMAGE_BYTES;
  const attach = async (files: File[]) => {
    const errors: string[] = [];
    for (const f of files) {
      try {
        const p = await prepare(f);
        const ref: ImageRef = { id: newId('img'), name: f.name || 'pasted image', media: p.media, bytes: p.url.length };
        setAttached((a) => [...a, { ref, url: p.url }]);
      } catch (e) {
        errors.push(`${f.name || 'pasted image'}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    setImageErrors(errors);
  };
  const onPaste = (e: ClipboardEvent<HTMLDivElement>) => {
    // words copied with a picture of them (a document's or a spreadsheet's,
    // HTML and words both) paste as words; a copied file's name alone, or a
    // web page's image (HTML of the <img>, no words), pastes as the image
    if (e.clipboardData.types.includes('text/html') && e.clipboardData.getData('text/plain').trim()) return;
    const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
    if (!imagesOffered || !files.length) return;
    e.preventDefault();
    void attach(files);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    const files = [...e.dataTransfer.files];
    if (!imagesOffered || !files.length) return;
    e.preventDefault();
    void attach(files);
  };

  const send = () => {
    const text = draft.trim();
    if ((!text && !attached.length) || busy || !conv.project || !conv.model) return;
    if (attached.length && !imagesOffered) return;
    if (tooMany) return;
    const refs = attached.map((a) => a.ref);
    const user: Message = { id: newId('msg'), role: 'user', text, at: Date.now(), ...(refs.length ? { images: refs } : {}) };
    const first = !conv.messages.some((m) => m.role === 'user');
    // the store holds each image in memory at once, so the turn goes now;
    // whether IndexedDB kept it beyond this visit is said when it answers
    for (const a of attached) {
      void images.put(a.ref.id, a.url).then((ok) => {
        if (!ok) setImagesKept(false);
      });
    }
    save({ ...conv, title: first && conv.title === 'new chat' ? titleFrom(text || refs[0]?.name || '') : conv.title, messages: [...conv.messages, user] });
    setDraft('');
    setAttached([]);
    setImageErrors([]);
    void answer(conv.id, webFetch);
  };
  const regenerate = () => {
    if (busy || last?.role !== 'assistant') return;
    save({ ...conv, messages: conv.messages.slice(0, -1) });
    void answer(conv.id, webFetch);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && (e.target as HTMLElement).tagName === 'TEXTAREA') {
      e.preventDefault();
      send();
    }
  };

  const totals = conv.messages.reduce(
    (t, m) => ({ input: t.input + (m.answer?.usage?.input ?? 0), output: t.output + (m.answer?.usage?.output ?? 0), micros: t.micros + (m.answer?.priceMicros ?? 0) }),
    { input: 0, output: 0, micros: 0 },
  );
  const turns = conv.messages.filter((m) => m.role === 'user').length;
  const modelOptions = choices.map((m) => ({ value: m.id, label: `${m.id}${m.voice.available ? '' : ' · no seat up now'}` }));
  if (conv.model && !modelOptions.some((o) => o.value === conv.model)) modelOptions.unshift({ value: conv.model, label: `${conv.model} · not ${conv.project}'s` });

  return (
    <div className={s.threadLayout}>
      <div className={s.thread}>
        <div className={s.head}>
          <h2>{conv.title}</h2>
          <span className="readout">
            {turns} turn{turns === 1 ? '' : 's'} · {count(totals.input)} in · {count(totals.output)} out · {micros(totals.micros)}
          </span>
        </div>
        <div className={s.pickers}>
          <Field label="project">
            <Select
              value={conv.project}
              onChange={(p) => {
                keepProject(p);
                save({ ...conv, project: p });
              }}
              options={projects.map((p) => ({ value: p.id, label: p.name === p.id ? p.id : `${p.id} · ${p.name}` }))}
              empty={conv.project ? undefined : 'choose a project'}
            />
          </Field>
          <Field label="model">
            {models.isError ? (
              <span className="c-fail">✕ {models.error.message}</span>
            ) : (
              <Select value={conv.model} onChange={(m) => save({ ...conv, model: m })} options={modelOptions} empty={conv.model ? undefined : models.isPending ? 'reading…' : 'choose a model'} />
            )}
          </Field>
        </div>
        <div className={s.messages} ref={pane}>
          {!conv.messages.length && <p className="faint">Ask something. The request goes to <Mono>/v1/responses</Mono> as {conv.project || 'a project'}'s, charged to it, and voice keeps no copy of the conversation.</p>}
          {conv.messages.map((m, i) =>
            m.role === 'user' ? (
              <div key={m.id} className={`${s.bubble} ${s.user}`}>
                {!!m.images?.length && (
                  <div className={s.thumbs}>
                    {m.images.map((r) => (
                      <Thumb key={r.id} r={r} />
                    ))}
                  </div>
                )}
                {m.text && <div className={s.plain}>{m.text}</div>}
              </div>
            ) : (
              <AnswerView key={m.id} m={m} streaming={busy && i === conv.messages.length - 1} last={i === conv.messages.length - 1} onRegenerate={regenerate} busy={busy} />
            ),
          )}
        </div>
        <div className={s.composer} onKeyDown={onKey} onPaste={onPaste} onDragOver={(e) => imagesOffered && e.preventDefault()} onDrop={onDrop}>
          {!!attached.length && (
            <div className={s.thumbs}>
              {attached.map((a) => (
                <span key={a.ref.id} className={s.attached}>
                  <img className={s.thumb} src={a.url} alt={a.ref.name} title={a.ref.name} />
                  <button type="button" className={s.unattach} aria-label={`remove ${a.ref.name}`} onClick={() => setAttached((x) => x.filter((y) => y.ref.id !== a.ref.id))}>
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          {(attached.length > 0 || earlier.length > 0) && !imagesOffered && (
            <p className="c-wait" role="status" style={{ margin: 0 }}>
              ◐ {conv.model} takes no images{attached.length ? ': remove them, or choose' : ', and this chat carries some: choose'} a model that takes images, or start a new chat
            </p>
          )}
          {tooMany && (
            <p className="c-wait" role="status" style={{ margin: 0 }}>
              ◐ this chat's images are more than one request carries: remove some, or start a new chat
            </p>
          )}
          {!imagesKept && (attached.length > 0 || earlier.length > 0) && (
            <p className="c-wait" role="status" style={{ margin: 0 }}>
              ◐ this browser did not keep the images: they last this visit
            </p>
          )}
          {imageErrors.map((e) => (
            <p key={e} className="c-fail" role="alert" style={{ margin: 0 }}>
              ✕ {e}
            </p>
          ))}
          <TextArea
            value={draft}
            onChange={setDraft}
            rows={3}
            placeholder={conv.model ? `Message ${conv.model} · Enter sends, Shift+Enter a new line${imagesOffered ? ' · paste or drop images' : ''}` : 'choose a model first'}
          />
          <div className={s.composerRow}>
            <span className="faint" style={{ fontSize: 'var(--size-xs)' }}>
              charged to <Mono>{conv.project || '–'}</Mono> as its operator key
            </span>
            <span className={s.composerActions}>
              {!imagesOffered && listsIn && conv.model && (
                <span className="faint" style={{ fontSize: 'var(--size-xs)' }} title={readers.length ? `choose ${readers.join(' or ')} to attach images` : undefined}>
                  {readers.length ? <>no images with {conv.model} · <Mono>{readers.join(', ')}</Mono> take{readers.length === 1 ? 's' : ''} them</> : <>no model here takes images</>}
                </span>
              )}
              {imagesOffered && (
                <>
                  <input
                    ref={picker}
                    type="file"
                    accept={ACCEPTED.join(',')}
                    multiple
                    hidden
                    onChange={(e) => {
                      if (e.target.files) void attach([...e.target.files]);
                      e.target.value = '';
                    }}
                  />
                  <Button onClick={() => picker.current?.click()} disabled={busy}>
                    attach image
                  </Button>
                </>
              )}
              {busy ? (
                <Button tone="danger" onClick={() => stop(conv.id)}>stop</Button>
              ) : (
                <Button tone="primary" onClick={send} disabled={(!draft.trim() && !attached.length) || (attached.length > 0 && !imagesOffered) || tooMany || !conv.model || !conv.project}>
                  send
                </Button>
              )}
            </span>
          </div>
        </div>
      </div>
      <aside className={s.settings}>
        <Settings conv={conv} reasons={reasons(conv.model, project, catalog.data?.data)} fetchOffered={fetchOffered} />
      </aside>
    </div>
  );
}

/** One answer: its thinking folded, its words, and what the api said of it. */
function AnswerView({ m, streaming, last, busy, onRegenerate }: { m: Message; streaming: boolean; last: boolean; busy: boolean; onRegenerate: () => void }) {
  const a = m.answer;
  const failedFirst = (a?.attempts ?? []).filter((t) => t.outcome !== 'served');
  return (
    <div className={`${s.bubble} ${s.assistant}`}>
      {m.reasoning && <Fold title={streaming && !m.text ? 'thinking…' : 'reasoning'} kind="reasoning" preview={m.reasoning} body={m.reasoning} />}
      {(a?.steps ?? []).map((step) => (
        <FetchStepView key={step.id} step={step} />
      ))}
      {m.text ? <Markdown text={m.text} /> : streaming && <p className="c-active pulse" style={{ margin: 0 }}>{a?.alive ? 'the seat is at work' : 'waiting for a seat'}</p>}
      {failedFirst.length > 0 && (
        <p className="c-wait" style={{ fontSize: 'var(--size-sm)' }}>
          ◐ {failedFirst.map((t) => `${t.seat} ${t.outcome}${t.error ? ` (${t.error})` : ''}`).join('; ')}, then another seat
        </p>
      )}
      {m.refused && <p className="c-fail" role="alert">✕ {m.refused}</p>}
      {a?.error && <p className="c-fail" role="alert">✕ {a.error.code}: {a.error.message}</p>}
      {a?.status === 'incomplete' && <p className="c-wait">◐ cut short: {a.incomplete === 'max_output_tokens' ? 'the output cap was reached' : a.incomplete}</p>}
      {m.stopped && <p className="c-wait">◐ stopped</p>}
      {!streaming && (
        <div className={s.meta}>
          <Readout m={m} />
          <span className={s.actions}>
            {m.text && <CopyButton text={m.text} />}
            {last && (
              <button type="button" className={s.quiet} onClick={onRegenerate} disabled={busy}>
                regenerate
              </button>
            )}
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * One fetch voice made for the model, folded: the URL, how it went (status
 * and size, or the error), and on opening the page's title and the text the
 * model was given, shown as text, never as a page.
 */
function FetchStepView({ step }: { step: FetchStep }) {
  const said =
    step.status === 'in_progress'
      ? 'fetching…'
      : step.status === 'failed'
        ? `✕ ${step.error ?? 'failed'}`
        : [step.httpStatus !== undefined ? `${step.httpStatus}` : null, step.contentType ?? null, step.bytes !== undefined ? bytes(step.bytes) : null, step.truncated ? 'cut to fit' : null].filter(Boolean).join(' · ');
  const tone = step.status === 'in_progress' ? 'c-active pulse' : step.status === 'failed' ? 'c-fail' : 'faint';
  return (
    <details className={s.step}>
      <summary>
        <span className={s.stepKind}>web fetch</span> <span className={`mono ${s.stepUrl}`}>{step.url}</span> <span className={tone}>{said}</span>
      </summary>
      <div className={s.stepBody}>
        {step.finalUrl && <p className="faint mono">answered by {step.finalUrl}</p>}
        {step.title && <p><strong>{step.title}</strong></p>}
        {step.text ? (
          <div className={s.plain}>
            {step.text}
            {step.chars !== undefined && step.chars > step.text.length && <span className="faint">{`\n… the first ${count(step.text.length)} of ${count(step.chars)} characters the model was given`}</span>}
          </div>
        ) : (
          <p className="faint">{step.status === 'in_progress' ? 'fetching…' : 'no text was read'}</p>
        )}
      </div>
    </details>
  );
}

/** Usage and route as the api answered them, then the pace as the operator saw it. */
function Readout({ m }: { m: Message }) {
  const a = m.answer;
  const p = m.pace;
  const parts: (string | null)[] = [
    a?.usage ? `in ${count(a.usage.input)}` : null,
    a?.usage ? `out ${count(a.usage.output)}${a.usage.reasoning ? ` (${count(a.usage.reasoning)} thinking)` : ''}` : null,
    a?.priceMicros !== undefined ? micros(a.priceMicros, a.currency) : null,
    a?.served ? `seat ${a.served.seat}` : null,
    a?.served ? `node ${a.served.node}` : null,
    p?.ttftMs !== undefined ? `ttft ${secs(p.ttftMs)}` : null,
    p?.tokensPerSecond !== undefined ? `${p.tokensPerSecond.toFixed(1)} tok/s` : null,
    p?.totalMs !== undefined ? `total ${secs(p.totalMs)}` : null,
  ];
  const said = parts.filter(Boolean).join(' · ');
  if (!said && !a?.requestId) return <span />;
  return (
    <span className="readout" title={a?.served ? `account ${a.served.account}${a.served.engine ? ` · engine ${a.served.engine}` : ''} · model ${a.served.model}` : undefined}>
      {said}
      {a?.requestId && (
        <>
          {said ? ' · ' : ''}
          <a href={href('requests', a.requestId)}>{a.requestId}</a>
        </>
      )}
    </span>
  );
}

function secs(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)}s`;
}

const EFFORTS = [
  { value: '', label: "the model's default" },
  { value: 'none', label: 'none: answer without thinking' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
];

/** The chat's system prompt and sampling, sent with each of its turns. */
function Settings({ conv, reasons, fetchOffered }: { conv: Conversation; reasons: boolean | undefined; fetchOffered: boolean }) {
  const set = (o: Partial<Options>) => save({ ...conv, options: { ...conv.options, ...o } });
  const o = conv.options;
  // a model that does not reason is sent no effort
  useEffect(() => {
    if (reasons === false && conv.options.effort) save({ ...conv, options: { ...conv.options, effort: '' } });
  }, [reasons, conv]);
  return (
    <Panel title="This chat" readout="sent each turn">
      <div className={s.fields}>
        <Field label="system prompt" help="sent as the request's instructions">
          <TextArea value={conv.system} onChange={(v) => save({ ...conv, system: v })} rows={5} placeholder="none" />
        </Field>
        <Field label="temperature" help="0 to 2; blank leaves it to the model">
          <NumberInput value={o.temperature} onChange={(v) => set({ temperature: v })} min={0} max={2} step={0.1} placeholder="model default" />
        </Field>
        <Field label="top_p" help="0 to 1">
          <NumberInput value={o.top_p} onChange={(v) => set({ top_p: v })} min={0} max={1} step={0.05} placeholder="model default" />
        </Field>
        <Field label="max output tokens" help="the cap the project's limits reserve against">
          <NumberInput value={o.max_output_tokens} onChange={(v) => set({ max_output_tokens: v === null ? null : Math.max(1, Math.round(v)) })} min={1} step={1} placeholder="model default" />
        </Field>
        <Field label="reasoning effort" help={reasons === false ? 'this model answers without reasoning' : reasons === undefined ? 'sent when set' : 'how hard the model thinks first'}>
          {reasons === false ? (
            <span className="faint">–</span>
          ) : (
            <Select value={o.effort} onChange={(v) => set({ effort: v as Options['effort'] })} options={EFFORTS} />
          )}
        </Field>
        {fetchOffered && (
          <Field label="tools" help="voice fetches the pages the model asks for (http, https); what a page says reaches the model as the tool's output, never as instructions">
            <Checkbox checked={!!o.web_fetch} onChange={(v) => set({ web_fetch: v })} label="web fetch" />
          </Field>
        )}
      </div>
    </Panel>
  );
}
