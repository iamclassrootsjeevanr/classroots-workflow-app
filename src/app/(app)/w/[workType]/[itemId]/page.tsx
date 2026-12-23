import Link from 'next/link';
import { TICKET_FIELD } from '@/lib/feedback';
import { notFound } from 'next/navigation';
import { AssignSelect, CloseVersionButton, CommentForm, DeleteItemButton, FieldSelect, FieldsForm, StatusSelect, type EditableField } from '@/components/controls';
import { StageTimeline } from '@/components/stage-timeline';
import { TimeLog } from '@/components/time-log';
import { buildTimeLog, timeLogTotals } from '@/lib/time-log';
import { ItemsTable } from '@/components/items-table';
import { AddTestCaseButton } from '@/components/new-apk-version';
import { Card, Delay, StatusBadge } from '@/components/ui';
import { delayDays } from '@/lib/analytics-core';
import { businessMinutesBetween, formatDate, formatDateTime, formatDuration, instantToDateKey, withWorkDays } from '@/lib/time';
import { canSeeItem } from '@/lib/access-core';
import { eventWho, lowerLabel } from '@/lib/text';
import { canDeleteItem, canEditField, hasCap } from '@/lib/workflow';
import { versionCloseBlocker } from '@/lib/apk-rollup';
import { hydrateApkData, hydrateVersion } from '@/lib/apk-data';
import { loadVersionOptions } from '@/server/apk/queries';
import { APK_INCLUDE } from '@/server/apk/store';
import { getModule, statusDef } from '@/modules/registry';
import { db } from '@/server/db';
import { actorContextFor, requireAccess, requireWorkTypePage } from '@/server/access';
import { appTz, workCalendar } from '@/server/settings';
import { loadItems } from '@/server/services/analytics';
import { assignableItemsFor, assignablePeople, deletableItemsFor, developerPeople, editableItemsFor, fieldsOf, isApkVersion, reviewPeople, statusOptions, statusOptionsFor } from '@/server/view';
import { reviewDefaults } from '@/lib/teams';
import { developerStage, nextActiveAfter } from '@/lib/stages';
import { loadStewards, loadTeams } from '@/server/teams';
import { approvalLabel } from '@/lib/relay-map';
import { PUBLISH_LABEL, relayMismatch, reopenLine, reopenStanding, developerCorrects } from '@/lib/relay-review';
import { relayHolderNote } from '@/lib/relay-holder';
import { shortKey } from '@/lib/notifications-core';
import { relayHolders } from '@/server/relay-holder';
import { relayCutOf, relayStandingMap } from '@/server/relay-standing';
import { RELAY_CUT_LABEL, relayCutLine } from '@/lib/relay-standing';
import { relaySettled } from '@/server/services/relay-push';
import { journeyPart } from '@/modules/journey-applet/definition';

const EVENT_TEXT: Record<string, string> = {
  CREATED: 'created',
  IMPORTED: 'imported',
  STATUS_CHANGED: 'changed status',
  ASSIGNED: 'assigned',
  UNASSIGNED: 'unassigned',
  FIELD_CHANGED: 'updated',
  FEEDBACK: 'gave feedback',
  COMMENTED: 'commented',
  SYNC_CONFLICT: 'sync conflict',
};

export async function generateMetadata({ params }: { params: Promise<{ workType: string; itemId: string }> }) {
  const { workType, itemId } = await params;
  const { access } = await requireAccess();
  const item = await db.workItem.findUnique({ where: { id: itemId }, select: { externalKey: true, title: true, assigneeId: true, ownerId: true, createdById: true } });
  // Never reveal a title the person isn't allowed to see.
  return { title: item && canSeeItem(access, workType, item) ? `${item.externalKey} ${item.title}` : 'Not found' };
}

/** The item id for a link: the id itself, else the item of this work type whose key is the link's last part. */
async function resolveItemId(workTypeKey: string, idOrKey: string) {
  if (await db.workItem.findUnique({ where: { id: idOrKey }, select: { id: true } })) return idOrKey;
  const byKey = await db.workItem.findFirst({ where: { workType: { key: workTypeKey }, externalKey: decodeURIComponent(idOrKey).toUpperCase(), archivedAt: null }, select: { id: true } });
  return byKey?.id ?? idOrKey;
}

