import type { Prisma } from '@prisma/client';
import { hasChapterName, parseRelayChapters, partLabel, relayChapterName } from '@/lib/chapter-codes';
import { CREATION_STAGES, journeyKeyOf, parseJourneyKey } from '@/lib/journey';
import { currentCreationStage, nameFromEmail, parseAllocations, parseChapterStewards, planRelayPeople,
  type StewardMember, parseStatus, parseStatusMeta, planStewards, planTeams, relayHolderWins, subtopicHeldJourneys, type RelayAllocation } from '@/lib/relay-map';
import { feedTouched, isTouched, parseFeed, toolUnavailable, type FeedCursor, type FeedEvent, type Touched } from '@/lib/relay-contract';
import { chapterFeedCursor, chapterFeedRows, keptChapterCursor } from '@/lib/relay-chapters';
import { allocationEventId } from '@/lib/relay-holder';
import { journeyNameUpdates, NAME_FEED_SOURCE, relayJourneyNames } from '@/lib/relay-names';
import { isRelayCut, recutFollow, RELAY_NEW_NOTE, RELAY_TODO_NOTE, relayStandings, todoFollow, type RelayStanding } from '@/lib/relay-standing';
import { RELAY_CUT_NOTE, relayAllocationChapters, relayCameBack, relayCutJourneys, relayRemovedJourneys } from '@/lib/relay-cut';
import { stepOf } from '@/lib/flows';
import { parseProjectSnapshot, planCheck, planCheckLine, planIsWhole, type PlanCheck, type RelayPlan } from '@/lib/relay-plan';
import { relayMismatch, reopenFollow, reopenLine, reopenStanding, reviewDatesFromRelay, reviewMoves, SUBMIT_MOVES, type RelayRow, DEVELOPER_FIX_STAGE, RELAY_TICKET_TITLE, TO_DEVELOPER_NOTE } from '@/lib/relay-review';
import { dayKey, halfOfDay } from '@/lib/time';
import { shortKey } from '@/lib/notifications-core';
import { nextActiveAfter } from '@/lib/stages';
import { journeyPart } from '@/modules/journey-applet/definition';
import { requireModule, statusDef } from '@/modules/registry';
import { db } from '../db';
import { env } from '../env';
import { workCalendar } from '../settings';
import { refreshStages } from '../stages';
import type { RelayClient } from '../relay/client';
import { notify, stewardIds } from './notifications';
import { relaySettled } from './relay-push';
import { addTeamMember } from './teams';
import { addFeedback, assign, changeStatus, createItemTx, relayArchive, relayRename, relayRestart, updateFields, type ChangeActor } from './work-items';

/**
 * Pull the journey relay's ledger into the dashboard. The relay feeds creation (who holds a journey, its Creation stage, its approvals);
 * the dashboard keeps review and everything after it. Re-running is safe: journeys are matched by key, events by the relay's event id.
 * The relay's publish status "up for review" submits the journey here (and moves Changes asked to Correction verification), and "ready for
 * students" closes its review here (which hands it to a developer for design standardization), when it is later than the last stage change
 * made in the dashboard; where the two still disagree the report says what to do (`mismatches`).
 * A reopen on the relay (the steward went back) lowers the Creation stage here to the stage the relay shows now; the review stage is not
 * moved back: a journey reopened while in review or later carries a note, and the chapter's stewards get one Inbox message.
 * Never touched here: any other stage, SME reviewer, developer, feedback, and any person other than the creator.
 *
 * How much is read: the relay's change feed (`sync_feed`, contract in src/lib/relay-contract.ts) says which journeys something was recorded
 * for since the last run, and only those have their status read. Holders, stewards and teams come from one `allocations` call every run.
 * A full pass (every journey read) runs the first time, once a day, on `full`, and whenever the relay has no feed (an older relay).
 * The cursor moves on only after a run with no errors, so a journey that failed is read again next time.
 */
const JOURNEY = 'journey-applet';
const ACTOR: ChangeActor = { userId: null, ctx: null, source: 'RELAY' };
/**
 * The dashboard's own decision in a sync, not an echo of the relay's word: corrections set on the relay after the review go to the
 * developer here, and the relay is to hold ready from content. The relay copies a status move unless its source is the relay.
 */
const DASHBOARD_ACTOR: ChangeActor = { userId: null, ctx: null, source: 'SYSTEM' };
const FULL_EVERY_MS = 24 * 3600_000;
const FEED_PAGES = 20;
const FEED_LIMIT = 500;

/** Where the pull stands: the feed cursor, and when every journey was last read. */
type SyncCursor = { feed?: FeedCursor | null; fullAt?: string | null; /** Where the read of chapter and subtopic rows stands (its own cursor: it starts from the feed's first row). */ chapterFeed?: FeedCursor | null; /** Journey names: where the read of `journey_state` rows stands, and the relay's latest name per journey. */ names?: { cursor: FeedCursor; byKey: Record<string, string>; /** The relay's latest standing of each journey (state, stage, in the cut or not), from the same rows. Absent on a cursor saved before it was kept: the rows are then read again from the first. */ standing?: Record<string, RelayStanding> } | null };

export type RelayReport = {
  dryRun: boolean;
  allocated: number;
  created: string[];
  /** Existing journeys with no creator that the relay holds for a known person: assigned. */
  assigned: string[];
  stageChanges: { key: string; from: string | null; to: string }[];
  /** The relay's publish status moved the journey here: "up for review" submitted it (or sent corrections for verification), "ready from content" closed its review. */
  reviewMoves: { key: string; from: string; to: string }[];
  /** The relay's publish status and the stage here disagree: what to do. */
  mismatches: { key: string; text: string }[];
  eventsAdded: number;
  /** The relay holds the journey for an email that is not a dashboard user (nobody is assigned until they are added). */
  unknownPeople: { key: string; email: string }[];
  /** People the relay names who were not in the dashboard: added (office emails only), with the roles they got. */
  addedPeople?: { email: string; name: string; roles: string[] }[];
  /** People the relay names who could not be added: why. */
  peopleIssues?: string[];
  /** The relay moved the journey to another creator after the dashboard's last reassignment: the dashboard follows. */
  reassigned: { key: string; from: string | null; to: string }[];
  /** The dashboard reassigned the journey after the relay's allocation: kept, reported. */
  creatorDiffers: { key: string; dashboard: string | null; relay: string }[];
  /** People with no team put in the team of their latest relay journey (teams are defaults; nobody is moved). */
  teamChanges: { person: string; team: string; from: string | null }[];
  teamIssues: string[];
  /** Reopened on the relay: the Creation stage here went back to the stage the relay shows now (`to` null = no stage: the chapter or subtopic was reopened). */
  reopened?: { key: string; from: string; to: string | null; reopenStage: string }[];
  /** The dashboard is ahead of the relay (e.g. Published): not changed. */
  dashboardAhead: { key: string; dashboard: string; relay: string }[];
  /** Dashboard journeys the relay has no allocation for (old tracker imports). */
  notOnRelay: string[];
  /** Journeys the relay cut, archived here (at any stage; the relay owns the plan); `cutBack`: archived so, in the relay's plan again, restored. */
  cut?: string[];
  cutBack?: string[];
  /** Journeys that started again here: the relay's state went back to Not started (`todo`), or the relay took a cut journey back as a new one (`new`). */
  restarted?: { key: string; from: string; how: 'todo' | 'new' }[];
  /** In the relay's plan with nobody holding them: kept here with no creator. */
  unheld?: string[];
  /** The dashboard's numbers against the relay's project page, checked in every run (`line` says it in words). */
  numbers?: PlanCheck & { at: string | null; line: string };
  /** Journeys whose Creation stage went back because the relay set the stage back with no reopen (a scope done again). */
  setBack?: { key: string; from: string; to: string }[];
  /** Journeys past their review with no review date: the dates filled from the relay's review times. */
  reviewDates?: { key: string; reviewDate: string; submittedAt?: string }[];
  /** Journeys named from the relay (`journey_state.name`). */
  journeyNames?: { key: string; from: string; to: string }[];
  /** Chapter stewards from the relay's chapter owners: added to (and handed over from) coordinators' chapter lists. */
  stewards: { code: string; steward: string; change: 'added' | 'removed' }[];
  /** Chapter owners the dashboard could not apply (reported, nothing changed). */
  stewardIssues: string[];
  skipped: string[];
  errors: { key: string; error: string }[];
  /** Chapters that had no name here and took the relay's (never one that had a name). */
  chapterNames?: { code: string; title: string }[];
  /** Chapters still without a name: the relay's chapter list does not settle them. */
  chapterUnnamed?: string[];
  /** Feed rows recorded at chapter and subtopic keys (the chapter read, the scopes) kept this run, for the Chapters page. */
  chapterEvents?: number;
  /** How this run read the relay: `feed` = only journeys the change feed named, `full` = every journey, `off` = the relay has no feed (full). */
  feed?: { mode: 'feed' | 'full' | 'off'; events: number; read: number };
};

