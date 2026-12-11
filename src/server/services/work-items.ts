import { Prisma, type EventSource, type WorkItem, type WorkType } from '@prisma/client';
import { requireModule, statusDef } from '@/modules/registry';
import type { FieldDef, WorkTypeDefinition } from '@/modules/types';
import { itemSheetValues } from '@/lib/sheet-core';
import { businessMinutesBetween, dayKey, DEFAULT_CALENDAR, dueDateToInstant, halfOfDay, minutesBetween, normalizeDate, withWorkDays, type WorkCalendar } from '@/lib/time';
import { developerStage, landingStage, nextActiveAfter, stageAfterOwnCheck } from '@/lib/stages';
import { lowerLabel, matchOption } from '@/lib/text';
import { actorMatches, allowedTransitions, canDeleteItem, canGiveFeedback, canUndoDelete, UNDO_DELETE_MINUTES, canEditField, canTransition, hasCap, jumpsHandoff, stagePatch, transitionFor, type ActorContext } from '@/lib/workflow';
import { db } from '../db';
import { ConflictError, ForbiddenError, PausedError } from '../errors';
import { workCalendar } from '../settings';
import { currentApkFields, prepareApkCreate, writeApkFields } from '../apk/store';
import { notify, stewardIds } from './notifications';
import { relayHolderNote } from '@/lib/relay-holder';
import { relayHolders } from '../relay-holder';
import { shortKey, undoDeadline } from '@/lib/notifications-core';
import { canChat, canCloseTicket, counterpart, ticketAudience, ticketCode, ticketTitle, writerRole, writerRoleLabel, ticketReader, ticketStateMeta, TICKET_FIELD } from '@/lib/feedback';
import { defaultDeveloper, nextDefault, reviewDefaults, teamPeople, type TeamLite } from '@/lib/teams';
import { loadTeams } from '../teams';
import { versionCloseBlocker, versionStatus } from '@/lib/apk-rollup';

type Tx = Prisma.TransactionClient;

/** Who is making a change. ctx = null means a trusted system/sheet change (no permission checks). */
export type ChangeActor = { userId: string | null; ctx: ActorContext | null; source: EventSource };

type ItemWithType = WorkItem & { workType: WorkType };

/** `app-to-sheet` (default): the sheet mirrors the app and sheet edits are overwritten. `two-way`: sheet edits are pulled in. */
export type SyncDirection = 'app-to-sheet' | 'two-way';
export type WorkTypeConfig = { sync?: { enabled?: boolean; tab?: string; spreadsheetId?: string; direction?: SyncDirection } };
export const workTypeConfig = (wt: WorkType) => (wt.config ?? {}) as WorkTypeConfig;
export const syncDirection = (wt: WorkType): SyncDirection => workTypeConfig(wt).sync?.direction ?? 'app-to-sheet';

async function loadItem(tx: Tx, itemId: string): Promise<ItemWithType> {
  return tx.workItem.findUniqueOrThrow({ where: { id: itemId }, include: { workType: true } });
}

function guardActive(item: ItemWithType, actor: ChangeActor) {
  if ((actor.source === 'APP' || actor.source === 'RELAY') && item.workType.state !== 'ACTIVE') throw new PausedError(item.workType.name);
}

async function saveItem(tx: Tx, item: WorkItem, data: Prisma.WorkItemUncheckedUpdateInput, expectedVersion?: number) {
  const version = expectedVersion ?? item.version;
  const res = await tx.workItem.updateMany({ where: { id: item.id, version }, data: { ...data, version: { increment: 1 } } });
  if (res.count !== 1) throw new ConflictError();
}

/** Close the open stage interval and open a new one (new status, or same status after reassignment). */
async function rollInterval(tx: Tx, itemId: string, status: string, assigneeId: string | null, now: Date, cal: WorkCalendar, sameRound = false) {
  const open = await tx.workItemStageInterval.findMany({ where: { itemId, exitedAt: null } });
  for (const iv of open) {
    await tx.workItemStageInterval.update({
      where: { id: iv.id },
      data: { exitedAt: now, durationMinutes: minutesBetween(iv.enteredAt, now), businessMinutes: businessMinutesBetween(iv.enteredAt, now, cal) },
    });
  }
  const prior = await tx.workItemStageInterval.findMany({ where: { itemId, status }, select: { round: true } });
  const maxRound = prior.reduce((m, p) => Math.max(m, p.round), 0);
  const round = sameRound ? Math.max(1, maxRound) : maxRound + 1;
  await tx.workItemStageInterval.create({ data: { itemId, status, assigneeId, enteredAt: now, round } });
}

/** True for an APK Testing version item (the work); its test results are its children. */
const isApkVersion = (item: { parentId: string | null; workType: { key: string } }) => item.workType.key === 'apk-testing' && !item.parentId;

/**
 * APK Testing: bring a version's status in line with its test results. The version is never moved by hand: this writes the stage,
 * its timestamps, the event and the stage interval directly, so version analytics (cycle time, stuck, done) follow the testing.
 */
async function rollupVersionTx(tx: Tx, parentId: string, actor: ChangeActor, now: Date, calendar: WorkCalendar) {
  const parent = await loadItem(tx, parentId);
  // A closed version stays closed until a person reopens it.
  if (parent.archivedAt || parent.status === 'closed') return;
  const mod = requireModule(parent.workType.key);
  const results = await tx.workItem.findMany({ where: { parentId, archivedAt: null }, select: { status: true } });
  const to = versionStatus(results.map(r => r.status));
  if (to === parent.status) return;
  await saveItem(tx, parent, stagePatch(mod, parent, to, now));
  await tx.workItemEvent.create({
    data: { itemId: parent.id, actorId: actor.userId, type: 'STATUS_CHANGED', field: 'status', fromValue: parent.status, toValue: to, source: actor.source, note: 'Follows its test results', at: now },
  });
  await rollInterval(tx, parent.id, to, parent.assigneeId, now, withWorkDays(calendar, mod.workDays));
}

/**
 * APK Testing: a person closes a version (finished, not tested, or replaced by a newer build), or reopens it.
 * Reopening puts it back to the status its results give.
 */
export async function setVersionClosedTx(tx: Tx, itemId: string, actor: ChangeActor, closed: boolean, now: Date, calendar: WorkCalendar) {
  const item = await loadItem(tx, itemId);
  if (!isApkVersion(item)) throw new Error('Only an APK version can be closed.');
  if (actor.ctx && !(actor.ctx.isAdmin || hasCap(actor.ctx, 'work') || hasCap(actor.ctx, 'assign') || hasCap(actor.ctx, 'manageFields'))) throw new ForbiddenError('You can’t close or reopen APK versions.');
  const mod = requireModule(item.workType.key);
  const results = (await tx.workItem.findMany({ where: { parentId: itemId, archivedAt: null }, select: { status: true } })).map(r => r.status);
  let to: string;
  if (closed) {
    if (item.status === 'closed') return;
    // Closing never waits for the tests: an APK that was not tested, or a build a newer one replaced, can be closed as it is.
    to = 'closed';
  } else {
    if (item.status !== 'closed') return;
    to = versionStatus(results);
  }
  await saveItem(tx, item, stagePatch(mod, item, to, now));
  await tx.workItemEvent.create({
    data: { itemId, actorId: actor.userId, type: 'STATUS_CHANGED', field: 'status', fromValue: item.status, toValue: to, source: actor.source, note: closed ? 'Closed' : 'Reopened', at: now },
  });
  await rollInterval(tx, itemId, to, item.assigneeId, now, withWorkDays(calendar, mod.workDays));
}