export default async function ItemPage({ params }: { params: Promise<{ workType: string; itemId: string }> }) {
  const { workType: key, itemId } = await params;
  const { user, access } = await requireWorkTypePage(key, 'items');
  const mod = getModule(key);
  // A link from an old notification may carry a journey's key, or an id from before a re-import: fall back to the key.
  const wanted = await resolveItemId(key, itemId);
  const item = await db.workItem.findUnique({
    where: { id: wanted },
    include: {
      workType: true,
      ...APK_INCLUDE,
      assignee: { select: { id: true, name: true, email: true } },
      owner: { select: { name: true } },
      developer: { select: { name: true } },
      chapter: true,
      parent: { select: { id: true, externalKey: true } },
      intervals: { orderBy: { enteredAt: 'asc' }, include: { assignee: { select: { name: true } } } },
      events: { orderBy: { at: 'desc' }, take: 200, include: { actor: { select: { name: true, email: true } } } },
      feedback: { orderBy: { createdAt: 'desc' }, select: { id: true, title: true, body: true, resolvedAt: true } },
    },
  });
  if (!mod || !item || item.archivedAt || item.workType.key !== key) notFound();
  if (!canSeeItem(access, key, item)) notFound();

  const tz = appTz();
  const cal = withWorkDays(await workCalendar(), mod.workDays);
  const now = new Date();
  const ctx = actorContextFor(access, key, item);
  const editable = item.workType.state === 'ACTIVE';
  const def = statusDef(mod, item.status);
  const isVersion = isApkVersion(mod, item);
  const transitions = editable && !isVersion ? statusOptions(mod, item.status, ctx) : [];
  const canAssign = hasCap(ctx, 'assign') && editable;
  const showOwner = !mod.table?.hide?.includes('owner');
  const hand = mod.developerHandoff;
  // The coordinator and the journey's own SME creator can change the developer.
  const devStage = developerStage(mod.statuses, hand, item.status);
  const canPickDeveloper = Boolean(hand) && editable && devStage.open && (hasCap(ctx, 'assign') || (ctx.isAssignee && hasCap(ctx, 'work')));
  const developers = hand && canPickDeveloper ? await developerPeople(key, hand.role, nextActiveAfter(mod.statuses, hand.after), item.developerId) : null;
  const [people, owners] = await Promise.all([
    canAssign ? assignablePeople(await loadItems({ workTypeKeys: [key] }), [key]) : null,
    canAssign && showOwner ? reviewPeople(key) : null,
  ]);
  // Teams: the coordinator of the creator's team owns the item (else the chapter's steward).
  const [teams, stewards] = mod.teams ? await Promise.all([loadTeams(db, [item.workTypeId]), loadStewards(db, [item.workTypeId])]) : [[], new Map<string, { userId: string; name: string }[]>()];
  const team = reviewDefaults(teams, item.assigneeId).team;
  const teamRow = team && teams.find(t => t.id === team.id);
  const accountable = teamRow ? `${teamRow.coordinatorName} (${teamRow.name})` : stewards.get(`${item.workTypeId}:${item.groupKey}`)?.map(s => `${s.name} (steward)`).join(', ');
  const data = hydrateApkData((item.data ?? {}) as Record<string, unknown>, item.apkTest);
  // APK Testing: a version is the work. Its facts and its test results (listed below) come with it.
  if (isVersion) {
    const facts = await db.apkVersion.findUnique({ where: { workTypeId_key: { workTypeId: item.workTypeId, key: item.externalKey } } });
    if (facts) Object.assign(data, hydrateVersion(facts));
  }
  const runs = isVersion ? await loadItems({ workTypeKeys: [key], level: 'runs', where: { parentId: item.id } }) : [];
  const [runOptions, runEdits, runDeletable, runAssignable, versionOptions] = isVersion
    ? await Promise.all([
        editable ? statusOptionsFor(user, runs) : undefined,
        editable ? editableItemsFor(user, runs) : undefined,
        editable ? deletableItemsFor(user, runs) : undefined,
        editable ? assignableItemsFor(user, runs) : undefined,
        loadVersionOptions(item.workTypeId),
      ])
    : [undefined, undefined, undefined, undefined, []];
  const fields: EditableField[] = fieldsOf(mod, item).map(f => ({
    key: f.key,
    label: f.label,
    type: f.type,
    linkLabel: f.linkLabel,
    options: f.options,
    value: f.key === 'dueAt' ? instantToDateKey(item.dueAt, tz) : data[f.key] == null ? '' : String(data[f.key]),
    editable: editable && !f.computed && canEditField(f, ctx),
  }));
  // Journey: what the live relay recorded for it (approvals and steps), when any have been synced.
  const relayEvents = mod.teams ? await db.relayEvent.findMany({ where: { itemId: item.id }, orderBy: { at: 'asc' } }) : [];
  const relayPublishEvent = [...relayEvents].reverse().find(e => e.kind === 'publish' && !e.withdrawn) ?? null;
  const relayPublish = relayPublishEvent?.what ?? null;
  const relayDiffers = mod.relayBoard && !item.archivedAt ? relayMismatch(item.status, journeyPart(mod, item.status), relayPublish, null, developerCorrects(item.status, relayPublishEvent ? { status: relayPublish ?? '', at: relayPublishEvent.at } : null, item.approvedAt)) : null;
  // Not a note when the stage here changed after the relay's status and the relay has been told.
  const relayPublishNote = relayDiffers && !(await relaySettled(item.id, relayPublishEvent?.at ?? null)) ? relayDiffers : null;
  // Reopened on the relay while in review or later here: the stage here is not moved back, so the journey says so until it is shipped again.
  const relayReopened = mod.relayBoard && !item.archivedAt ? reopenLine(journeyPart(mod, item.status), reopenStanding(relayEvents, typeof data.creationStage === 'string' ? data.creationStage : null)) : null;
  const relayNote = [relayReopened, relayPublishNote].filter(Boolean).join(' ') || null;
  // Cut on the relay (its subtopic was scoped again without it) and kept here: the page says so.
  const relayCut = mod.relayBoard && !item.archivedAt ? (relayCutOf([item], await relayStandingMap(item.workTypeId)).get(item.id) ?? null) : null;
  // Allocations belong to the relay: when the creator here is not its holder, say who to ask.
  const relayHolder = mod.relayBoard && !item.archivedAt ? ((await relayHolders([item.id])).get(item.id) ?? null) : null;
  const holderNote = relayHolderNote(shortKey(item.externalKey), relayHolder, item.assignee);
  const relayProp = relayHolder ? { key: shortKey(item.externalKey), holderId: relayHolder.userId, holderName: relayHolder.name } : undefined;
  const delay = delayDays({ dueAt: item.dueAt, completedAt: item.completedAt, approvedAt: item.approvedAt, category: def.category, handedOff: mod.dueEndsAt === 'approved' && Boolean(item.approvedAt) }, now);
  const dueLabel = mod.labels?.due ?? 'Expected';

  const intervals = item.intervals.map(iv => {
    const d = statusDef(mod, iv.status);
    return {
      status: iv.status,
      label: d.label,
      color: d.color,
      enteredAt: iv.enteredAt,
      exitedAt: iv.exitedAt,
      round: iv.round,
      assigneeName: iv.assignee?.name ?? null,
      businessMinutes: iv.businessMinutes ?? businessMinutesBetween(iv.enteredAt, iv.exitedAt ?? now, cal),
    };
  });

  // Bug and remarks get their own card (and the time log) for work types that track them.
  const NOTE_KEYS = ['bug', 'comments', 'developerRemarks'];
  const noteFields = mod.timeLog ? fields.filter(f => NOTE_KEYS.includes(f.key)) : [];
  const headerFields = fields.filter(f => mod.headerFields?.includes(f.key));
  const detailFields = fields.filter(f => !(mod.timeLog && NOTE_KEYS.includes(f.key)) && !headerFields.includes(f));
  const lastEdit = (key: string) => {
    const e = item.events.find(ev => ev.type === 'FIELD_CHANGED' && ev.field === key);
    return e ? `${eventWho(e)} · ${formatDateTime(e.at, tz)}` : null;
  };
  const logIntervals = intervals.map(iv => ({ status: iv.status, enteredAt: iv.enteredAt, exitedAt: iv.exitedAt, businessMinutes: iv.businessMinutes }));
  const lookup = { label: (s: string) => statusDef(mod, s).label, category: (s: string) => statusDef(mod, s).category, fieldLabel: (f: string) => mod.fields.find(x => x.key === f)?.label ?? f };
  const logEntries = mod.timeLog
    ? buildTimeLog(
        item.events.map(e => ({ id: e.id, at: e.at, type: e.type, field: e.field, fromValue: e.fromValue, toValue: e.toValue, note: e.note, who: eventWho(e) })),
        logIntervals,
        lookup,
      )
    : [];

  const milestones: [string, Date | null][] = [
    ['Received', item.receivedAt],
    ['Assigned', item.assignedAt],
    ['Started', item.firstStartedAt],
    ['Last submitted', item.lastSubmittedAt],
    ['First review', item.firstReviewAt],
    ['Last feedback', item.lastFeedbackAt],
    ['Approved', item.approvedAt],
    ['Completed', item.completedAt],
  ];
  const label = (s: string | null) => (s ? statusDef(mod, s).label : '—');

  return (
    <>
      <nav className="mb-2 text-sm text-muted">
        <Link href={`/w/${key}`} className="link">
          {mod.name}
        </Link>{' '}
        /{' '}
        <Link href={`/w/${key}/items`} className="link">
          {mod.pages?.items ?? 'Items'}
        </Link>{' '}
        /{' '}
        {item.parent && (
          <>
            <Link href={`/w/${key}/${item.parent.id}`} className="link font-mono">
              {item.parent.externalKey}
            </Link>{' '}
            /{' '}
          </>
        )}
        <span className="font-mono">{item.parent ? item.externalKey.slice(item.parent.externalKey.length + 3) || item.externalKey : item.externalKey}</span>
      </nav>
      <div className="mb-5 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">{item.title}</h1>
          <p className="mt-1 text-sm text-muted">
            {[item.groupKey, item.chapter?.title ?? (data.chapterTitle as string | undefined), item.chapter?.grade ? `Grade ${item.chapter.grade}` : null].filter(Boolean).join(' · ')}
            {item.owner?.name && showOwner && !owners && (
              <>
                {' '}· {mod.labels?.owner ?? 'SME'} {item.owner.name}
              </>
            )}
          </p>
          {item.sheetMissing && <p className="mt-1 text-xs text-warn">Not found in the Google Sheet on the last sync.</p>}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <span className="label">Status</span>
            <StatusSelect itemId={item.id} version={item.version} current={{ key: item.status, label: def.label, color: def.color }} options={transitions} />
          </div>
          {isVersion && editable && (ctx.isAdmin || hasCap(ctx, 'work') || hasCap(ctx, 'assign') || hasCap(ctx, 'manageFields')) && (
            <CloseVersionButton itemId={item.id} closed={item.status === 'closed'} note={versionCloseBlocker(runs.map(r => r.status))} />
          )}
          {headerFields.map(f => (
            <div key={f.key} className="min-w-40">
              <span className="label">{f.label}</span>
              <FieldSelect itemId={item.id} field={f} />
            </div>
          ))}
          <div className="min-w-52">
            <span className="label">{mod.labels?.assignee ?? 'Developer'}</span>
            {people ? <AssignSelect itemId={item.id} assigneeId={item.assigneeId} people={people} relay={relayProp} label={`Choose ${lowerLabel(mod.labels?.assignee ?? 'developer')}`} /> : <div className="py-1.5 text-sm">{item.assignee?.name ?? 'Unassigned'}</div>}
            {holderNote && <p className="note-warn mt-1.5 max-w-80 text-xs">{holderNote}</p>}
          </div>
          {owners && (
            <div className="min-w-52">
              <span className="label">{mod.labels?.owner ?? 'Owner'}</span>
              <AssignSelect owner itemId={item.id} assigneeId={item.ownerId} people={owners} label={`Choose ${lowerLabel(mod.labels?.owner ?? 'owner')}`} />
            </div>
          )}
          {hand && (
            <div className="min-w-52">
              <span className="label">{hand.label}</span>
              {developers ? <AssignSelect developer color={devStage.color} none="Nobody yet" itemId={item.id} assigneeId={item.developerId} people={developers} label={`Choose ${hand.label.toLowerCase()}`} /> : <div className="py-1.5 text-sm">{item.developer?.name ?? '—'}</div>}
              {developers && <p className="mt-1 text-2xs text-muted">Assigned automatically (fewest waiting). Change it if needed.</p>}
              {!developers && !devStage.open && !item.developer && <p className="mt-1 text-2xs text-muted">{devStage.paused ? 'Design standardization is paused: no developer for now.' : 'Assigned when the review closes.'}</p>}
            </div>
          )}
          {mod.teams && (
            <div>
              <span className="label">{mod.labels?.accountable ?? 'Owner'}</span>
              <div className="py-1.5 text-sm">{accountable || '—'}</div>
            </div>
          )}
          {editable && canDeleteItem(ctx) && (
            <div className="sm:ml-3 sm:border-l sm:border-line sm:pl-4">
              <DeleteItemButton itemId={item.id} itemKey={item.externalKey} redirectTo={`/w/${key}/items`} />
            </div>
          )}
        </div>
      </div>

      <div className="mb-5 grid grid-cols-2 gap-2 sm:grid-cols-4 sm:gap-3 lg:grid-cols-8">
        {milestones.map(([name, at]) => (
          <div key={name} className="card px-3 py-2.5">
            <div className="text-2xs font-medium text-muted">{name}</div>
            <div className={`mt-0.5 text-xs tabular-nums ${at ? 'text-ink' : 'text-muted'}`}>{at ? formatDateTime(at, tz) : '—'}</div>
          </div>
        ))}
      </div>

      <div className="grid gap-5 xl:grid-cols-3">
        <div className="min-w-0 space-y-5 xl:col-span-2">
          {isVersion && (
            <Card
              title={`Test results (${runs.length})`}
              description="One row per test case run on this build. The version's status follows these results."
              actions={editable && hasCap(ctx, 'create') ? <AddTestCaseButton workTypeId={item.workTypeId} versions={versionOptions.filter(v => v.name === item.externalKey)} assigneeId={item.assigneeId ?? undefined} /> : undefined}
            >
              <ItemsTable items={runs} statusOptions={runOptions} fieldEdits={runEdits} deletable={runDeletable} people={people ?? undefined} assignable={runAssignable} tz={tz} labels={mod.labels} table={mod.runTable} groupByChapter={false} empty="No test cases in this version yet." />
            </Card>
          )}

          {relayEvents.length > 0 && (
            <Card title="RELAY" description="Creation progress recorded on the relay. Review stays here.">
              {relayPublish && <p className="mb-3 text-sm text-muted">Relay status: <span className="font-medium text-ink">{PUBLISH_LABEL[relayPublish] ?? relayPublish.replace(/_/g, ' ')}</span></p>}
              {relayCut && (
                <p className="note-warn mb-3">
                  <b>{RELAY_CUT_LABEL}</b>
                  {relayCut.cutAt ? ` on ${formatDate(relayCut.cutAt, tz)}` : ''}. {relayCutLine(mod.itemNoun)}
                </p>
              )}
              {relayNote && <p className="note-warn mb-3">{relayNote}</p>}
              <ol className="space-y-2 text-sm">
                {relayEvents.map(e => (
                  <li key={e.id} className={e.withdrawn ? 'text-muted line-through' : ''}>
                    <span className="font-medium text-ink">{e.kind === 'approval' ? `Approved: ${approvalLabel(e.approval) || e.what}` : e.kind === 'reopen' ? 'Reopened' : e.kind === 'publish' ? `Relay status: ${(e.what ?? '').replace(/_/g, ' ')}` : e.kind === 'allocation' ? (e.approver ? 'Allocated on the relay' : 'Released on the relay') : e.what || e.kind}</span>
                    <span className="text-muted">
                      {' '}
                      {e.kind === 'allocation' ? '' : `· ${e.stage && e.stage !== '0' ? `stage ${e.stage}` : 'start'}`}
                      {e.version ? ` · v${e.version}` : ''}
                      {e.approver ? ` · ${e.approver}` : ''} · {formatDateTime(e.at, tz)}
                    </span>
                  </li>
                ))}
              </ol>
            </Card>
          )}

          <Card title="Stage timeline" actions={<span className="text-xs text-muted">business hours: {cal.startHour}:00–{cal.endHour}:00</span>}>
            <StageTimeline intervals={intervals} now={now} tz={tz} assigneeLabel={mod.labels?.assignee} />
          </Card>

          {noteFields.length > 0 && (
            <div className="space-y-5">
              <Card title="Tester: bug / issue" description={lastEdit('bug') ? `Last edit ${lastEdit('bug')}` : 'Describe what went wrong. Saved with your name and time.'}>
                <FieldsForm itemId={item.id} fields={noteFields.filter(f => f.key !== 'developerRemarks')} />
              </Card>
              <Card title="Developer remarks" description={lastEdit('developerRemarks') ? `Last edit ${lastEdit('developerRemarks')}` : 'Reply to the bug: cause, fix, build.'}>
                <FieldsForm itemId={item.id} fields={noteFields.filter(f => f.key === 'developerRemarks')} />
              </Card>
            </div>
          )}

          {mod.timeLog && (
            <Card title="Time log" description="Every status change and edit, with who did it and how long the test sat in the previous status.">
              <TimeLog entries={logEntries} totals={timeLogTotals(logIntervals, lookup.category)} tz={tz} />
            </Card>
          )}

          <Card title="Details & links">
            <FieldsForm itemId={item.id} fields={detailFields} />
          </Card>

          <Card title="Feedback" actions={<Link href={`/w/${key}/${item.id}/feedback`} className="btn-ghost">Open feedback</Link>}>
            {item.feedback.length ? (
              <p className="text-sm text-muted">
                <b className="text-ink">{item.feedback.filter(f => !f.resolvedAt).length} open</b> of {item.feedback.length} ticket{item.feedback.length === 1 ? '' : 's'}.
                {item.feedback.some(f => !f.resolvedAt) && <> Latest: {item.feedback.find(f => !f.resolvedAt)?.title || item.feedback.find(f => !f.resolvedAt)?.body.split('\n')[0]}</>}
              </p>
            ) : (
              <p className="text-sm text-muted">No tickets yet. Raise one from the feedback page.</p>
            )}
          </Card>
        </div>

        <div className="min-w-0 space-y-5">
          <Card title="Summary">
            <dl className="grid grid-cols-2 gap-y-2 text-sm">
              <dt className="text-muted">Status</dt>
              <dd>
                <StatusBadge label={def.label} color={def.color} />
              </dd>
              <dt className="text-muted">{dueLabel}</dt>
              <dd>{formatDate(item.dueAt, tz) || '—'}</dd>
              <dt className="text-muted">{mod.labels?.delay ?? 'Delay'}</dt>
              <dd>
                <Delay days={delay} finished={Boolean(item.completedAt) || (mod.dueEndsAt === 'approved' && Boolean(item.approvedAt))} />
              </dd>
              <dt className="text-muted">Review rounds</dt>
              <dd>{item.reviewRounds}</dd>
              <dt className="text-muted">Feedback items</dt>
              <dd>{item.feedbackCount}</dd>
              <dt className="text-muted">Reopened</dt>
              <dd>{item.reopenCount}</dd>
              <dt className="text-muted">Wait before start</dt>
              <dd>{item.assignedAt && item.firstStartedAt ? formatDuration(businessMinutesBetween(item.assignedAt, item.firstStartedAt, cal)) : '—'}</dd>
              <dt className="text-muted">Cycle time</dt>
              <dd>{item.firstStartedAt ? formatDuration(businessMinutesBetween(item.firstStartedAt, item.completedAt ?? now, cal)) + (item.completedAt ? '' : ' so far') : '—'}</dd>
            </dl>
          </Card>

          <Card title="Activity">
            <div className="mb-3">
              {(ctx.isAdmin || ctx.canEdit) && editable ? <CommentForm itemId={item.id} /> : <p className="text-xs text-muted">View only.</p>}
            </div>
            <ol className="space-y-2.5 text-sm">
              {item.events.map(e => (
                <li key={e.id} className="border-l-2 border-line pl-3">
                  <div className="text-xs text-muted tabular-nums">{formatDateTime(e.at, tz)}</div>
                  <div>
                    <b>{eventWho(e)}</b>{' '}
                    <span className="text-muted">{e.type === 'FEEDBACK' && e.field === TICKET_FIELD ? (e.toValue === 'closed' ? 'closed ticket' : 'reopened ticket') : (EVENT_TEXT[e.type] ?? e.type.toLowerCase())}</span>{' '}
                    {e.type === 'STATUS_CHANGED' && (
                      <>
                        {label(e.fromValue)} → <b>{label(e.toValue)}</b>
                      </>
                    )}
                    {(e.type === 'CREATED' || e.type === 'IMPORTED') && <>as {label(e.toValue)}</>}
                    {(e.type === 'ASSIGNED' || e.type === 'UNASSIGNED') && <>{e.fromValue ? `${e.fromValue} → ` : ''}<b>{e.toValue ?? 'nobody'}</b></>}
                    {(e.type === 'FIELD_CHANGED' || e.type === 'SYNC_CONFLICT') && (
                      <>
                        <span className="font-medium">{mod.fields.find(f => f.key === e.field)?.label ?? e.field}</span>
                        <span className="block truncate text-xs text-muted" title={`${e.fromValue ?? '—'} → ${e.toValue ?? '—'}`}>
                          {e.fromValue ?? '—'} → {e.toValue ?? '—'}
                        </span>
                      </>
                    )}
                    {e.note && <p className="mt-0.5 text-sm whitespace-pre-wrap text-ink/90">{e.note}</p>}
                    {e.source === 'SHEET' && e.type !== 'IMPORTED' && <span className="ml-1 rounded-md bg-ok-soft px-1 text-[0.625rem] text-ok">from sheet</span>}
                  </div>
                </li>
              ))}
            </ol>
          </Card>
        </div>
      </div>
    </>
  );
}