const empty = (dryRun: boolean): RelayReport => ({ dryRun, allocated: 0, created: [], assigned: [], stageChanges: [], reviewMoves: [], mismatches: [], eventsAdded: 0, unknownPeople: [], addedPeople: [], peopleIssues: [], reassigned: [], creatorDiffers: [], teamChanges: [], teamIssues: [], reopened: [], setBack: [], reviewDates: [], dashboardAhead: [], notOnRelay: [], restarted: [], unheld: [], stewards: [], stewardIssues: [], skipped: [], errors: [] });
const stageIndex = (s: unknown) => CREATION_STAGES.findIndex(x => x === s);
/** What the sync reads of each journey here. */
const ITEM_SELECT = { id: true, externalKey: true, title: true, status: true, ownerId: true, archivedAt: true, assigneeId: true, groupKey: true, data: true, firstStartedAt: true, approvedAt: true, assignee: { select: { name: true } }, events: { where: { type: 'CREATED' }, select: { source: true }, take: 1 } } satisfies Prisma.WorkItemSelect;

const creationStageOf = (item: { data: unknown }): string | null => {
  const v = ((item.data ?? {}) as Record<string, unknown>).creationStage;
  return typeof v === 'string' && v ? v : null;
};

export async function syncRelay(client: RelayClient, opts: { dryRun?: boolean; key?: string; full?: boolean } = {}): Promise<RelayReport> {
  const dryRun = Boolean(opts.dryRun);
  const report = empty(dryRun);
  const wt = await db.workType.findUnique({ where: { key: JOURNEY } });
  if (!wt) throw new Error('The Journey work type is not set up.');
  if (wt.state !== 'ACTIVE') {
    report.skipped.push('Journey is paused: nothing synced.');
    return report;
  }
  await refreshStages(true);
  const mod = requireModule(JOURNEY);
  const only = opts.key ? journeyKeyOf(opts.key) : null;

  // The change feed first, so nothing recorded while this run reads is missed (reading a journey twice changes nothing).
  const saved = ((await db.relaySyncState.findUnique({ where: { workTypeId: wt.id }, select: { cursor: true } }))?.cursor ?? null) as SyncCursor | null;
  let touched: Touched | null = null; // null = a full pass: every journey's status is read
  let nextFeed: FeedCursor | null = saved?.feed ?? null;
  report.feed = { mode: 'full', events: 0, read: 0 };
  if (!only && client.syncFeed) {
    try {
      const recent = saved?.fullAt ? Date.now() - Date.parse(saved.fullAt) < FULL_EVERY_MS : false;
      if (!opts.full && saved?.feed && recent) {
        const events: FeedEvent[] = [];
        let cursor = saved.feed;
        for (let page = 0; page < FEED_PAGES; page++) {
          const got = parseFeed(await client.syncFeed({ after: cursor, limit: FEED_LIMIT }));
          if (!got) throw new Error('unknown tool: the relay has no ledger to feed from');
          events.push(...got.events);
          cursor = { ...cursor, ...got.cursor };
          if (!got.more) break;
        }
        touched = feedTouched(events);
        nextFeed = cursor;
        report.feed = { mode: 'feed', events: events.length, read: 0 };
      } else {
        const head = parseFeed(await client.syncFeed({ head: true }));
        if (!head) throw new Error('unknown tool: the relay has no ledger to feed from');
        nextFeed = head.cursor;
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      touched = null;
      nextFeed = saved?.feed ?? null;
      if (toolUnavailable(message)) report.feed = { mode: 'off', events: 0, read: 0 };
      else report.errors.push({ key: 'feed', error: message });
    }
  } else if (!only) {
    report.feed = { mode: 'off', events: 0, read: 0 };
  }

  // Stages 1 and 2 are recorded under chapter and subtopic keys, which have no journey row here: those feed rows are kept as sent.
  let nextChapterFeed: FeedCursor | null = null;
  if (!only && client.syncFeed && report.feed.mode !== 'off') {
    try {
      let cursor = chapterFeedCursor(saved?.chapterFeed);
      let kept = 0;
      for (let page = 0; page < FEED_PAGES; page++) {
        const got = parseFeed(await client.syncFeed({ after: cursor, limit: FEED_LIMIT }));
        if (!got) break;
        const rows = chapterFeedRows(got.events);
        if (rows.length && !dryRun) kept += (await db.chapterRelayEvent.createMany({ data: rows.map(r => ({ ...r, data: r.data as Prisma.InputJsonValue })), skipDuplicates: true })).count;
        else kept += rows.length;
        cursor = { ...cursor, ...got.cursor };
        if (!got.more) {
          nextChapterFeed = keptChapterCursor(cursor);
          break;
        }
      }
      report.chapterEvents = kept;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (!toolUnavailable(message)) report.errors.push({ key: 'chapter feed', error: message });
    }
  }

  const allocReply = await client.allocations();
  const [items, users, chapters, cal] = await Promise.all([
    db.workItem.findMany({ where: { workTypeId: wt.id }, select: ITEM_SELECT }),
    db.user.findMany({ where: { active: true }, select: { id: true, email: true, name: true } }),
    db.chapter.findMany({ select: { id: true, code: true } }),
    workCalendar(),
  ]);
  const own = parseAllocations(allocReply);
  // Journeys here that the relay holds through their subtopic key follow that key's holder (and its reassignments) too.
  const viaSubtopic = subtopicHeldJourneys(allocReply, items.filter(i => !i.archivedAt).map(i => i.externalKey), new Set(own.map(a => a.key)));
  const allocations = [...own, ...viaSubtopic].filter(a => !only || a.key === only);
  report.allocated = allocations.length;
  const byKey = new Map(items.map(i => [i.externalKey.toUpperCase(), i]));
  const userByEmail = new Map(users.filter(u => u.email).map(u => [u.email!.toLowerCase(), u.id]));
  // The relay's email may differ from the dashboard's (krishna.rander@ vs krishna@): fall back to the name the email spells, when it is unique.
  const idsByName = new Map<string, string[]>();
  for (const u of users) if (u.name) idsByName.set(u.name.trim().toLowerCase().replace(/\s+/g, ' '), [...(idsByName.get(u.name.trim().toLowerCase().replace(/\s+/g, ' ')) ?? []), u.id]);
  const nameById = new Map(users.map(u => [u.id, u.name ?? u.email ?? u.id]));
  const personFor = (email: string) => userByEmail.get(email) ?? (idsByName.get(nameFromEmail(email))?.length === 1 ? idsByName.get(nameFromEmail(email))![0] : null);
  const chapterByCode = new Map(chapters.map(c => [c.code, c.id]));
  const relayKeys = new Set(allocations.map(a => a.key));
  // The relay's own standing of each journey (its state rows), read before anything is decided from it. One journey's run uses what was kept.
  const nextNames = only ? null : await readStates(client, report, saved?.names ?? null);
  const standing: Record<string, RelayStanding> = nextNames?.standing ?? saved?.names?.standing ?? {};
  const standingOf = (key: string) => standing[key.toUpperCase()] ?? null;
  // The relay's project plan (what its project page draws): which journeys exist, and each one's state. Read in every run.
  const plan = only ? null : await readPlan(client, report);
  const planKeys = plan ? new Set(plan.journeys.map(j => j.key.toUpperCase())) : null;
  const inPlan = (key: string): boolean | null => (planKeys ? planKeys.has(key.toUpperCase()) : null);
  // A journey in the plan that nobody holds yet is kept here too, with no creator: the dashboard has every journey the relay has.
  const unheld = new Set<string>();
  for (const j of plan?.journeys ?? []) {
    const key = j.key.toUpperCase();
    if (relayKeys.has(key)) continue;
    unheld.add(key);
    relayKeys.add(key);
    allocations.push({ key, level: 'journey', email: null, name: null, title: null, at: null, team: null });
  }
  report.unheld = [...unheld].sort();
  // A journey the relay cut, or one it does not allocate: kept here when work was started, and said so.
  if (!only) report.notOnRelay = items.filter(i => !i.archivedAt && parseJourneyKey(i.externalKey) && (isRelayCut(standingOf(i.externalKey)) || !relayKeys.has(i.externalKey.toUpperCase()))).map(i => i.externalKey).sort();
  if (!only) await followCuts();

  // Someone the relay names and the dashboard lacks is added first, so this same run gives them their journeys and chapters.
  const willAdd = new Set<string>();
  if (!only) {
    try {
      const gone = await db.user.findMany({ where: { active: false, email: { not: null } }, select: { email: true } });
      const plan = planRelayPeople(allocations.flatMap(a => (a.email ? [a.email] : [])), parseChapterStewards(allocReply), e => Boolean(personFor(e)), env().OFFICE_DOMAINS, new Set(gone.map(u => u.email!.toLowerCase())));
      report.peopleIssues = plan.issues;
      const roles = await db.accessRole.findMany({ where: { workTypeId: wt.id, key: { in: [mod.importRoles?.assignee ?? 'sme-creator', 'coordinator'] } }, select: { id: true, key: true, name: true } });
      const creatorRole = roles.find(r => r.key !== 'coordinator');
      const stewardRole = roles.find(r => r.key === 'coordinator');
      for (const p of plan.add) {
        const give = [...(p.creator && creatorRole ? [creatorRole] : []), ...(p.chapters.length && stewardRole ? [stewardRole] : [])];
        if (!give.length) {
          report.peopleIssues.push(`${p.email}: no role to give in Journey`);
          continue;
        }
        report.addedPeople!.push({ email: p.email, name: p.name, roles: give.map(r => r.name) });
        willAdd.add(p.email);
        if (dryRun) continue;
        // A steward's chapter list starts with the relay's chapters: an empty list would mean every chapter.
        const user = await db.user.create({ data: { email: p.email, name: p.name, active: true, memberships: { create: { workTypeId: wt.id, groupKeys: p.chapters, roles: { create: give.map(r => ({ roleId: r.id })) } } } }, select: { id: true } });
        userByEmail.set(p.email, user.id);
        nameById.set(user.id, p.name);
      }
    } catch (e) {
      report.errors.push({ key: 'people', error: e instanceof Error ? e.message : String(e) });
    }
  }

  if (!only) await syncStewards(wt.id, parseChapterStewards(allocReply), report, dryRun);

  // A journey the feed did not name is not read: its relay status is the one already kept here.
  const lastPublish = new Map<string, { what: string | null; at: Date }>();
  if (touched) for (const r of await db.relayEvent.findMany({ where: { kind: 'publish', withdrawn: false, item: { workTypeId: wt.id } }, orderBy: { at: 'asc' }, select: { itemId: true, what: true, at: true } })) lastPublish.set(r.itemId, r);
  // Who holds each journey on the relay is kept (kind `allocation`), so a creator changed here can be told apart from the relay's holder.
  const keptAllocations = new Set((await db.relayEvent.findMany({ where: { kind: 'allocation', item: { workTypeId: wt.id } }, select: { itemId: true, eventId: true } })).map(r => `${r.itemId}|${r.eventId}`));
  // Likewise a reopen that still stands: the rows kept here say so (the reopens, and the approvals of the journeys that have one).
  const kept = new Map<string, RelayRow[]>();
  if (touched) {
    const reopens = await db.relayEvent.findMany({ where: { kind: 'reopen', item: { workTypeId: wt.id } }, select: { itemId: true, kind: true, stage: true, at: true, withdrawn: true } });
    const approvals = reopens.length ? await db.relayEvent.findMany({ where: { kind: 'approval', itemId: { in: [...new Set(reopens.map(r => r.itemId))] } }, select: { itemId: true, kind: true, stage: true, at: true, withdrawn: true } }) : [];
    for (const r of [...reopens, ...approvals]) kept.set(r.itemId, [...(kept.get(r.itemId) ?? []), r]);
  }

  for (const a of allocations) {
    try {
      await syncOne(a);
    } catch (e) {
      report.errors.push({ key: a.key, error: e instanceof Error ? e.message : String(e) });
    }
  }

  if (!only) {
    try {
      await syncTeams(
        wt.id,
        // Teams follow journey allocations only: a subtopic row's team can name a person ("Aswin"), not a team.
        own.flatMap(a => {
          const userId = a.email ? personFor(a.email) : null;
          return userId ? [{ userId, team: a.team, at: a.at }] : [];
        }),
        nameById,
        report,
        dryRun,
      );
    } catch (e) {
      report.errors.push({ key: 'teams', error: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * The relay owns the plan. A journey it cut is archived here at any stage; a journey archived so that is in the plan again
   * comes back (before syncOne skips it): as it was when the relay carries on with it, from the start when the relay starts it again.
   */
  async function followCuts() {
    try {
      const removed = relayRemovedJourneys(items.map(i => ({ key: i.externalKey, archived: Boolean(i.archivedAt), cut: isRelayCut(standingOf(i.externalKey)), inPlan: inPlan(i.externalKey) })));
      // A journey the relay has no state row for: archived only when it was made by the relay and never started (as before).
      const never = relayCutJourneys(
        items.filter(i => !standingOf(i.externalKey)).map(i => ({ key: i.externalKey, status: i.status, archived: Boolean(i.archivedAt), started: Boolean(i.firstStartedAt), madeByRelay: i.events[0]?.source === 'RELAY' })),
        relayKeys,
        relayAllocationChapters(allocationKeys(allocReply)),
        mod.initialStatus,
      );
      const cut = [...new Set([...removed, ...never])].sort();
      report.cut = cut;
      report.notOnRelay = report.notOnRelay.filter(k => !cut.includes(k));
      const archived = items.filter(i => i.archivedAt && parseJourneyKey(i.externalKey));
      const lastArchive = archived.length
        ? await db.workItemEvent.findMany({ where: { itemId: { in: archived.map(i => i.id) }, field: 'archivedAt' }, orderBy: { at: 'desc' }, select: { itemId: true, note: true } })
        : [];
      const back = archived.flatMap(i => {
        const s = standingOf(i.externalKey);
        const how = relayCameBack({ archivedByCut: lastArchive.find(e => e.itemId === i.id)?.note === RELAY_CUT_NOTE, state: s?.state ?? null, inCut: s ? s.inCut : null, allocated: relayKeys.has(i.externalKey.toUpperCase()), inPlan: inPlan(i.externalKey) });
        return how ? [{ i, how }] : [];
      });
      report.cutBack = back.map(b => b.i.externalKey).sort();
      for (const { i, how } of back) {
        if (how === 'new' && (i.status !== mod.initialStatus || creationStageOf(i))) report.restarted!.push({ key: i.externalKey, from: statusDef(mod, i.status).label, how: 'new' });
      }
      if (dryRun) return;
      for (const key of cut) {
        const i = byKey.get(key.toUpperCase())!;
        await relayArchive(ACTOR, i.id, true, RELAY_CUT_NOTE);
        i.archivedAt = new Date();
      }
      for (const { i, how } of back) {
        await relayArchive(ACTOR, i.id, false, how === 'new' ? RELAY_NEW_NOTE : 'In the relay\'s plan again');
        if (how === 'new') await relayRestart(ACTOR, i.id, RELAY_NEW_NOTE);
        Object.assign(i, await db.workItem.findUniqueOrThrow({ where: { id: i.id }, select: ITEM_SELECT }));
      }
    } catch (e) {
      report.errors.push({ key: 'cut journeys', error: e instanceof Error ? e.message : String(e) });
    }
  }

  async function syncOne(a: RelayAllocation) {
    let item = byKey.get(a.key);
    const existed = Boolean(item);
    const relayState = standingOf(a.key);
    // A journey the relay cut is not read, and not made here, even while an allocation row still names it.
    if (isRelayCut(relayState) && inPlan(a.key) !== true) return;
    if (item?.archivedAt) {
      report.skipped.push(`${a.key} is deleted in the dashboard`);
      return;
    }
    const assigneeId = a.email ? personFor(a.email) : null;
    if (a.email && !assigneeId && !willAdd.has(a.email.toLowerCase())) report.unknownPeople.push({ key: a.key, email: a.email });
    if (!item) {
      report.created.push(a.key);
      if (!dryRun) {
        const parsed = parseJourneyKey(a.key)!;
        const created = await db.$transaction(async tx => {
          let chapterId = chapterByCode.get(parsed.chapter);
          if (!chapterId) {
            chapterId = (await tx.chapter.create({ data: { code: parsed.chapter, grade: parsed.grade, part: partLabel(parsed.part), chapterNo: Number(parsed.chapter.slice(-2)), title: parsed.chapter } })).id;
            chapterByCode.set(parsed.chapter, chapterId);
          }
          const row = await createItemTx(tx, wt!, ACTOR, { externalKey: a.key, title: a.title ?? a.key, assigneeId, chapterId, groupKey: parsed.chapter, sortOrder: Number(parsed.subtopic.slice(2)) * 100 + parsed.journey, data: {} }, new Date(), cal);
          if (assigneeId) await notify(tx, assigneeId, { kind: 'item.assigned', title: `Journey allocated to you: ${shortKey(a.key)}`, body: row.title, href: `/w/${JOURNEY}/${row.id}` });
          return row;
        });
        item = { id: created.id, externalKey: a.key, title: created.title, status: created.status, ownerId: created.ownerId, archivedAt: null, assigneeId, groupKey: parsed.chapter, data: created.data, firstStartedAt: created.firstStartedAt, approvedAt: null, assignee: null, events: [{ source: 'RELAY' as const }] };
        byKey.set(a.key, item);
      }
    } else if (assigneeId && !item.assigneeId) {
      // Held on the relay, nobody on it here (e.g. the person was added to People after the journey): give it to them.
      report.assigned.push(a.key);
      if (!dryRun) {
        await assign(ACTOR, item.id, assigneeId);
        item = { ...item, assigneeId };
        byKey.set(a.key, item);
      }
    } else if (a.email && item.assigneeId !== assigneeId && assigneeId) {
      // Reassigned on the relay after anyone here last reassigned it: follow the relay. A later change made here stands.
      const lastHere = await db.workItemEvent.findFirst({ where: { itemId: item.id, type: { in: ['ASSIGNED', 'UNASSIGNED'] }, source: 'APP' }, orderBy: { at: 'desc' }, select: { at: true } });
      if (relayHolderWins(a.at, lastHere?.at ?? null)) {
        report.reassigned.push({ key: a.key, from: item.assignee?.name ?? null, to: nameById.get(assigneeId) ?? a.email });
        if (!dryRun) {
          await assign(ACTOR, item.id, assigneeId);
          const id = item.id;
          await db.$transaction(tx => notify(tx, assigneeId, { kind: 'item.assigned', title: `Journey allocated to you: ${shortKey(a.key)}`, body: a.title ?? a.key, href: `/w/${JOURNEY}/${id}` }));
          item = { ...item, assigneeId, assignee: { name: nameById.get(assigneeId) ?? null } };
          byKey.set(a.key, item);
        }
      } else {
        report.creatorDiffers.push({ key: a.key, dashboard: item.assignee?.name ?? null, relay: a.email });
      }
    }

    // The relay's own state says Not started while the journey here is further on: it starts again here.
    const relayTodo = Boolean(relayState && relayState.inCut && relayState.state === 'todo');
    if (relayTodo && item && existed && (item.status !== mod.initialStatus || creationStageOf(item))) {
      const lastHere = await db.workItemEvent.findFirst({ where: { itemId: item.id, source: 'APP', OR: [{ type: 'STATUS_CHANGED' }, { type: 'FIELD_CHANGED', field: 'creationStage' }] }, orderBy: { at: 'desc' }, select: { at: true } });
      const follow = todoFollow({ standing: relayState, ahead: true, reviewClosed: Boolean(item.approvedAt) || ['closed', 'after', 'done'].includes(journeyPart(mod, item.status)), lastHereAt: lastHere?.at ?? null });
      if (follow) {
        const stage = creationStageOf(item);
        report.restarted!.push({ key: a.key, from: [statusDef(mod, item.status).label, stage].filter(Boolean).join(' · '), how: 'todo' });
        if (!dryRun) {
          await relayRestart(ACTOR, item.id, RELAY_TODO_NOTE, await inOrder(item.id, follow.at));
          item = await db.workItem.findUniqueOrThrow({ where: { id: item.id }, select: ITEM_SELECT });
          byKey.set(a.key, item);
        }
      }
    }

    if (item && !dryRun && !unheld.has(a.key)) {
      const eventId = allocationEventId(a.key, a.email, a.at);
      if (!keptAllocations.has(`${item.id}|${eventId}`)) {
        await db.relayEvent.createMany({ data: [{ itemId: item.id, eventId, kind: 'allocation', what: a.email ? 'Allocated' : 'Released', approver: a.email, at: a.at ?? new Date() }], skipDuplicates: true });
        keptAllocations.add(`${item.id}|${eventId}`);
      }
    }

    // A journey the feed did not name is read all the same when the relay status kept here still has a move to make
    // (a status this sync did not follow before): the gap closes in this run, not at the next full pass.
    const owed = touched && existed && item && !isTouched(a.key, touched) ? lastPublish.get(item.id) : null;
    const lastMoveHere = owed?.what ? await db.workItemEvent.findFirst({ where: { itemId: item!.id, type: 'STATUS_CHANGED', source: 'APP' }, orderBy: { at: 'desc' }, select: { at: true } }) : null;
    const owedMoves = owed?.what ? reviewMoves(item!.status, { status: owed.what, at: owed.at }, lastMoveHere?.at ?? null) : [];
    if (touched && existed && item && !isTouched(a.key, touched) && !owedMoves.length) {
      const p = lastPublish.get(item.id);
      const text = p ? relayMismatch(item.status, journeyPart(mod, item.status), p.what) : null;
      const reopened = reopenLine(journeyPart(mod, item.status), reopenStanding(kept.get(item.id) ?? [], creationStageOf(item)));
      const said = [reopened, text && !(await relaySettled(item.id, p!.at)) ? text : null].filter(Boolean).join(' ');
      if (said) report.mismatches.push({ key: a.key, text: said });
      return;
    }
    if (report.feed) report.feed.read++;
    const reply = await client.journeyStatus(a.key);
    const events = parseStatus(reply);
    const meta = parseStatusMeta(reply);
    const fallback = currentCreationStage(events);
    const stage = meta.stage ?? fallback.stage;
    const at = meta.stage ? (meta.at ?? fallback.at) : fallback.at;
    const before = item ? ((item.data ?? {}) as Record<string, unknown>).creationStage : null;
    let newReopen = false;
    if (item && !dryRun && events.length) {
      const known = new Set((await db.relayEvent.findMany({ where: { itemId: item.id }, select: { eventId: true } })).map(e => e.eventId));
      const fresh = events.filter(e => !known.has(e.eventId));
      newReopen = fresh.some(e => e.kind === 'reopen');
      if (fresh.length) {
        await db.relayEvent.createMany({ data: fresh.map(e => ({ itemId: item!.id, ...e })) as Prisma.RelayEventCreateManyInput[], skipDuplicates: true });
        report.eventsAdded += fresh.length;
      }
      // An approval withdrawn later on the relay stops counting.
      const gone = events.filter(e => e.withdrawn).map(e => e.eventId);
      if (gone.length) await db.relayEvent.updateMany({ where: { itemId: item.id, eventId: { in: gone } }, data: { withdrawn: true } });
    } else if (item == null) {
      report.eventsAdded += events.length;
    }
    let stageNow: string | null = typeof before === 'string' && before ? before : null;
    await syncStage();
    const publishText = await syncReview();
    await syncReopen(publishText);

    async function syncStage() {
      // Not started on the relay: stage rows that no longer count there move nothing here.
      if (relayTodo) return;
      // Reopened on the relay and ahead here: the Creation stage follows the relay back, unless it was changed here after the reopen.
      if (stageNow && events.some(e => e.kind === 'reopen') && (meta.reopenedAbove || (stage && stageIndex(stageNow) > stageIndex(stage)))) {
        const lastHere = item ? await db.workItemEvent.findFirst({ where: { itemId: item.id, type: 'FIELD_CHANGED', field: 'creationStage', source: 'APP' }, orderBy: { at: 'desc' }, select: { at: true } }) : null;
        const follow = reopenFollow({ here: stageNow, relayStage: stage, reopenedAbove: meta.reopenedAbove, rows: events, lastHereAt: lastHere?.at ?? null });
        if (follow) {
          report.reopened!.push({ key: a.key, from: stageNow, to: follow.to, reopenStage: follow.note.replace(/^Reopened on the relay at /, '') });
          if (!dryRun && item) {
            await updateFields(ACTOR, item.id, { creationStage: follow.to }, { at: await inOrder(item.id, follow.at), note: follow.note });
            item = { ...item, data: { ...((item.data ?? {}) as Record<string, unknown>), creationStage: follow.to } as Prisma.JsonValue };
            byKey.set(a.key, item);
          }
          stageNow = follow.to;
          return;
        }
      }
      if (!stage || before === stage) return;
      if (stageIndex(before) > stageIndex(stage)) {
        // Published is this side's own step after Ship; the relay's last stage is Ship. That is the two in step, not one ahead.
        if (before === 'Published' && stage === '5 · Ship') return;
        // Set back on the relay with no reopen (a scope done again): the Creation stage follows the relay's own state row back,
        // unless it was changed here after that.
        const lastHere = item ? await db.workItemEvent.findFirst({ where: { itemId: item.id, type: 'FIELD_CHANGED', field: 'creationStage', source: 'APP' }, orderBy: { at: 'desc' }, select: { at: true } }) : null;
        const back = recutFollow({ here: typeof before === 'string' ? before : null, relayStage: stage, standing: standingOf(a.key), lastHereAt: lastHere?.at ?? null });
        if (back) {
          report.setBack!.push({ key: a.key, from: String(before), to: back.to });
          if (!dryRun && item) {
            await updateFields(ACTOR, item.id, { creationStage: back.to }, { at: await inOrder(item.id, back.at), note: back.note });
            item = { ...item, data: { ...((item.data ?? {}) as Record<string, unknown>), creationStage: back.to } as Prisma.JsonValue };
            byKey.set(a.key, item);
          }
          stageNow = back.to;
          return;
        }
        report.dashboardAhead.push({ key: a.key, dashboard: String(before), relay: stage });
        return;
      }
      report.stageChanges.push({ key: a.key, from: typeof before === 'string' ? before : null, to: stage });
      stageNow = stage;
      if (dryRun || !item) return;
      await updateFields(ACTOR, item.id, { creationStage: stage }, { at: await inOrder(item.id, at) });
    }

    /** A reopen that still stands on a journey in review or later: the review stage is not moved back. The journey carries a note, and the chapter's stewards are told once, when the reopen is first seen. */
    async function syncReopen(publishText: string | null) {
      if (!item) return;
      const line = reopenLine(journeyPart(mod, item.status), reopenStanding(events, stageNow));
      const said = [line, publishText].filter(Boolean).join(' ');
      if (said) report.mismatches.push({ key: a.key, text: said });
      if (!line || !newReopen) return;
      const { id, title, groupKey } = item;
      await db.$transaction(async tx => {
        for (const userId of await stewardIds(tx, wt!.id, groupKey)) await notify(tx, userId, { kind: 'item.relay-reopened', title: `Reopened on the relay: ${shortKey(a.key)}`, body: `${title} · ${line}`, href: `/w/${JOURNEY}/${id}` });
      });
    }

    /** The relay's publish status against the stage here: "up for review" submits, "corrections in progress" asks for changes, "ready from content" closes the review; what is still out of step comes back as a note. */
    async function syncReview(): Promise<string | null> {
      if (!item || !meta.publishStatus) return null;
      const publish = { status: meta.publishStatus, at: meta.publishAt };
      const lastHere = await db.workItemEvent.findFirst({ where: { itemId: item.id, type: 'STATUS_CHANGED', source: 'APP' }, orderBy: { at: 'desc' }, select: { at: true } });
      const moves = reviewMoves(item.status, publish, lastHere?.at ?? null);
      let status = item.status;
      // Moved to the developer in this run: the relay is told with this run's push, so it is not out of step yet.
      let toldRelay = false;
      if (moves.length) {
        const from = item.status;
        status = moves[moves.length - 1];
        const closing = publish.status === 'ready_from_content';
        const corrections = publish.status === 'corrections_wip';
        // Corrections after the review: the developer's (Design changes asked).
        const toDeveloper = corrections && status === DEVELOPER_FIX_STAGE;
        const note = closing ? 'Ready from content on the relay' : toDeveloper ? TO_DEVELOPER_NOTE : corrections ? 'Corrections asked on the relay' : 'Up for review on the relay';
        // A closed review is handed on at once (design standardization): a dry run names that stage too.
        const hand = mod.developerHandoff;
        if (dryRun && hand && status === hand.after) status = nextActiveAfter(mod.statuses, hand.after) ?? status;
        if (!dryRun) {
          // A review that ends (or asks for changes) on the relay was submitted when the creator first called it up for review there.
          const firstUp = events.find(e => e.kind === 'publish' && e.what === 'up_for_review' && publish.at && e.at <= publish.at)?.at ?? publish.at;
          // The move to the developer is dated just after the relay's status, so the relay reads it as the later word.
          for (const to of moves) await changeStatus(toDeveloper ? DASHBOARD_ACTOR : ACTOR, item.id, to, { at: await inOrder(item.id, toDeveloper ? new Date(publish.at!.getTime() + 1) : (closing || corrections) && SUBMIT_MOVES.has(to) ? firstUp : publish.at), note });
          // Closing hands it on to design standardization; a paused or skipped stage may land it elsewhere.
          const now = await db.workItem.findUniqueOrThrow({ where: { id: item.id }, select: { status: true, developerId: true } });
          status = now.status;
          const { id, ownerId, title } = item;
          const href = `/w/${JOURNEY}/${id}`;
          // What the relay asked for goes to the developer as a ticket: the relay's note, from the person who set it there.
          if (toDeveloper && meta.publishNote) {
            const by = meta.publishBy ? await db.user.findFirst({ where: { email: { equals: meta.publishBy, mode: 'insensitive' } }, select: { id: true } }) : null;
            const said = `${meta.publishNote}\n\nSet on the relay${meta.publishBy ? ` by ${meta.publishBy}` : ''}.`;
            await addFeedback({ userId: by && by.id !== now.developerId ? by.id : null, ctx: null, source: 'SYSTEM' }, id, { title: RELAY_TICKET_TITLE, body: said, toId: now.developerId ?? undefined });
          }
          // Closed → the developer; corrections → the creator, or after the review the developer; submitted → the reviewer.
          const tell = closing || toDeveloper ? now.developerId : corrections ? item.assigneeId : ownerId;
          // Back to the developer with no developer on the journey: the chapter's stewards are told.
          if (toDeveloper && !tell) {
            const { groupKey } = item;
            await db.$transaction(async tx => {
              for (const userId of await stewardIds(tx, wt!.id, groupKey)) await notify(tx, userId, { kind: 'item.feedback', title: `Corrections asked on the relay, no developer: ${shortKey(a.key)}`, body: title, href });
            });
          }
          if (tell) {
            await db.$transaction(tx =>
              notify(
                tx,
                tell,
                closing
                  ? { kind: 'item.developer', title: `Check design standardization: ${shortKey(a.key)}`, body: title, href }
                  : toDeveloper
                    ? { kind: 'item.feedback', title: `Corrections asked on the relay: ${shortKey(a.key)}`, body: title, href }
                    : corrections
                      ? { kind: 'item.feedback', title: `Changes asked on the relay: ${shortKey(a.key)}`, body: title, href }
                    : { kind: 'item.submitted', title: `${statusDef(mod, status).label}: ${shortKey(a.key)}`, body: title, href },
              ),
            );
          }
          item = { ...item, status };
          byKey.set(a.key, item);
          toldRelay = toDeveloper;
        }
        report.reviewMoves.push({ key: a.key, from: statusDef(mod, from).label, to: statusDef(mod, status).label });
      }
      // Past its review here with no review date (a later stage was set by hand): the dates come from the relay's review times.
      const data = (item.data ?? {}) as Record<string, unknown>;
      const dates = moves.length ? null : reviewDatesFromRelay({ part: journeyPart(mod, status), reviewDate: data.reviewDate, submittedAt: data.submittedAt, publish, upForReviewAt: events.filter(e => e.kind === 'publish' && e.what === 'up_for_review').map(e => e.at) });
      if (dates) {
        const cal = await workCalendar();
        const patch: Record<string, string> = { reviewDate: dayKey(dates.reviewAt, cal.tz) };
        if (dates.submittedAt) Object.assign(patch, { submittedAt: dayKey(dates.submittedAt, cal.tz), submittedHalf: halfOfDay(dates.submittedAt, cal) });
        report.reviewDates!.push({ key: a.key, reviewDate: patch.reviewDate, ...(patch.submittedAt ? { submittedAt: patch.submittedAt } : {}) });
        if (!dryRun) {
          await updateFields(ACTOR, item.id, patch, { at: await inOrder(item.id, dates.reviewAt), note: 'Review dates from the relay (ready from content)' });
          // The stage times the reports read: only the ones still empty.
          const now = await db.workItem.findUniqueOrThrow({ where: { id: item.id }, select: { approvedAt: true, firstReviewAt: true, lastSubmittedAt: true, reviewRounds: true, data: true } });
          await db.workItem.update({
            where: { id: item.id },
            data: {
              ...(now.approvedAt ? {} : { approvedAt: dates.reviewAt }),
              ...(now.firstReviewAt ? {} : { firstReviewAt: dates.reviewAt }),
              ...(now.lastSubmittedAt ? {} : { lastSubmittedAt: dates.submittedAt ?? dates.reviewAt, reviewRounds: Math.max(1, now.reviewRounds) }),
            },
          });
          item = { ...item, data: now.data };
          byKey.set(a.key, item);
        }
      }
      const text = toldRelay ? null : relayMismatch(status, journeyPart(mod, status), publish.status);
      // Not a flag when the stage here changed after the relay's status and the relay has been told (its dashboard log holds it).
      return text && !(await relaySettled(item.id, publish.at)) ? text : null;
    }
  }

  /** History stays in order: never dated before the journey's last recorded change, nor in the future. */
  async function inOrder(itemId: string, at: Date | null): Promise<Date | undefined> {
    if (!at || at.getTime() > Date.now()) return undefined;
    const last = await db.workItemEvent.findFirst({ where: { itemId }, orderBy: { at: 'desc' }, select: { at: true } });
    return last && at < last.at ? last.at : at;
  }

  if (!only) await nameChapters(client, report, dryRun);
  if (nextNames) await nameJourneys(report, dryRun, wt.id, nextNames.byKey, saved?.names?.byKey ?? {});

  // The project numbers, checked in every run: the dashboard's open journeys against the relay's plan, one by one.
  if (plan) {
    try {
      const flows = mod.flows ?? [];
      const rows = await db.workItem.findMany({ where: { workTypeId: wt.id, archivedAt: null, parentId: null }, select: { externalKey: true, status: true, data: true } });
      const here = rows
        .filter(r => parseJourneyKey(r.externalKey))
        .map(r => {
          const at = stepOf(flows, { status: r.status, data: (r.data ?? {}) as Record<string, unknown> });
          // Past the review (the dashboard flow), or sent back by QA here: the relay's state for it is Ready from content.
          // The developer's correction loop is in the dashboard flow, so it is Ready from content too: a developer's
          // correction does not go on the relay. Only a correction given to the creator (Changes asked) is In corrections.
          const state = !at ? null : at.flow.key !== 'relay' || at.step.key === 'ready' || ((r.data ?? {}) as Record<string, unknown>).qaFix === 'Yes' ? 'done' : at.step.key;
          return { key: r.externalKey.toUpperCase(), state };
        });
      const check = planCheck(plan, here);
      report.numbers = { ...check, at: plan.at, line: planCheckLine(check) };
    } catch (e) {
      report.errors.push({ key: 'project numbers', error: e instanceof Error ? e.message : String(e) });
    }
  }

  if (!dryRun) {
    const ok = report.errors.length === 0;
    // The cursor moves only after a clean run of every key; one journey's run leaves it where it was.
    const base: SyncCursor | null = only ? saved : ok ? { feed: nextFeed, fullAt: touched ? (saved?.fullAt ?? null) : new Date().toISOString() } : saved;
    // The chapter rows are kept by the feed's own id, so their cursor moves on its own: reading a row again adds nothing.
    const chapterFeed = nextChapterFeed ?? saved?.chapterFeed ?? null;
    const names = nextNames ?? saved?.names ?? null;
    const cursor: SyncCursor | null = base || chapterFeed || names ? { ...(base ?? {}), ...(chapterFeed ? { chapterFeed } : {}), ...(names ? { names } : {}) } : null;
    const row = { lastRunAt: new Date(), ok, report: report as unknown as Prisma.InputJsonValue, ...(cursor ? { cursor: cursor as unknown as Prisma.InputJsonValue } : {}) };
    await db.relaySyncState.upsert({ where: { workTypeId: wt.id }, create: { workTypeId: wt.id, ...row }, update: row });
  }
  return report;
}

/** The relay's chapter owner is the chapter's steward: a coordinator whose chapter list holds the code (see `planStewards`). */
/**
 * Chapters without a name here (none, or their own code: what this sync writes for a chapter it has not seen) take the name the relay's
 * chapter list gives. A chapter that has a name is never changed. The relay is read only when a chapter needs a name, and a relay
 * without the list, or a token that may not read it, is not an error: the chapters stay listed as unnamed.
 */
async function nameChapters(client: RelayClient, report: RelayReport, dryRun: boolean) {
  const unnamed = (await db.chapter.findMany({ select: { id: true, code: true, title: true } })).filter(c => !hasChapterName(c.code, c.title));
  // A row made in this dry run does not exist yet: report it as it would be.
  const pending = dryRun ? [...new Set(report.created.map(k => parseJourneyKey(k)?.chapter).filter((c): c is string => Boolean(c)))] : [];
  const known = dryRun && pending.length ? new Set((await db.chapter.findMany({ where: { code: { in: pending } }, select: { code: true } })).map(c => c.code)) : new Set<string>();
  const need = [...unnamed.map(c => ({ id: c.id as string | null, code: c.code })), ...pending.filter(c => !known.has(c)).map(code => ({ id: null, code }))];
  if (!need.length || !client.chapters) return;
  let relay: ReturnType<typeof parseRelayChapters>;
  try {
    relay = parseRelayChapters(await client.chapters());
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (!toolUnavailable(message)) report.errors.push({ key: 'chapter names', error: message });
    report.chapterUnnamed = need.map(c => c.code);
    return;
  }
  report.chapterNames = [];
  report.chapterUnnamed = [];
  for (const c of need) {
    const title = relayChapterName(c.code, relay);
    if (!title) {
      report.chapterUnnamed.push(c.code);
      continue;
    }
    report.chapterNames.push({ code: c.code, title });
    if (!dryRun && c.id) await db.chapter.update({ where: { id: c.id }, data: { title } });
  }
}

async function syncStewards(workTypeId: string, stewards: { code: string; email: string }[], report: RelayReport, dryRun: boolean) {
  if (!stewards.length) return;
  const rows = await db.workTypeMember.findMany({
    where: { workTypeId, user: { active: true } },
    select: { userId: true, groupKeys: true, user: { select: { email: true, name: true, isAdmin: true } }, roles: { select: { role: { select: { capAssign: true, canEdit: true } } } } },
  });
  // Admins named by the relay but not in this work type yet: they can be made steward too.
  const named = [...new Set(stewards.map(s => s.email))];
  const outsiders = await db.user.findMany({
    where: { isAdmin: true, active: true, email: { in: named, mode: 'insensitive' }, NOT: { id: { in: rows.map(r => r.userId) } } },
    select: { id: true, email: true, name: true },
  });
  const members: StewardMember[] = [
    ...rows.map(r => ({ userId: r.userId, email: r.user.email, groupKeys: r.groupKeys, coordinator: r.roles.some(x => x.role.capAssign && x.role.canEdit), admin: r.user.isAdmin })),
    ...outsiders.map(u => ({ userId: u.id, email: u.email, groupKeys: [], coordinator: false, admin: true })),
  ];
  const isMember = new Set(rows.map(r => r.userId));
  const nameOf = new Map([...rows.map(r => [r.userId, r.user.name ?? r.user.email ?? r.userId] as const), ...outsiders.map(u => [u.id, u.name ?? u.email ?? u.id] as const)]);
  const plan = planStewards(stewards, members);
  for (const u of plan.unknown) report.stewardIssues.push(`${u.code}: ${u.email} has no Journey access (give them the Steward role in People)`);
  for (const u of plan.notCoordinator) report.stewardIssues.push(`${u.code}: ${u.email} is in Journey without the Steward role`);
  for (const u of plan.steersAll) report.stewardIssues.push(`${u.code}: ${u.email} already steers every chapter (no chapter list), left as is`);
  for (const k of plan.keptLast) report.stewardIssues.push(`${k.code}: still on ${nameOf.get(k.userId)}, their only chapter`);
  for (const k of plan.keptCurrent) report.stewardIssues.push(`${k.code}: ${nameOf.get(k.userId)} stays its steward (default); ${nameOf.get(k.adminId)} steers it as admin`);
  for (const g of plan.grantRole) report.stewardIssues.push(`${g.code}: ${nameOf.get(g.userId)} is an admin, given the Steward role in Journey`);
  for (const a of plan.add) report.stewards.push({ code: a.code, steward: nameOf.get(a.userId) ?? a.userId, change: 'added' });
  for (const r of plan.remove) report.stewards.push({ code: r.code, steward: nameOf.get(r.userId) ?? r.userId, change: 'removed' });
  if (dryRun) return;
  const granted = new Set(plan.grantRole.map(g => g.userId));
  const next = new Map(members.map(m => [m.userId, granted.has(m.userId) ? [] : [...m.groupKeys]]));
  for (const a of plan.add) next.get(a.userId)!.push(a.code);
  for (const r of plan.remove) next.set(r.userId, next.get(r.userId)!.filter(k => k !== r.code));
  if (granted.size) {
    const role =
      (await db.accessRole.findFirst({ where: { workTypeId, key: 'coordinator' }, select: { id: true } })) ??
      (await db.accessRole.findFirst({ where: { workTypeId, capAssign: true, canEdit: true }, orderBy: { isSystem: 'desc' }, select: { id: true } }));
    if (!role) {
      report.stewardIssues.push('No Steward role in this work type: admins not made steward');
      for (const id of granted) next.delete(id);
    } else {
      for (const userId of granted) {
        const groupKeys = [...new Set(next.get(userId))].sort();
        if (!isMember.has(userId)) await db.workTypeMember.create({ data: { workTypeId, userId, groupKeys, roles: { create: { roleId: role.id } } } });
        else await db.workTypeMember.update({ where: { workTypeId_userId: { workTypeId, userId } }, data: { groupKeys, roles: { create: { roleId: role.id } } } });
      }
    }
  }
  const changed = new Set([...plan.add, ...plan.remove].map(x => x.userId).filter(id => !granted.has(id)));
  for (const userId of changed) {
    await db.workTypeMember.update({ where: { workTypeId_userId: { workTypeId, userId } }, data: { groupKeys: [...new Set(next.get(userId))].sort() } });
  }
}

/** Teams are defaults: the relay only puts people with no team into the team of their latest relay journey. */
async function syncTeams(workTypeId: string, holders: { userId: string; team: string | null; at: Date | null }[], nameById: Map<string, string>, report: RelayReport, dryRun: boolean) {
  const teams = await db.team.findMany({ where: { workTypeId }, select: { id: true, name: true, coordinatorId: true, coordinator: { select: { name: true } }, members: { select: { userId: true } } } });
  if (!teams.length) return;
  const memberOf = new Map(teams.flatMap(t => t.members.map(m => [m.userId, t.id] as const)));
  const plan = planTeams(holders, teams.map(t => ({ id: t.id, name: t.name, coordinatorId: t.coordinatorId, coordinatorName: t.coordinator.name })), memberOf);
  const teamName = new Map(teams.map(t => [t.id, t.name]));
  for (const t of plan.unknownTeams) report.teamIssues.push(`${t} is on the relay but not in Teams: add it in the Teams tab`);
  for (const j of plan.joins) {
    report.teamChanges.push({ person: nameById.get(j.userId) ?? j.userId, team: teamName.get(j.teamId)!, from: null });
    if (dryRun) continue;
    try {
      await addTeamMember(null, j.teamId, j.userId);
    } catch (e) {
      report.teamIssues.push(`${nameById.get(j.userId)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/**
 * The relay's `journey_state` rows: its name and its standing for each journey. This reads that feed source alone, from where the
 * last run stopped, and keeps the latest of each per journey. A cursor saved before standings were kept reads the rows again from
 * the first, once. Returns what to keep, or null when the relay has no feed.
 */
/** The relay's project plan. A relay without it (older), or a reply that does not add up to its own totals, gives none: nothing is decided from it. */
async function readPlan(client: RelayClient, report: RelayReport): Promise<RelayPlan | null> {
  if (!client.projectSnapshot) return null;
  try {
    const plan = parseProjectSnapshot(await client.projectSnapshot());
    if (!plan) return null;
    if (!planIsWhole(plan)) {
      report.errors.push({ key: 'project numbers', error: `The relay's project numbers do not add up (${plan.journeys.length} journeys listed, ${plan.cut ?? '?'} counted): not used in this run.` });
      return null;
    }
    return plan;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (!toolUnavailable(message)) report.errors.push({ key: 'project numbers', error: message });
    return null;
  }
}

async function readStates(client: RelayClient, report: RelayReport, saved: SyncCursor['names']): Promise<NonNullable<SyncCursor['names']> | null> {
  if (!client.syncFeed) return null;
  try {
    const from = saved?.standing ? (saved.cursor?.[NAME_FEED_SOURCE] ?? 0) : 0;
    let cursor: FeedCursor = { ...Object.fromEntries(['allocations', 'scope_modes', 'steps', 'statuses', 'notes', 'writes'].map(s => [s, Number.MAX_SAFE_INTEGER])), [NAME_FEED_SOURCE]: from };
    let byKey = { ...(saved?.byKey ?? {}) };
    let standing: Record<string, RelayStanding> = { ...(saved?.standing ?? {}) };
    for (let page = 0; page < 50; page++) {
      const got = parseFeed(await client.syncFeed({ after: cursor, limit: FEED_LIMIT }));
      if (!got) return null;
      byKey = relayJourneyNames(got.events, byKey);
      standing = relayStandings(got.events, standing);
      if (Number.isInteger(got.cursor[NAME_FEED_SOURCE])) cursor = { ...cursor, [NAME_FEED_SOURCE]: got.cursor[NAME_FEED_SOURCE] };
      if (!got.more || !got.events.length) break;
    }
    return { cursor: { [NAME_FEED_SOURCE]: cursor[NAME_FEED_SOURCE] }, byKey, standing };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (!toolUnavailable(message)) report.errors.push({ key: 'journey states', error: message });
    return null;
  }
}

/**
 * Journey names from the relay's state rows: a journey with no name here takes the relay's. A journey still carrying the relay's
 * earlier name (`before`) follows a rename; a name given here is never changed.
 */
async function nameJourneys(report: RelayReport, dryRun: boolean, workTypeId: string, byKey: Record<string, string>, before: Record<string, string>) {
  try {
    const items = await db.workItem.findMany({ where: { workTypeId, archivedAt: null, parentId: null }, select: { id: true, externalKey: true, title: true } });
    const updates = journeyNameUpdates(items.map(i => ({ key: i.externalKey, title: i.title })), byKey, before);
    report.journeyNames = updates;
    if (!dryRun) for (const u of updates) await relayRename(ACTOR, items.find(i => i.externalKey === u.key)!.id, u.to);
  } catch (e) {
    report.errors.push({ key: 'journey names', error: e instanceof Error ? e.message : String(e) });
  }
}

/** Every allocation row's key, whatever its level. */
function allocationKeys(reply: unknown): string[] {
  const rows = reply && typeof reply === 'object' ? (reply as { allocations?: unknown }).allocations : reply;
  return Array.isArray(rows) ? rows.map(r => String((r as { key?: unknown } | null)?.key ?? '')) : [];
}