export async function setVersionClosed(actor: ChangeActor, itemId: string, closed: boolean) {
  const cal = await workCalendar();
  return db.$transaction(async tx => {
    guardActive(await loadItem(tx, itemId), actor);
    await setVersionClosedTx(tx, itemId, actor, closed, new Date(), cal);
  });
}

/** Queue sheet writes for changed columns (latest value wins). Skipped for changes that came from the sheet. */
async function enqueue(tx: Tx, itemId: string, wt: WorkType, mod: WorkTypeDefinition, actor: ChangeActor, columns: string[]) {
  if (actor.source === 'SHEET' || !mod.sheet || !workTypeConfig(wt).sync?.enabled || !columns.length) return;
  const item = await tx.workItem.findUniqueOrThrow({
    where: { id: itemId },
    include: { assignee: { select: { name: true } }, owner: { select: { name: true } } },
  });
  // APK Testing: the sheet lists test results; the version item (the work) is app-only.
  if (mod.storage === 'apk' && !item.parentId) return;
  const values = itemSheetValues(mod, {
    title: item.title,
    status: item.status,
    groupKey: item.groupKey,
    dueAt: item.dueAt,
    data: (item.data ?? {}) as Record<string, unknown>,
    assigneeName: item.assignee?.name ?? null,
    ownerName: item.owner?.name ?? null,
  });
  for (const column of columns) {
    const value = values[column];
    if (value === null || value === undefined) continue;
    await tx.syncOutbox.deleteMany({ where: { itemId, column, status: 'PENDING' } });
    await tx.syncOutbox.create({ data: { itemId, column, value } });
  }
}

const columnFor = (mod: WorkTypeDefinition, kind: string, field?: string) =>
  mod.sheet?.columns.find(c => c.kind === kind && (field === undefined || (c.kind === 'data' && c.field === field)))?.column;

/** The module's calculated fields (e.g. Days taken) and due date for this data. dueAt undefined = the module doesn't set it. */
function computed(mod: WorkTypeDefinition, externalKey: string, data: Record<string, unknown>, cal: WorkCalendar): { data: Record<string, unknown>; dueAt?: Date | null } {
  if (!mod.compute) return { data };
  const r = mod.compute({ externalKey, data }, withWorkDays(cal, mod.workDays));
  return { data: r.data, dueAt: r.dueAt === undefined ? undefined : r.dueAt ? dueDateToInstant(r.dueAt, cal.tz) : null };
}

// ─── Status ─────────────────────────────────────────────────────

type StatusOpts = { note?: string; expectedVersion?: number; /** Feedback is being given with this move (the Feedback card). */ withFeedback?: boolean; /** The person saw the open tickets and goes ahead: they are closed with the move. */ closeTickets?: boolean };

async function changeStatusTx(tx: Tx, item: ItemWithType, actor: ChangeActor, to: string, now: Date, calendar: WorkCalendar, opts: StatusOpts = {}) {
  const mod = requireModule(item.workType.key);
  const cal = withWorkDays(calendar, mod.workDays);
  if (item.status === to) return;
  if (actor.ctx && isApkVersion(item)) throw new ForbiddenError('An APK version follows its test results. Change the status of a test instead.');
  if (actor.ctx && jumpsHandoff(mod, item.status, to)) {
    const gate = statusDef(mod, mod.developerHandoff!.after).label;
    throw new ForbiddenError(`Set ${gate} first. A ${mod.itemNoun} goes to ${statusDef(mod, to).label} only after ${gate} (ready from content): that keeps the review date and assigns the developer.`);
  }
  if (actor.ctx && !canTransition(mod, item.status, to, actor.ctx)) {
    throw new ForbiddenError(`You can't move this ${mod.itemNoun} from ${statusDef(mod, item.status).label} to ${statusDef(mod, to).label}.`);
  }
  const move = actor.ctx ? transitionFor(mod, item.status, to, actor.ctx) : mod.transitions.find(t => t.from === item.status && t.to === to);
  if (actor.ctx && move?.requires === 'feedback' && !opts.withFeedback) {
    throw new Error(`Write the feedback first: “${move.label ?? statusDef(mod, to).label}” is in the Feedback card.`);
  }
  // A move that settles the stage's work (Close review, Design approved, Mark done) closes the journey's open tickets: the person
  // is shown them first and goes ahead knowingly. A change the system makes (the relay sync) leaves tickets as they are.
  const openTickets = actor.ctx && move?.settles ? await tx.feedback.findMany({ where: { itemId: item.id, resolvedAt: null }, select: { id: true, ticketNo: true, title: true, body: true, round: true, createdAt: true, authorId: true, toId: true }, orderBy: { ticketNo: 'asc' } }) : [];
  if (openTickets.length && !opts.closeTickets) throw new Error(openTicketsMessage(openTickets.length));
  const data = { ...((item.data ?? {}) as Record<string, unknown>) };
  const today = dayKey(now, cal.tz);
  for (const f of move?.stamp ?? []) {
    if (data[f]) continue;
    data[f] = today;
    for (const half of mod.fields.filter(x => x.halfOf === f)) if (!data[half.key]) data[half.key] = halfOfDay(now, cal);
  }
  for (const [f, v] of Object.entries(move?.set ?? {})) if (!data[f]) data[f] = v;
  const reached = landingStage(mod.statuses, to, data);
  // A check stage the mover may approve themself is passed with this move: the same person would check twice.
  const check = statusDef(mod, reached);
  const ctx = actor.ctx;
  const afterCheck = stageAfterOwnCheck(mod.statuses, item.status, to, reached, ctx ? by => actorMatches(by, ctx) : null);
  const landing = afterCheck ? landingStage(mod.statuses, afterCheck, data) : reached;
  const closedNote = openTickets.length ? `Closed ${openTickets.length === 1 ? 'ticket' : `${openTickets.length} tickets`} ${openTickets.map(t => ticketCode(t.ticketNo)).join(', ')}` : null;
  // One stage passed over is named; a run of them (a creator's fix after QA) says where the item went instead.
  const passed = reached === to ? null : nextActiveAfter(mod.statuses, to) === reached ? `${statusDef(mod, to).label} not needed` : `Went straight to ${statusDef(mod, reached).label}`;
  const note = [opts.note, passed, afterCheck ? `${check.label} done with ${statusDef(mod, item.status).label}` : null, closedNote].filter(Boolean).join(' · ') || undefined;
  const update: Prisma.WorkItemUncheckedUpdateInput = { ...stagePatch(mod, item, landing, now) };
  // Marks that end where the item now is (Journey: the QA-fix mark, once the fix is on its way to prod again).
  const clears = (statusDef(mod, landing).clears ?? []).filter(f => f in data);
  for (const f of clears) delete data[f];
  if (move?.stamp?.length || move?.set || clears.length || mod.compute) {
    const c = computed(mod, item.externalKey, data, cal);
    update.data = mod.dataSchema.parse(c.data) as Prisma.InputJsonValue;
    if (c.dueAt !== undefined) update.dueAt = c.dueAt;
  }
  await saveItem(tx, item, update, opts.expectedVersion);
  await tx.workItemEvent.create({
    data: { itemId: item.id, actorId: actor.userId, type: 'STATUS_CHANGED', field: 'status', fromValue: item.status, toValue: landing, source: actor.source, note, at: now },
  });
  await rollInterval(tx, item.id, landing, item.assigneeId, now, cal);
  if (openTickets.length) {
    await tx.feedback.updateMany({ where: { id: { in: openTickets.map(t => t.id) } }, data: { resolvedAt: now, closedById: actor.userId } });
    const how = move?.label ?? statusDef(mod, landing).label;
    // Each close is its own history line, so the relay learns which asks are settled.
    for (const t of openTickets) await ticketStateEvent(tx, item.id, actor, t, 'closed', now, how);
    if (actor.source === 'APP') {
      for (const t of openTickets) {
        for (const userId of ticketAudience(t, actor.userId)) {
          await notify(tx, userId, { kind: 'feedback.closed', title: `${ticketCode(t.ticketNo)} closed with “${how}” on ${shortKey(item.externalKey)}`, body: t.title ?? '', href: `/w/${item.workType.key}/${item.id}/feedback` });
        }
      }
    }
  }
  const col = columnFor(mod, 'status');
  if (col) await enqueue(tx, item.id, item.workType, mod, actor, [col]);
  await notifyStage(tx, item, mod, actor, landing);
  if (item.parentId) await rollupVersionTx(tx, item.parentId, actor, now, cal);
  const hand = mod.developerHandoff;
  if (hand && landing === hand.after) await handOffToDeveloperTx(tx, item.id, actor, now, cal);
}

