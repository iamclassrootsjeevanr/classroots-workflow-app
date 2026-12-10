import 'server-only';
import { journeyKeyOf } from '@/lib/journey';
import { isRelayCut, type RelayStanding } from '@/lib/relay-standing';
import { db } from './db';

/** The relay's latest standing of each journey of a work type, as the last sync kept it (key → standing). Empty before the first sync. */
export async function relayStandingMap(workTypeId: string): Promise<Record<string, RelayStanding>> {
  const row = await db.relaySyncState.findUnique({ where: { workTypeId }, select: { cursor: true } });
  const names = (row?.cursor as { names?: { standing?: Record<string, RelayStanding> } } | null)?.names;
  return names?.standing ?? {};
}

/** The journeys among `items` that the relay has cut (by item id), with when. */
export function relayCutOf(items: readonly { id: string; externalKey: string }[], standing: Readonly<Record<string, RelayStanding>>): Map<string, RelayStanding> {
  const out = new Map<string, RelayStanding>();
  for (const i of items) {
    const key = journeyKeyOf(i.externalKey);
    const s = key ? standing[key] : null;
    if (isRelayCut(s)) out.set(i.id, s);
  }
  return out;
}
