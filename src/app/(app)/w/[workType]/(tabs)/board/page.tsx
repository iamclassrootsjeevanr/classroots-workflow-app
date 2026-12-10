import Link from 'next/link';
import { FilterableTable } from '@/components/table-filters';
import { notFound } from 'next/navigation';
import { Card, Empty } from '@/components/ui';
import { columnTotals, FRESH_DAYS, OLD_DAYS, type BoardChip } from '@/lib/relay-board';
import { boardView } from '@/lib/access-core';
import { itemsUrl } from '@/lib/items-url';
import { getModule } from '@/modules/registry';
import { requireAccess } from '@/server/access';
import { loadRelayBoard } from '@/server/services/relay-board';

export async function generateMetadata({ params }: { params: Promise<{ workType: string }> }) {
  const { workType } = await params;
  const mod = getModule(workType);
  return { title: mod ? `${mod.name} · ${mod.pages?.board ?? 'Relay board'}` : 'Work' };
}

const TONE: Record<BoardChip['tone'], string> = {
  fresh: 'border-ok/40 bg-ok-soft text-ok',
  mid: 'border-warn/40 bg-warn-soft text-warn',
  old: 'border-bad/40 bg-bad-soft text-bad',
  none: 'border-line bg-surface-2 text-muted',
};

/** Who holds which journey at which step of the relay flow, and for how many days. For people who see everything (`boardView`). */
export default async function RelayBoardPage({ params }: { params: Promise<{ workType: string }> }) {
  const { workType: key } = await params;
  const { access } = await requireAccess();
  const wt = access.byKey.get(key);
  const mod = getModule(key);
  const view = boardView(access.isAdmin, wt);
  if (!wt || !mod?.relayBoard || !view) notFound();
  // Whoever has the board sees every journey on it.
  const { rows, total, columns: every } = await loadRelayBoard(key, { workTypeId: wt.workTypeId });
  const totals = columnTotals(rows, every);
  const flow = mod.flows?.find(f => f.key === 'relay');
  // A step journeys only pass through (Ready from content) has a column only while a journey is there.
  const columns = every.filter(c => !flow?.steps.find(s => s.key === c.key)?.passing || totals[c.key] > 0);

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted">
        One row per creator, one column per step of the relay flow{columns.length ? `: ${columns[0].label.toLowerCase()} to ${columns.at(-1)!.label.toLowerCase()}` : ''}. A chip is a journey with the days it has sat there
        (<span className="text-ok">{FRESH_DAYS} or fewer</span>, <span className="text-warn">{FRESH_DAYS + 1}–{OLD_DAYS - 1}</span>, <span className="text-bad">{OLD_DAYS}+</span>).
        <b> 3a</b> = spine, <b>3b</b> = script. When the review closes, the journey is ready from content: it goes to the dashboard flow (design standardization and after) and leaves the board.
      </p>
      {rows.length === 0 ? (
        <Empty>No journeys to show.</Empty>
      ) : (
        <Card flush title={`${total} journeys in the relay flow`}>
          <FilterableTable className="overflow-x-auto">
            <table className="w-full min-w-[56rem] border-separate border-spacing-0 text-sm">
              <thead>
                <tr>
                  <th className="sticky left-0 z-[1] bg-surface px-4 py-2 text-left text-2xs font-semibold tracking-wide text-muted uppercase">Creator</th>
                  {columns.map(c => (
                    <th key={c.key} data-nofilter="" className="px-2 py-2 text-left text-2xs font-semibold tracking-wide text-muted uppercase">
                      <Link href={itemsUrl(key, { step: c.key })} className="hover:text-brand">
                        {c.label} <span className="font-normal">· {totals[c.key]}</span>
                      </Link>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.personId ?? 'none'} className="align-top">
                    <th scope="row" className="sticky left-0 z-[1] border-t border-line bg-surface px-4 py-2 text-left font-medium text-ink whitespace-nowrap">
                      {r.name} <span className="font-normal text-muted">· {r.total}</span>
                    </th>
                    {columns.map(c => {
                      const cell = r.cells[c.key];
                      return (
                        <td key={c.key} className="border-t border-line px-2 py-2">
                          <div className="flex flex-col items-start gap-1">
                            {cell.groups.map(g => (
                              <span key={g.label} className="rounded-md border border-line bg-surface-2 px-2 py-0.5 text-xs text-muted">
                                {g.label} ×{g.count}
                              </span>
                            ))}
                            {cell.chips.map(chip => (
                              <Link
                                key={chip.id}
                                href={`/w/${key}/${chip.id}`}
                                className={`rounded-md border px-2 py-0.5 text-xs whitespace-nowrap hover:brightness-95 ${TONE[chip.tone]}`}
                                title={chip.days == null ? chip.key : `${chip.key} · ${chip.days} days here`}
                              >
                                {chip.key}
                                {chip.days != null && ` ${chip.days}d`}
                                {chip.mark && <b className="ml-1">{chip.mark}</b>}
                              </Link>
                            ))}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </FilterableTable>
        </Card>
      )}
    </div>
  );
}