/**
 * Journey: the review is closed. The journey moves on to the next stage (design standardization) and a developer is assigned to
 * check it: the one already on it, else the default developer of the creator's team, else the developer with the fewest journeys
 * waiting in that stage.
 */
async function handOffToDeveloperTx(tx: Tx, itemId: string, actor: ChangeActor, now: Date, cal: WorkCalendar) {
  const item = await loadItem(tx, itemId);
  const mod = requireModule(item.workType.key);
  const hand = mod.developerHandoff;
  const next = hand && nextActiveAfter(mod.statuses, hand.after);
  if (!hand || !next) return;
  const system = { ...actor, ctx: null };
  // A paused design standardization stage only collects journeys: nobody is assigned until it is active again.
  const teamDeveloper = mod.teams ? defaultDeveloper(await loadTeams(tx, [item.workTypeId]), item.assigneeId) : null;
  const developerId = item.developerId ?? (!developerStage(mod.statuses, hand).paused ? (teamDeveloper ?? (await pickDeveloper(tx, item.workTypeId, hand.role, next))) : null);
  if (developerId && developerId !== item.developerId) await setPersonTx(tx, item, system, 'developer', developerId, now);
  await changeStatusTx(tx, await loadItem(tx, itemId), system, next, now, cal);
}

/** The person of `role` with the fewest open journeys in `stage` (ties: by name). Null when nobody has the role. */
async function pickDeveloper(tx: Tx, workTypeId: string, role: string, stage: string): Promise<string | null> {
  const people = await tx.user.findMany({
    where: { active: true, memberships: { some: { workTypeId, roles: { some: { role: { key: role, workTypeId, canEdit: true } } } } } },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  });
  if (!people.length) return null;
  const load = await tx.workItem.groupBy({ by: ['developerId'], where: { workTypeId, status: stage, archivedAt: null, developerId: { in: people.map(p => p.id) } }, _count: true });
  const busy = (id: string) => load.find(l => l.developerId === id)?._count ?? 0;
  return [...people].sort((a, b) => busy(a.id) - busy(b.id) || (a.name ?? '').localeCompare(b.name ?? ''))[0].id;
}

/** True when the journey is on the relay and its publish status there is not "ready from content" (review over, final in UAT) yet. */
async function relayNotReady(tx: Tx, itemId: string): Promise<boolean> {
  const any = await tx.relayEvent.findFirst({ where: { itemId, kind: { not: 'allocation' } }, select: { id: true } });
  if (!any) return false;
  const publish = await tx.relayEvent.findFirst({ where: { itemId, kind: 'publish' }, orderBy: { at: 'desc' }, select: { what: true } });
  return publish?.what !== 'ready_from_content';
}

/**
 * Inbox messages a work type asks for: submitted → the owner (reviewer), or the group's coordinators when nobody owns it yet
 * (they pick the reviewer); approved → the assignee.
 */
async function notifyStage(tx: Tx, item: ItemWithType, mod: WorkTypeDefinition, actor: ChangeActor, to: string) {
  if (actor.source !== 'APP' || !mod.notifyOn) return;
  const marks = statusDef(mod, to).marks ?? [];
  const href = `/w/${item.workType.key}/${item.id}`;
  const label = statusDef(mod, to).label;
  if (mod.notifyOn.submitted && marks.includes('submitted') && item.ownerId && item.ownerId !== actor.userId) {
    await notify(tx, item.ownerId, { kind: 'item.submitted', title: `${label}: ${shortKey(item.externalKey)}`, body: item.title, href });
  }
  if (mod.notifyOn.submitted && marks.includes('submitted') && !item.ownerId) {
    const ownerLabel = lowerLabel(mod.labels?.owner ?? 'reviewer');
    for (const userId of await stewardIds(tx, item.workTypeId, item.groupKey)) {
      if (userId === actor.userId) continue;
      await notify(tx, userId, { kind: 'item.needs-owner', title: `${label}, no ${ownerLabel}: ${shortKey(item.externalKey)}`, body: `${item.title} · pick the ${ownerLabel}`, href });
    }
  }
  if (mod.notifyOn.approved && marks.includes('approved') && item.assigneeId && item.assigneeId !== actor.userId) {
    await notify(tx, item.assigneeId, { kind: 'item.approved', title: `${label}: ${shortKey(item.externalKey)}`, body: item.title, href });
  }
  // Design loop: Design done goes to the creator for the last look; sent back with feedback goes to the developer.
  const hand = mod.developerHandoff;
  const design = hand && nextActiveAfter(mod.statuses, hand.after);
  const look = design && nextActiveAfter(mod.statuses, design);
  if (look && to === look && item.assigneeId && item.assigneeId !== actor.userId) {
    await notify(tx, item.assigneeId, { kind: 'item.last-look', title: `${label}: ${shortKey(item.externalKey)}`, body: item.title, href });
  }
  // After the last look the journey's reviewer (else the chapter's stewards) checks the design.
  const check = look && nextActiveAfter(mod.statuses, look);
  const checkedByOwner = check && to === check && statusDef(mod, check).next?.by.includes('OWNER');
  if (checkedByOwner) {
    for (const userId of item.ownerId ? [item.ownerId] : await stewardIds(tx, item.workTypeId, item.groupKey)) {
      if (userId !== actor.userId) await notify(tx, userId, { kind: 'item.design-check', title: `${label}: ${shortKey(item.externalKey)}`, body: item.title, href });
    }
  }
  if (design && to === design && item.developerId && item.developerId !== actor.userId && (item.status === look || item.status === check)) {
    await notify(tx, item.developerId, { kind: 'item.developer', title: `Sent back to design: ${shortKey(item.externalKey)}`, body: item.title, href });
  }
  // On the relay "ready from content" means the review of the published journey is over (design and prod come after, here only).
  // The dashboard cannot write to the relay: when the review closes, the chapter's stewards are asked to set it there.
  if (mod.relayBoard && marks.includes('approved') && (await relayNotReady(tx, item.id))) {
    for (const userId of await stewardIds(tx, item.workTypeId, item.groupKey)) {
      await notify(tx, userId, { kind: 'item.relay-ready', title: `${label}: ${shortKey(item.externalKey)}`, body: 'Set the relay status: ready from content', href });
    }
  }
}

/** The history line of a ticket closed or reopened. It is sent to the relay like the ticket itself (`dashEventFor`). */
async function ticketStateEvent(tx: Tx, itemId: string, actor: ChangeActor, t: { ticketNo: number; title: string | null; body: string; round: number; createdAt: Date }, state: 'closed' | 'open', at: Date, how?: string | null) {
  const meta = ticketStateMeta(t, state, writerRole(actor.ctx), how);
  await tx.workItemEvent.create({
    data: { itemId, actorId: actor.userId, type: 'FEEDBACK', field: TICKET_FIELD, fromValue: state === 'closed' ? 'open' : 'closed', toValue: state, note: `${meta.ticket} · ${meta.title}`, source: actor.source, meta, at },
  });
}

