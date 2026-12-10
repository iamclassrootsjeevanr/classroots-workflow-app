import 'server-only';
import type { Prisma } from '@prisma/client';
import { stepOf } from '@/lib/flows';
import { buildBoard, STAGE_MARK, type BoardColumn, type BoardInput, type BoardRow } from '@/lib/relay-board';
import { getModule } from '@/modules/registry';
import { db } from '../db';

/**
 * The relay board for the journeys in `scope`: one row per creator, one column per step of the relay flow (the work type's flow
 * `relay`: Not started to Ready from content), the same steps as the Overview's cards. "Since" is the latest relay event that
 * moved the journey (a step or approval; a publish status counts while it is up for review or in corrections), else the date it
 * was picked up. A journey in the dashboard flow (design standardization and after) is not on the board.
 */
export async function loadRelayBoard(workTypeKey: string, scope: Prisma.WorkItemWhereInput, now = new Date()): Promise<{ rows: BoardRow[]; total: number; columns: BoardColumn[] }> {
  const mod = getModule(workTypeKey);
  const flow = mod?.flows?.find(f => f.key === 'relay');
  if (!mod || !flow) return { rows: [], total: 0, columns: [] };
  const columns: BoardColumn[] = flow.steps.map(s => ({ key: s.key, label: s.label }));
  const items = await db.workItem.findMany({
    where: { archivedAt: null, workType: { key: workTypeKey }, parentId: null, AND: [scope] },
    select: { id: true, externalKey: true, title: true, status: true, assigneeId: true, assignee: { select: { name: true, email: true } }, data: true, firstStartedAt: true, assignedAt: true },
  });
  if (!items.length) return { rows: [], total: 0, columns };
  const events = await db.relayEvent.findMany({
    where: { itemId: { in: items.map(i => i.id) }, withdrawn: false, kind: { in: ['step', 'approval', 'publish'] } },
    select: { itemId: true, kind: true, what: true, at: true },
    orderBy: { at: 'desc' },
  });
  const latest = new Map<string, { stepAt?: Date; publish?: { status: string; at: Date } }>();
  for (const e of events) {
    const l = latest.get(e.itemId) ?? {};
    latest.set(e.itemId, l);
    if (e.kind === 'publish') l.publish ??= { status: e.what ?? '', at: e.at };
    else l.stepAt ??= e.at;
  }
  const inputs: BoardInput[] = items.map(i => {
    const l = latest.get(i.id);
    const data = (i.data ?? {}) as Record<string, unknown>;
    const publish = l?.publish?.status || null;
    const marked = publish === 'up_for_review' || publish === 'corrections_wip' || publish === 'ready_from_content';
    const at = stepOf([flow], { status: i.status, data });
    return {
      id: i.id,
      key: i.externalKey ?? i.title,
      personId: i.assigneeId,
      personName: i.assignee ? (i.assignee.name ?? i.assignee.email) : null,
      column: at?.step.key ?? null,
      mark: at?.step.where && typeof data.creationStage === 'string' ? (STAGE_MARK[data.creationStage] ?? null) : null,
      since: (marked ? l?.publish?.at : l?.stepAt) ?? l?.stepAt ?? i.firstStartedAt ?? i.assignedAt ?? null,
    };
  });
  const rows = buildBoard(inputs, columns, now);
  return { rows, total: rows.reduce((n, r) => n + r.total, 0), columns };
}
