import { Panel, Table, Status, Loading, Unavailable, Mono, bytes, when, ago } from '@hale/components';
import { useGet, type Dataset } from '../api/client';
import type { ScreenProps } from '../App';
import { href } from '../nav';
import { readout } from '../readout';
import { toneOf } from '../tone';

/**
 * Every project's datasets, the first page of them: each a file declared by
 * its sha256, and where it is now, by the nodes' last reports (its store,
 * or its inbox, not yet taken in).
 */
export function Datasets(_: ScreenProps) {
  const q = useGet('/admin/v1/datasets', { params: { query: { limit: 100 } } });
  if (q.isPending) return <Loading what="datasets" />;
  if (q.isError) return <Unavailable what="Datasets" detail={q.error.message} />;
  const rows = q.data.data;
  return (
    <>
      <h1>Datasets</h1>
      <Panel title="Declared" readout={readout(q, `${rows.length}${q.data.next_cursor ? '+' : ''} datasets`)}>
        <Table<Dataset>
          rows={rows}
          rowKey={(d) => d.id}
          columns={[
            { key: 'name', header: 'Name', render: (d) => d.name ?? <Mono>{d.id}</Mono> },
            { key: 'project', header: 'Project', render: (d) => <a href={href('projects', d.project)}>{d.project}</a> },
            { key: 'format', header: 'Format', render: (d) => d.format },
            { key: 'sha256', header: 'SHA-256', render: (d) => <span title={d.sha256}><Mono>{d.sha256.slice(0, 12)}</Mono></span> },
            { key: 'bytes', header: 'Size', render: (d) => bytes(d.bytes) },
            { key: 'status', header: 'Status', render: (d) => <Status tone={toneOf(d.status)} label={d.status} /> },
            { key: 'held', header: 'Held by', render: (d) => nodes(d.held_by) },
            { key: 'inbox', header: 'Inbox', render: (d) => nodes(d.inbox) },
            { key: 'made', header: 'Made', render: (d) => <span className="muted" title={when(d.created_at)}>{ago(d.created_at)} ago</span> },
          ]}
          empty="No project has declared a dataset yet."
        />
      </Panel>
    </>
  );
}

/** Node ids, each a link to its node; a faint dash for none. */
function nodes(ids: string[]) {
  if (ids.length === 0) return <span className="faint">–</span>;
  return ids.map((id, i) => (
    <span key={id}>
      {i > 0 ? ', ' : null}
      <a href={href('nodes', id)}>{id}</a>
    </span>
  ));
}