/** What a settling move says when tickets are still open and the person has not confirmed (the client asks, then sends `closeTickets`). */
export const openTicketsMessage = (n: number) => `${n === 1 ? '1 ticket is' : `${n} tickets are`} still open. Confirm to close ${n === 1 ? 'it' : 'them'} with this move.`;

/** The open tickets of an item, for the question a settling move asks first. */
export async function openTicketsOf(itemId: string) {
  const rows = await db.feedback.findMany({ where: { itemId, resolvedAt: null }, select: { ticketNo: true, title: true, body: true }, orderBy: { ticketNo: 'asc' } });
  return rows.map(r => ({ code: ticketCode(r.ticketNo), title: ticketTitle(r.title, r.body) }));
}

export async function changeStatus(actor: ChangeActor, itemId: string, to: string, opts: { note?: string; expectedVersion?: number; at?: Date; closeTickets?: boolean } = {}) {
  const cal = await workCalendar();
  return db.$transaction(async tx => {
    const item = await loadItem(tx, itemId);
    guardActive(item, actor);
    await changeStatusTx(tx, item, actor, to, opts.at ?? new Date(), cal, { note: opts.note, expectedVersion: opts.expectedVersion, closeTickets: opts.closeTickets });
  });
}

// ─── Assignment ─────────────────────────────────────────────────

async function assignTx(tx: Tx, item: ItemWithType, actor: ChangeActor, assigneeId: string | null, now: Date, cal: WorkCalendar) {
  const mod = requireModule(item.workType.key);
  if (actor.ctx && !hasCap(actor.ctx, 'assign')) throw new ForbiddenError('You don’t have permission to assign work here.');
  if (item.assigneeId === assigneeId) return item;
  const [from, to] = await Promise.all([
    item.assigneeId ? tx.user.findUnique({ where: { id: item.assigneeId }, select: { name: true } }) : null,
    assigneeId ? tx.user.findUnique({ where: { id: assigneeId }, select: { name: true } }) : null,
  ]);
  await saveItem(tx, item, { assigneeId, assignedAt: assigneeId ? item.assignedAt ?? now : item.assignedAt });
  await tx.workItemEvent.create({
    data: {
      itemId: item.id,
      actorId: actor.userId,
      type: assigneeId ? 'ASSIGNED' : 'UNASSIGNED',
      field: 'assignee',
      fromValue: from?.name ?? null,
      toValue: to?.name ?? null,
      source: actor.source,
      at: now,
    },
  });
  const col = columnFor(mod, 'assignee');
  if (col) await enqueue(tx, item.id, item.workType, mod, actor, [col]);
  if (assigneeId && assigneeId !== actor.userId && actor.source === 'APP' && !item.parentId) {
    await notify(tx, assigneeId, { kind: 'item.assigned', title: `Assigned to you: ${shortKey(item.externalKey)}`, body: item.title, href: `/w/${item.workType.key}/${item.id}` });
  }

  // Allocations belong to the relay: a creator set here who is not the relay's holder cannot work on it at a seat until an allocator
  // moves the key. The change is not blocked; the chapter's stewards are told once.
  if (mod.relayBoard && assigneeId && actor.source === 'APP') {
    const holder = (await relayHolders([item.id], tx)).get(item.id) ?? null;
    const person = holder ? await tx.user.findUnique({ where: { id: assigneeId }, select: { email: true, name: true } }) : null;
    const note = relayHolderNote(shortKey(item.externalKey), holder, person);
    if (note) {
      for (const userId of await stewardIds(tx, item.workTypeId, item.groupKey)) {
        if (userId !== actor.userId) await notify(tx, userId, { kind: 'item.relay-holder', title: `Creator changed here: ${shortKey(item.externalKey)}`, body: note, href: `/w/${item.workType.key}/${item.id}` });
      }
    }
  }

  let fresh = await loadItem(tx, item.id);
  // Teams: the new creator's coordinator reviews it by default.
  if (mod.teams && assigneeId) {
    const teams = await loadTeams(tx, [item.workTypeId]);
    if (await applyReviewDefaultsTx(tx, fresh, actor, teams, reviewDefaults(teams, item.assigneeId), now)) fresh = await loadItem(tx, item.id);
  }
  // First assignment moves a queued item to the module's "assigned" status.
  if (assigneeId && fresh.status === mod.initialStatus && mod.assignedStatus !== mod.initialStatus) {
    await changeStatusTx(tx, fresh, { ...actor, ctx: null }, mod.assignedStatus, now, cal);
  } else {
    // Same stage, new owner: split the interval so workload is attributed correctly.
    await rollInterval(tx, item.id, fresh.status, assigneeId, now, withWorkDays(cal, mod.workDays), true);
  }
  // APK Testing: the tester of a version also tests its results, except those somebody else already took.
  if (isApkVersion(item)) {
    const runs = await tx.workItem.findMany({ where: { parentId: item.id, archivedAt: null, OR: [{ assigneeId: null }, { assigneeId: item.assigneeId }] }, select: { id: true } });
    for (const r of runs) await assignTx(tx, await loadItem(tx, r.id), { ...actor, ctx: null }, assigneeId, now, cal);
  }
  return fresh;
}

export async function assign(actor: ChangeActor, itemId: string, assigneeId: string | null) {
  const cal = await workCalendar();
  return db.$transaction(async tx => {
    const item = await loadItem(tx, itemId);
    guardActive(item, actor);
    await assignTx(tx, item, actor, assigneeId, new Date(), cal);
  });
}

type PersonSlot = 'owner' | 'developer';

const slotLabel = (mod: WorkTypeDefinition, slot: PersonSlot) => (slot === 'owner' ? (mod.labels?.owner ?? 'Owner') : (mod.developerHandoff?.label ?? 'Developer'));

/** Put a person in the item's owner (Journey: SME reviewer) or developer slot. `quiet` = no inbox message (bulk changes send one). */
async function setPersonTx(tx: Tx, item: ItemWithType, actor: ChangeActor, slot: PersonSlot, userId: string | null, now: Date, quiet = false) {
  const mod = requireModule(item.workType.key);
  // The developer can also be changed by the item's own creator (assignee); the owner stays with coordinators.
  const may = actor.ctx && (hasCap(actor.ctx, 'assign') || (slot === 'developer' && actor.ctx.isAssignee && hasCap(actor.ctx, 'work')));
  if (actor.ctx && !may) throw new ForbiddenError(slot === 'developer' ? 'Only the steward or the SME creator can change the developer.' : 'You don’t have permission to assign work here.');
  // The developer is only assigned or changed while the journey is in the design standardization stage (and it is not paused).
  if (slot === 'developer' && actor.ctx && !developerStage(mod.statuses, mod.developerHandoff, item.status).open) {
    throw new ForbiddenError('The developer can be set only while the journey is in design standardization.');
  }
  const current = slot === 'owner' ? item.ownerId : item.developerId;
  if (current === userId) return false;
  const [from, to] = await Promise.all([
    current ? tx.user.findUnique({ where: { id: current }, select: { name: true } }) : null,
    userId ? tx.user.findUnique({ where: { id: userId }, select: { name: true } }) : null,
  ]);
  await saveItem(tx, item, slot === 'owner' ? { ownerId: userId } : { developerId: userId });
  const label = slotLabel(mod, slot);
  await tx.workItemEvent.create({
    data: { itemId: item.id, actorId: actor.userId, type: 'FIELD_CHANGED', field: label, fromValue: from?.name ?? null, toValue: to?.name ?? null, source: actor.source, at: now },
  });
  if (slot === 'owner') {
    const col = columnFor(mod, 'owner');
    if (col) await enqueue(tx, item.id, item.workType, mod, actor, [col]);
  }
  if (!quiet && userId && userId !== actor.userId && actor.source === 'APP') {
    await notify(tx, userId, { kind: slot === 'developer' ? 'item.developer' : 'item.owner', title: slot === 'developer' ? `Check design standardization: ${shortKey(item.externalKey)}` : `${label} of ${shortKey(item.externalKey)}: you`, body: item.title, href: `/w/${item.workType.key}/${item.id}` });
  }
  return true;
}

/** Set the item's owner (Journey: its SME reviewer). Same permission as assigning. */
export async function setOwner(actor: ChangeActor, itemId: string, ownerId: string | null) {
  return db.$transaction(async tx => {
    const item = await loadItem(tx, itemId);
    guardActive(item, actor);
    await setPersonTx(tx, item, actor, 'owner', ownerId, new Date());
  });
}

/** Set the item's developer (Journey: who checks design standardization). Same permission as assigning. */
export async function setDeveloper(actor: ChangeActor, itemId: string, userId: string | null) {
  return db.$transaction(async tx => {
    const item = await loadItem(tx, itemId);
    guardActive(item, actor);
    await setPersonTx(tx, item, actor, 'developer', userId, new Date());
  });
}

/**
 * Give an item its creator's team default, the SME reviewer, where the slot is empty or still holds the default it had before
 * (`was`). A reviewer picked by hand stays. Returns true when something changed.
 */
async function applyReviewDefaultsTx(tx: Tx, item: ItemWithType, actor: ChangeActor, teams: TeamLite[], was: { reviewerId: string | null }, now: Date, quiet = false) {
  const next = reviewDefaults(teams, item.assigneeId);
  const system = { ...actor, ctx: null };
  const owner = nextDefault(item.ownerId, was.reviewerId, next.reviewerId);
  return owner !== undefined && (await setPersonTx(tx, item, system, 'owner', owner, now, quiet));
}

/**
 * A team setting changed (or "fill missing" was pressed): bring the team's journeys whose review is still open in line.
 * `was` = each creator's defaults before the change; omit to fill only the empty slots. Each newly named reviewer gets one
 * inbox message for all of them. Returns how many items changed.
 */
export async function refillReviewDefaults(actor: ChangeActor, workTypeId: string, opts: { creatorIds?: string[]; was?: Map<string, { reviewerId: string | null }> } = {}) {
  return db.$transaction(
    async tx => {
      const wt = await tx.workType.findUniqueOrThrow({ where: { id: workTypeId } });
      const mod = requireModule(wt.key);
      if (!mod.teams) return 0;
      const teams = await loadTeams(tx, [workTypeId]);
      const creators = opts.creatorIds ?? [...new Set(teams.flatMap(teamPeople))];
      const doneKeys = mod.statuses.filter(s => s.category === 'done').map(s => s.key);
      const items = await tx.workItem.findMany({
        where: { workTypeId, archivedAt: null, approvedAt: null, assigneeId: { in: creators }, status: { notIn: doneKeys } },
        include: { workType: true },
      });
      const now = new Date();
      const gained = new Map<string, number>();
      let count = 0;
      for (const item of items) {
        const was = opts.was?.get(item.assigneeId!) ?? { reviewerId: null };
        if (!(await applyReviewDefaultsTx(tx, item, actor, teams, was, now, true))) continue;
        count++;
        const after = await loadItem(tx, item.id);
        const id = after.ownerId !== item.ownerId ? after.ownerId : null;
        if (id && id !== actor.userId) gained.set(id, (gained.get(id) ?? 0) + 1);
      }
      for (const [userId, n] of gained) {
        await notify(tx, userId, { kind: 'item.owner', title: `You now review ${n} more ${mod.itemNoun}${n === 1 ? '' : 's'}`, body: 'Team review defaults changed.', href: `/w/${wt.key}/items?scope=mine` });
      }
      return count;
    },
    { timeout: 30_000 },
  );
}

// ─── Fields ─────────────────────────────────────────────────────

export type FieldValue = string | number | null;

function coerce(field: FieldDef, value: FieldValue): string | number | null {
  if (value === null || value === '') return null;
  if (field.type === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error(`${field.label} must be a number`);
    return n;
  }
  if (field.type === 'date') {
    const d = normalizeDate(value);
    if (!d) throw new Error(`${field.label} must be a date`);
    return d;
  }
  if (field.type === 'url') {
    const s = String(value).trim();
    if (!/^https?:\/\//i.test(s)) throw new Error(`${field.label} must start with http:// or https://`);
    return s;
  }
  if (field.type === 'select') {
    const option = matchOption(field.options ?? [], String(value));
    if (!option) throw new Error(`${field.label} must be one of: ${(field.options ?? []).join(', ')}`);
    return option;
  }
  return String(value).trim();
}

async function updateFieldsTx(tx: Tx, item: ItemWithType, actor: ChangeActor, patch: Record<string, FieldValue>, now: Date, cal: WorkCalendar, note?: string) {
  const mod = requireModule(item.workType.key);
  const data = { ...((item.data ?? {}) as Record<string, unknown>) };
  const update: Prisma.WorkItemUncheckedUpdateInput = {};
  const events: Prisma.WorkItemEventCreateManyInput[] = [];
  const columns: string[] = [];
  // Fields stored in the shared version / test case tables (APK Testing) are written there, not into this run's data.
  const shared: Record<string, string | null> = {};
  let sharedBefore: Record<string, string> | null = null;

  for (const [key, raw] of Object.entries(patch)) {
    const field = mod.fields.find(f => f.key === key);
    if (!field) throw new Error(`Unknown field: ${key}`);
    if (field.computed && actor.source === 'APP') throw new Error(`${field.label} is calculated; change the dates it comes from.`);
    if (actor.ctx && !canEditField(field, actor.ctx)) throw new ForbiddenError(`You can't edit ${field.label}.`);
    const value = coerce(field, raw);
    let before: string | null;
    if (field.source === 'version' || field.source === 'case') {
      sharedBefore ??= await currentApkFields(tx, item.id);
      before = sharedBefore[key] ? sharedBefore[key] : null;
      shared[key] = value === null ? null : String(value);
    } else if (field.source === 'core' && key === 'dueAt') {
      before = item.dueAt ? normalizeDate(item.dueAt) : null;
      update.dueAt = value ? dueDateToInstant(String(value)) : null;
    } else {
      before = data[key] == null ? null : String(data[key]);
      if (value === null) delete data[key];
      else data[key] = value;
    }
    const after = value === null ? null : String(value);
    if (before === after) continue;
    events.push({ itemId: item.id, actorId: actor.userId, type: 'FIELD_CHANGED', field: key, fromValue: before, toValue: after, source: actor.source, at: now, ...(note ? { note } : {}) });
    const col = key === 'dueAt' ? columnFor(mod, 'dueAt') : columnFor(mod, 'data', key);
    if (col) columns.push(col);
  }
  if (!events.length) return;
  if (Object.keys(shared).length) await writeApkFields(tx, item.id, shared);
  const calc = computed(mod, item.externalKey, data, cal);
  if (calc.dueAt !== undefined) update.dueAt = calc.dueAt;
  mod.dataSchema.parse(calc.data);
  await saveItem(tx, item, { ...update, data: calc.data as Prisma.InputJsonValue });
  await tx.workItemEvent.createMany({ data: events });
  await enqueue(tx, item.id, item.workType, mod, actor, columns);

  for (const m of mod.fieldMoves ?? []) {
    if (item.status !== m.from || patch[m.field] == null || patch[m.field] === '') continue;
    const to = mod.statuses.find(s => s.key === m.to)?.state === 'skipped' ? nextActiveAfter(mod.statuses, m.to) : m.to;
    if (to) await changeStatusTx(tx, await loadItem(tx, item.id), { ...actor, ctx: null }, to, now, cal);
    break;
  }
}

export async function updateFields(actor: ChangeActor, itemId: string, patch: Record<string, FieldValue>, opts: { at?: Date; note?: string } = {}) {
  const cal = await workCalendar();
  return db.$transaction(async tx => {
    const item = await loadItem(tx, itemId);
    guardActive(item, actor);
    await updateFieldsTx(tx, item, actor, patch, opts.at ?? new Date(), cal, opts.note);
  });
}

/**
 * Delete a row. The item is archived, not erased: it disappears from every list, report and dashboard, its history
 * stays in the database, and the Google Sheet row (if any) is left alone and will not bring it back.
 */
export async function deleteItem(actor: ChangeActor, itemId: string) {
  return db.$transaction(async tx => {
    const item = await loadItem(tx, itemId);
    guardActive(item, actor);
    if (!canDeleteItem(actor.ctx)) throw new ForbiddenError('You can’t delete items in this work type.');
    if (item.archivedAt) return;
    const now = new Date();
    await saveItem(tx, item, { archivedAt: now });
    await tx.syncOutbox.deleteMany({ where: { itemId, status: 'PENDING' } });
    await tx.workItemEvent.create({
      data: { itemId, actorId: actor.userId, type: 'FIELD_CHANGED', field: 'archivedAt', fromValue: null, toValue: now.toISOString(), source: actor.source, note: 'Deleted', at: now },
    });
    // APK Testing: deleting a version takes its test results with it (and brings them back on undo).
    if (isApkVersion(item)) {
      const runs = await tx.workItem.findMany({ where: { parentId: itemId, archivedAt: null }, select: { id: true } });
      const ids = runs.map(r => r.id);
      await tx.workItem.updateMany({ where: { id: { in: ids } }, data: { archivedAt: now, version: { increment: 1 } } });
      await tx.apkVersion.updateMany({ where: { workTypeId: item.workTypeId, key: item.externalKey }, data: { archivedAt: now } });
      await tx.syncOutbox.deleteMany({ where: { itemId: { in: ids }, status: 'PENDING' } });
      await tx.workItemEvent.createMany({
        data: ids.map(id => ({ itemId: id, actorId: actor.userId, type: 'FIELD_CHANGED' as const, field: 'archivedAt', fromValue: null, toValue: now.toISOString(), source: actor.source, note: `Deleted with APK version ${item.externalKey}`, at: now })),
      });
    }
    // The person who deleted it gets an inbox message with Undo for the next 30 minutes.
    if (actor.userId && actor.source === 'APP') {
      await notify(tx, actor.userId, {
        kind: 'item.deleted',
        title: `Deleted ${shortKey(item.externalKey)}`,
        body: item.title,
        href: `/w/${item.workType.key}/items`,
        data: { itemId, itemKey: item.externalKey, workTypeKey: item.workType.key, undoUntil: undoDeadline(now).toISOString() },
      });
    }
    if (item.parentId) await rollupVersionTx(tx, item.parentId, actor, now, await workCalendar());
  });
}

/**
 * The relay sync archives a journey the relay cut (`archive: true`) or brings it back when the relay allocates it again. No rights
 * check and no undo window: the actor is the sync. The note marks the event, so only a journey the sync archived is brought back.
 */
export async function relayArchive(actor: ChangeActor, itemId: string, archive: boolean, note: string) {
  return db.$transaction(async tx => {
    const item = await loadItem(tx, itemId);
    if (Boolean(item.archivedAt) === archive) return;
    const now = new Date();
    await saveItem(tx, item, { archivedAt: archive ? now : null });
    if (archive) await tx.syncOutbox.deleteMany({ where: { itemId, status: 'PENDING' } });
    await tx.workItemEvent.create({
      data: { itemId, actorId: actor.userId, type: 'FIELD_CHANGED', field: 'archivedAt', fromValue: item.archivedAt?.toISOString() ?? null, toValue: archive ? now.toISOString() : null, source: actor.source, note, at: now },
    });
  });
}

/**
 * The relay starts a journey again from nothing: its state went back to Not started, or it came back into a cut as a new journey.
 * The journey goes back to the first stage here; what its earlier run stamped (dates, Creation stage, developer, review counts)
 * is cleared and its open tickets are closed. The history keeps every line of the earlier run.
 */
export async function relayRestart(actor: ChangeActor, itemId: string, note: string, at?: Date) {
  const cal = await workCalendar();
  return db.$transaction(async tx => {
    let item = await loadItem(tx, itemId);
    const mod = requireModule(item.workType.key);
    const now = at ?? new Date();
    if (item.status !== mod.initialStatus) {
      await changeStatusTx(tx, item, actor, mod.initialStatus, now, cal, { note });
      item = await loadItem(tx, itemId);
    }
    // Every field a stage move stamps or sets, with its half-day field.
    const stamped = new Set<string>();
    for (const m of [...mod.statuses.map(s => s.next), ...mod.transitions]) for (const f of [...(m?.stamp ?? []), ...Object.keys(m?.set ?? {})]) stamped.add(f);
    for (const f of mod.fields) if (f.halfOf && stamped.has(f.halfOf)) stamped.add(f.key);
    const data = (item.data ?? {}) as Record<string, unknown>;
    const clear = Object.fromEntries(mod.fields.filter(f => stamped.has(f.key) && data[f.key] != null).map(f => [f.key, null]));
    if (Object.keys(clear).length) {
      await updateFieldsTx(tx, item, actor, clear, now, cal, note);
      item = await loadItem(tx, itemId);
    }
    if (item.firstStartedAt || item.lastSubmittedAt || item.firstReviewAt || item.approvedAt || item.completedAt || item.reviewRounds || item.developerId) {
      await saveItem(tx, item, { firstStartedAt: null, lastSubmittedAt: null, firstReviewAt: null, approvedAt: null, completedAt: null, reviewRounds: 0, developerId: null });
    }
    const open = await tx.feedback.findMany({ where: { itemId, resolvedAt: null }, select: { id: true, ticketNo: true, title: true, body: true, round: true, createdAt: true } });
    if (open.length) {
      await tx.feedback.updateMany({ where: { id: { in: open.map(t => t.id) } }, data: { resolvedAt: now, closedById: actor.userId } });
      for (const t of open) await ticketStateEvent(tx, itemId, actor, t, 'closed', now, note);
    }
  });
}

/** The relay sync names a journey that has no name here (or still carries the relay's earlier name). */
export async function relayRename(actor: ChangeActor, itemId: string, title: string) {
  return db.$transaction(async tx => {
    const item = await loadItem(tx, itemId);
    if (item.title === title) return;
    const now = new Date();
    await saveItem(tx, item, { title });
    await tx.workItemEvent.create({ data: { itemId, actorId: actor.userId, type: 'FIELD_CHANGED', field: 'title', fromValue: item.title, toValue: title, source: actor.source, note: 'Name from the relay', at: now } });
    const mod = requireModule(item.workType.key);
    const col = columnFor(mod, 'title');
    if (col) await enqueue(tx, item.id, item.workType, mod, actor, [col]);
  });
}

/** Bring back a deleted row, within the undo window (30 minutes). */
export async function restoreItem(actor: ChangeActor, itemId: string) {
  return db.$transaction(async tx => {
    const item = await loadItem(tx, itemId);
    guardActive(item, actor);
    if (!canDeleteItem(actor.ctx)) throw new ForbiddenError('You can’t restore items in this work type.');
    if (!item.archivedAt) return;
    if (!canUndoDelete(item.archivedAt)) throw new Error(`Undo is only possible for ${UNDO_DELETE_MINUTES} minutes after deleting.`);
    const now = new Date();
    await saveItem(tx, item, { archivedAt: null });
    await tx.workItemEvent.create({
      data: { itemId, actorId: actor.userId, type: 'FIELD_CHANGED', field: 'archivedAt', fromValue: item.archivedAt.toISOString(), toValue: null, source: actor.source, note: 'Restored', at: now },
    });
    if (isApkVersion(item)) {
      const runs = await tx.workItem.findMany({ where: { parentId: itemId, archivedAt: item.archivedAt }, select: { id: true } });
      const ids = runs.map(r => r.id);
      await tx.workItem.updateMany({ where: { id: { in: ids } }, data: { archivedAt: null, version: { increment: 1 } } });
      await tx.apkVersion.updateMany({ where: { workTypeId: item.workTypeId, key: item.externalKey }, data: { archivedAt: null } });
      await tx.workItemEvent.createMany({
        data: ids.map(id => ({ itemId: id, actorId: actor.userId, type: 'FIELD_CHANGED' as const, field: 'archivedAt', fromValue: item.archivedAt!.toISOString(), toValue: null, source: actor.source, note: `Restored with APK version ${item.externalKey}`, at: now })),
      });
    }
    // The delete notice becomes a "Restored" notice (no more Undo button).
    await tx.notification.updateMany({
      where: { kind: 'item.deleted', data: { path: ['itemId'], equals: itemId } },
      data: { kind: 'item.restored', title: `Restored ${shortKey(item.externalKey)}`, readAt: now },
    });
    if (item.parentId) await rollupVersionTx(tx, item.parentId, actor, now, await workCalendar());
  });
}

// ─── Feedback & comments ────────────────────────────────────────

export async function addFeedback(
  actor: ChangeActor,
  itemId: string,
  input: { title?: string; body: string; category?: string; severity?: string; /** Who the ticket is for: the item's creator, reviewer or developer. Left out = the usual other side. */ toId?: string; /** Send the item back with the ticket: the stage of the send-back move. */ sendBackTo?: string },
) {
  const body = input.body.trim();
  if (!body) throw new Error('Describe the ticket first');
  const cal = await workCalendar();
  return db.$transaction(async tx => {
    const item = await loadItem(tx, itemId);
    guardActive(item, actor);
    const mod = requireModule(item.workType.key);
    const sendBack = input.sendBackTo ? correctionsMoves(mod, item.status, actor.ctx).find(t => t.to === input.sendBackTo) : undefined;
    if (input.sendBackTo && !sendBack) throw new ForbiddenError(`You can't send this ${mod.itemNoun} back from ${statusDef(mod, item.status).label}.`);
    const sendsBack = Boolean(sendBack);
    if (actor.ctx && !canChat(actor.ctx) && !sendsBack) throw new ForbiddenError(`Only people working on this ${mod.itemNoun} can raise a ticket.`);
    const now = new Date();
    const round = Math.max(1, item.reviewRounds);
    // A send-back ticket is for the person the move hands the item to; any other ticket is for whoever its writer picked.
    const toId = ticketReader(actor.userId, item, { picked: input.toId, sentBackTo: sendBack ? statusDef(mod, sendBack.to).category === 'feedback' ? 'assignee' : 'developer' : null });
    const ticket = await tx.feedback.create({ data: { itemId, round, authorId: actor.userId, body, title: ticketTitle(input.title, body), toId, category: input.category || null, severity: input.severity || null, createdAt: now } });
    await saveItem(tx, item, { feedbackCount: { increment: 1 }, lastFeedbackAt: now });
    // Who wrote it and who it is for go with the event: the relay shows a reviewer's or a steward's feedback to the creator's seat.
    const role = writerRole(actor.ctx);
    const [writer, reader] = await Promise.all([
      actor.userId ? tx.user.findUnique({ where: { id: actor.userId }, select: { name: true } }) : null,
      toId ? tx.user.findUnique({ where: { id: toId }, select: { email: true } }) : null,
    ]);
    const forRole = toId === item.assigneeId ? 'creator' : toId === item.developerId ? 'developer' : toId === item.ownerId ? 'reviewer' : null;
    await tx.workItemEvent.create({ data: { itemId, actorId: actor.userId, type: 'FEEDBACK', note: body, source: actor.source, meta: { ticket: ticketCode(ticket.ticketNo), title: ticket.title, round, category: input.category, severity: input.severity, role, ...(reader?.email ? { for: reader.email.toLowerCase(), for_role: forRole } : {}) }, at: now } });
    // The ticket goes to the other side: creator → developer (else reviewer), anyone else → creator. One message, with who wrote it.
    if (toId && toId !== actor.userId && actor.source === 'APP') {
      const from = writer?.name ? ` · from ${writer.name} (${writerRoleLabel(role, mod)})` : '';
      await notify(tx, toId, { kind: 'item.feedback', title: `New ticket ${ticketCode(ticket.ticketNo)} on ${shortKey(item.externalKey)}`, body: `${ticket.title}${from}`, href: `/w/${item.workType.key}/${item.id}/feedback` });
    }
    if (sendBack) await changeStatusTx(tx, await loadItem(tx, itemId), actor, sendBack.to, now, cal, { withFeedback: true });
  });
}

/**
 * The send-back moves from this stage this person may make: every move that needs a ticket (Journey QA has two: to the creator and to
 * the developer), else the one move to a "sent back" stage.
 */
export function correctionsMoves(mod: WorkTypeDefinition, from: string, ctx: ActorContext | null) {
  const moves = ctx ? allowedTransitions(mod, from, ctx) : mod.transitions.filter(t => t.from === from);
  const withTicket = moves.filter(t => t.requires === 'feedback');
  const found = withTicket.length ? withTicket : moves.filter(t => statusDef(mod, t.to).category === 'feedback').slice(0, 1);
  // An admin's "Set <status>" shortcut reads as a send-back here.
  return found.map(move => (mod.transitions.includes(move) ? move : { ...move, label: `Send back (${statusDef(mod, move.to).label})` }));
}

const ticketOf = (feedbackId: string) =>
  db.feedback.findUniqueOrThrow({ where: { id: feedbackId }, include: { item: { select: { id: true, externalKey: true, workType: { select: { key: true } } } } } });

/** Close a ticket, or reopen it. Only the person who raised it (or an admin). The other side is told. */
export async function resolveFeedback(actor: ChangeActor, feedbackId: string) {
  const fb = await ticketOf(feedbackId);
  if (actor.ctx && !canCloseTicket(actor.ctx, fb, actor.userId)) throw new ForbiddenError('Only the person who raised this ticket can close it.');
  const closing = !fb.resolvedAt;
  const now = new Date();
  await db.$transaction(async tx => {
    await tx.feedback.update({ where: { id: feedbackId }, data: { resolvedAt: closing ? now : null, closedById: closing ? actor.userId : null } });
    await ticketStateEvent(tx, fb.itemId, actor, fb, closing ? 'closed' : 'open', now);
    if (actor.source !== 'APP') return;
    for (const userId of ticketAudience(fb, actor.userId)) {
      await notify(tx, userId, { kind: closing ? 'feedback.closed' : 'feedback.reopened', title: `${ticketCode(fb.ticketNo)} ${closing ? 'closed' : 'reopened'} on ${shortKey(fb.item.externalKey)}`, body: fb.title, href: `/w/${fb.item.workType.key}/${fb.item.id}/feedback` });
    }
  });
}

/** One chat message on a ticket. Both sides (and anyone working on the item) can write; a closed ticket must be reopened first. */
export async function replyFeedback(actor: ChangeActor, feedbackId: string, body: string) {
  const text = body.trim();
  if (!text) throw new Error('Write a message first');
  const fb = await ticketOf(feedbackId);
  if (actor.ctx && !canChat(actor.ctx, fb, actor.userId)) throw new ForbiddenError('Only people working on this journey can reply.');
  if (fb.resolvedAt) throw new Error('This ticket is closed. Reopen it to continue.');
  await db.$transaction(async tx => {
    await tx.feedbackMessage.create({ data: { feedbackId, authorId: actor.userId, body: text } });
    await tx.workItemEvent.create({ data: { itemId: fb.itemId, actorId: actor.userId, type: 'COMMENTED', note: `${ticketCode(fb.ticketNo)}: ${text}`, source: actor.source } });
    if (actor.source !== 'APP') return;
    for (const userId of ticketAudience(fb, actor.userId)) {
      await notify(tx, userId, { kind: 'feedback.reply', title: `${ticketCode(fb.ticketNo)} · new reply on ${shortKey(fb.item.externalKey)}`, body: text, href: `/w/${fb.item.workType.key}/${fb.item.id}/feedback` });
    }
  });
}

export async function addComment(actor: ChangeActor, itemId: string, body: string) {
  const text = body.trim();
  if (!text) throw new Error('Comment cannot be empty');
  if (actor.ctx && !actor.ctx.isAdmin && !actor.ctx.canEdit) throw new ForbiddenError('You have view-only access here.');
  await db.workItemEvent.create({ data: { itemId, actorId: actor.userId, type: 'COMMENTED', note: text, source: actor.source } });
}

// ─── Creation ───────────────────────────────────────────────────

export type NewItem = {
  externalKey: string;
  title: string;
  status?: string;
  assigneeId?: string | null;
  ownerId?: string | null;
  chapterId?: string | null;
  groupKey?: string | null;
  sortOrder?: number;
  dueAt?: Date | null;
  completedAt?: Date | null;
  data?: Record<string, unknown>;
  sheetSnapshot?: Record<string, string> | null;
};

/** Create an item with its first event and stage interval. Used by the admin UI, importer and sheet sync. */
export async function createItemTx(tx: Tx, workType: WorkType, actor: ChangeActor, input: NewItem, now = new Date(), cal: WorkCalendar = DEFAULT_CALENDAR): Promise<WorkItem> {
  const mod = requireModule(workType.key);
  const status = input.status ?? (input.assigneeId ? mod.assignedStatus : mod.initialStatus);
  const def = statusDef(mod, status);
  const marks = new Set(def.marks ?? []);
  // APK Testing: version and test case facts go to their own tables; the run keeps only its own data.
  const apk = mod.storage === 'apk' ? await prepareApkCreate(tx, workType, input) : null;
  // ...and a test result belongs to its APK version item (created here when it is the first result of that version).
  const versionKey = (input.groupKey ?? '').trim();
  const parentId = apk && String(input.data?.testCaseId ?? '').trim() && versionKey ? await ensureVersionItemTx(tx, workType, actor, versionKey, now, cal) : null;
  const calc = computed(mod, input.externalKey, (apk?.data ?? input.data ?? {}) as Record<string, unknown>, cal);
  const data = mod.dataSchema.parse(calc.data) as Prisma.InputJsonValue;
  const dueAt = input.dueAt ?? calc.dueAt ?? null;
  const reached = (m: Parameters<typeof marks.has>[0]) => marks.has(m);
  const pastQueue = def.category !== 'queue';
  const at = actor.source === 'IMPORT' ? null : now;
  // Teams: a new item starts with its creator's default SME reviewer unless one was picked.
  const defaults = mod.teams && input.assigneeId ? reviewDefaults(await loadTeams(tx, [workType.id]), input.assigneeId) : null;
  const item = await tx.workItem.create({
    data: {
      workTypeId: workType.id,
      externalKey: input.externalKey,
      title: input.title,
      status,
      assigneeId: input.assigneeId ?? null,
      ownerId: input.ownerId ?? defaults?.reviewerId ?? null,
      parentId,
      createdById: actor.source === 'APP' ? actor.userId : null,
      chapterId: input.chapterId ?? null,
      groupKey: input.groupKey ?? null,
      sortOrder: input.sortOrder ?? 0,
      dueAt,
      receivedAt: now,
      // Items that arrive mid-flow get the stages they have evidently passed stamped at arrival time.
      // Imported history is unknown, so those stamps stay empty rather than faking durations.
      assignedAt: input.assigneeId ? at : null,
      firstStartedAt: pastQueue && def.category !== 'hold' ? at : null,
      lastSubmittedAt: ['review', 'feedback', 'approved', 'done'].includes(def.category) ? at : null,
      reviewRounds: ['review', 'feedback', 'approved', 'done'].includes(def.category) ? 1 : 0,
      firstReviewAt: reached('review') || ['approved', 'done'].includes(def.category) ? at : null,
      lastFeedbackAt: reached('feedback') ? at : null,
      approvedAt: ['approved', 'done'].includes(def.category) ? at : null,
      completedAt: def.category === 'done' ? input.completedAt ?? at : null,
      data,
      sheetSnapshot: (input.sheetSnapshot ?? undefined) as Prisma.InputJsonValue | undefined,
    },
  });
  await apk?.link(item.id);
  await tx.workItemEvent.create({
    data: {
      itemId: item.id,
      actorId: actor.userId,
      type: actor.source === 'IMPORT' ? 'IMPORTED' : 'CREATED',
      field: 'status',
      toValue: status,
      source: actor.source,
      at: now,
    },
  });
  await tx.workItemStageInterval.create({ data: { itemId: item.id, status, assigneeId: item.assigneeId, enteredAt: now, round: 1 } });
  if (parentId) await rollupVersionTx(tx, parentId, actor, now, cal);
  return item;
}

/** The work item of an APK version (key = the version name). Created, or brought back, when its first result arrives. */
async function ensureVersionItemTx(tx: Tx, workType: WorkType, actor: ChangeActor, versionKey: string, now: Date, cal: WorkCalendar): Promise<string> {
  const found = await tx.workItem.findUnique({ where: { workTypeId_externalKey: { workTypeId: workType.id, externalKey: versionKey } } });
  if (found) {
    if (found.archivedAt) await tx.workItem.update({ where: { id: found.id }, data: { archivedAt: null, version: { increment: 1 } } });
    return found.id;
  }
  const created = await createItemTx(tx, workType, { ...actor, ctx: null }, { externalKey: versionKey, title: versionKey, groupKey: versionKey }, now, cal);
  return created.id;
}

export async function createItem(actor: ChangeActor, workTypeId: string, input: NewItem) {
  if (actor.ctx && !hasCap(actor.ctx, 'create')) throw new ForbiddenError('You don’t have permission to add items here.');
  if (actor.ctx && input.assigneeId && !hasCap(actor.ctx, 'assign')) throw new ForbiddenError('You don’t have permission to assign work here.');
  const cal = await workCalendar();
  return db.$transaction(async tx => {
    const wt = await tx.workType.findUniqueOrThrow({ where: { id: workTypeId } });
    if (actor.source === 'APP' && wt.state !== 'ACTIVE') throw new PausedError(wt.name);
    const exists = await tx.workItem.findUnique({ where: { workTypeId_externalKey: { workTypeId, externalKey: input.externalKey } } });
    if (exists) throw new Error(`${input.externalKey} already exists`);
    const item = await createItemTx(tx, wt, actor, input, new Date(), cal);
    const mod = requireModule(wt.key);
    await enqueue(tx, item.id, wt, mod, actor, (mod.sheet?.columns ?? []).filter(c => c.kind !== 'key').map(c => c.column));
    return item;
  });
}

// Internal building blocks for the sync engine (same rules, inside its own transaction).
export const internals = { handOffToDeveloperTx, setVersionClosedTx, ensureVersionItemTx, rollupVersionTx, loadItem, changeStatusTx, assignTx, updateFieldsTx, saveItem, enqueue, setPersonTx };
