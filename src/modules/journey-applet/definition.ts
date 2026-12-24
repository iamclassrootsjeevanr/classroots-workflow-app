import { z } from 'zod';
import { addWorkingDays, CREATION_STAGES, daysTaken, parseJourneyKey } from '@/lib/journey';
import { HALF_DAYS } from '@/lib/time';
import type { FlowDef, GroupSummary, StatusDef, WorkTypeDefinition } from '../types';

/**
 * Journey – one row per journey (GxxCxxSTnJn). The SME creator builds it with Claude (Creation stage: Spine → Script → Build →
 * Ship → Published), the journey's SME reviewer reviews it (with a correction loop) and closes the review, then the after-steps
 * take it to prod. Creation stage is its own field, not a stage of the line: a journey can be submitted for review before it
 * reaches 5 · Ship and keeps being built during review (SME, 5 Nov 2026).
 * From the SME / coordinator's answers (docs/JOURNEY-BRIEF.md, docs/JOURNEY-FOLLOW-UP.md); mirrors the Slack "Journey tracker".
 * Stages can be renamed, paused, skipped and added in Admin → Work types → Stages (src/lib/stages.ts).
 */

const CREATOR = ['ASSIGNEE'] as const;
const REVIEWER = ['OWNER'] as const;
const COORDINATOR = ['assign'] as const;
const DEVELOPER = ['DEVELOPER', 'assign'] as const;
const CHECKER = ['OWNER', 'assign'] as const; // the SME reviewer or the steward
/** A creator's fix after a QA send-back goes to prod again: the review handoff and the design steps are not repeated. */
const QA_FIX = { field: 'qaFix', equals: 'Yes' } as const;
const QA = ['qa', 'assign'] as const; // user testing and QA: a person with the QA role, or the steward
const LOOKER = ['ASSIGNEE', 'OWNER', 'assign'] as const; // the last look: the SME creator, the SME reviewer or the steward (24 Nov 2026)

const statuses: StatusDef[] = [
  // Creation (the SME creator, with Claude). Two working days from picked up to submitted.
  { key: 'allocated', label: 'Allocated', color: '#90a4ae', category: 'queue', marks: ['assigned'], phase: 'creation', next: { label: 'Start', by: [...CREATOR], stamp: ['pickedUpAt'], set: { creationStage: CREATION_STAGES[0] } } },
  { key: 'creating', label: 'In creation', color: '#fb8c00', category: 'active', marks: ['started'], phase: 'creation', next: { label: 'Submit for review', by: [...CREATOR], stamp: ['submittedAt'] } },
  // Review (the journey's SME reviewer). Review date = the day the review is done (feedback sent or review closed).
  { key: 'ready_for_review', label: 'Ready for review', color: '#7e57c2', category: 'review', marks: ['submitted'], stuckHours: 4.5, next: { label: 'Start review', by: [...REVIEWER] } },
  { key: 'review_in_progress', label: 'In progress', color: '#5c6bc0', category: 'review', marks: ['review'], stuckHours: 4.5, locked: true, next: { label: 'Close review', by: [...REVIEWER], stamp: ['reviewDate'], settles: true } },
  { key: 'changes_asked', label: 'Changes asked', color: '#e53935', category: 'feedback', marks: ['feedback'], stuckHours: 4.5, line: 'side' },
  { key: 'correction_verification', label: 'Correction verification', color: '#8e24aa', category: 'review', marks: ['submitted', 'review'], stuckHours: 2.25, line: 'side' },
  { key: 'closed', label: 'Closed', color: '#43a047', category: 'approved', marks: ['approved'], locked: true, skipWhen: QA_FIX, next: { label: 'Send to design standardization', by: [...COORDINATOR] } },
  // After-steps (SME's first version, 5 Nov 2026; may change once they begin).
  // A developer is assigned when the review closes and checks the design standardization (developerHandoff).
  { key: 'design_standardization', label: 'Design standardization', color: '#26a69a', category: 'active', marks: ['started'], skipWhen: QA_FIX, next: { label: 'Design done', by: [...DEVELOPER] } },
  { key: 'last_look', label: 'Last look after design', color: '#00897b', category: 'review', stuckHours: 4.5, skipWhen: QA_FIX, next: { label: 'Last look done', by: [...LOOKER], settles: true } },
  // The second loop: the developer's fix gets a last look (the creator, the SME reviewer or the steward), then the SME reviewer or steward
  // checks the design; each can send it back to the developer. A last look by the SME reviewer or a steward is the design check too.
  { key: 'design_check', label: 'Design check', color: '#009688', category: 'review', stuckHours: 4.5, passedByMover: true, skipWhen: QA_FIX, next: { label: 'Design approved', by: [...CHECKER], settles: true } },
  // The developer's correction loop (24 Dec 2026): a send-back after the design (the last look, the design check, QA, or
  // corrections set on the relay) is Design changes asked. The developer corrects it and presses Corrections done; it then gets
  // its last look and design check again. It is after ready from content: the relay knows it as Design standardization.
  { key: 'design_changes_asked', label: 'Design changes asked', color: '#d84315', category: 'active', stuckHours: 4.5, line: 'side', sideOf: 'design_standardization' },
  { key: 'video_replacement', label: 'Video replacement', color: '#00796b', category: 'active', skipWhen: [{ field: 'needsVideoReplacement', equals: 'No' }, QA_FIX], next: { label: 'Videos replaced', by: [...COORDINATOR] } },
  // Engineering migrates; the coordinator moves it on.
  { key: 'uat_to_prod', label: 'UAT → prod migration', color: '#0288d1', category: 'active', clears: ['qaFix'], next: { label: 'Migrated to prod', by: [...COORDINATOR] } },
  { key: 'published_prod', label: 'Published on prod', color: '#1976d2', category: 'approved', next: { label: 'Start user testing', by: [...COORDINATOR] } },
  { key: 'user_testing_qa', label: 'User testing and QA', color: '#3949ab', category: 'review', next: { label: 'Mark done', by: [...QA], settles: true } },
  { key: 'done', label: 'Done', color: '#1e88e5', category: 'done', marks: ['completed'] },
];

/** Where a stage sits in the journey's life, from the effective stage order (so added or skipped stages fall in place). */
export type JourneyPart = 'not_started' | 'creating' | 'review' | 'changes' | 'closed' | 'after' | 'done';

export function journeyPart(mod: Pick<WorkTypeDefinition, 'statuses'>, status: string): JourneyPart {
  if (status === 'changes_asked') return 'changes';
  if (status === 'correction_verification') return 'review';
  const main = mod.statuses.filter(s => (s.line ?? 'main') === 'main').map(s => s.key);
  // A side stage that belongs with a main stage (Design changes asked) is where that stage is.
  const i = main.indexOf(mod.statuses.find(s => s.key === status)?.sideOf ?? status);
  const at = (k: string) => main.indexOf(k);
  if (i <= 0) return 'not_started';
  if (i < at('ready_for_review')) return 'creating';
  if (i < at('closed')) return 'review';
  if (i === at('closed')) return 'closed';
  if (i < at('done')) return 'after';
  return 'done';
}

const SERIES: { part: JourneyPart; label: string; color: string }[] = [
  { part: 'not_started', label: 'Not started', color: '#90a4ae' },
  { part: 'creating', label: 'Creating', color: '#fb8c00' },
  { part: 'review', label: 'In review', color: '#7e57c2' },
  { part: 'changes', label: 'Changes asked', color: '#e53935' },
  { part: 'closed', label: 'Ready from content', color: '#43a047' },
  { part: 'after', label: 'Dashboard steps', color: '#00897b' },
  { part: 'done', label: 'Done', color: '#1e88e5' },
];

/**
 * The two flows of a journey (Jeevan, 10 Dec 2026). The relay's: creation and review, from not started to ready from content;
 * its steps are the relay's own states (todo, write, build, shipped, review, fix, done), so a count here and on the relay's
 * project page mean the same. The dashboard's: every stage after the review is closed, design standardization to done.
 * Both come from the effective stage order, so a stage an admin adds falls in the flow it sits in.
 */
function journeyFlows(mod: WorkTypeDefinition): FlowDef[] {
  const keys = (...parts: JourneyPart[]) => mod.statuses.filter(s => parts.includes(journeyPart(mod, s.key))).map(s => s.key);
  const [spine, script, build, ship, published] = CREATION_STAGES;
  const making = keys('creating');
  const stage = (values: string[], orNotSet = false) => ({ field: 'creationStage', in: values, ...(orNotSet ? { orNotSet } : {}) });
  const relay: FlowDef = {
    key: 'relay',
    label: 'Relay',
    hint: 'Creation and review: not started to ready from content',
    countLabel: 'on the relay',
    steps: [
      { key: 'todo', label: 'Not started', color: '#90a4ae', kind: 'queue', statuses: keys('not_started') },
      { key: 'write', label: 'Spine and script', hint: 'stage 3a or 3b', color: '#ffa726', kind: 'active', statuses: making, where: stage([spine, script], true) },
      { key: 'build', label: 'Build', hint: 'stage 4', color: '#fb8c00', kind: 'active', statuses: making, where: stage([build]) },
      { key: 'shipped', label: 'Shipped', hint: 'stage 5, not up for review', color: '#ef6c00', kind: 'active', statuses: making, where: stage([ship, published]) },
      { key: 'review', label: 'Up for review', color: '#7e57c2', kind: 'review', statuses: keys('review') },
      { key: 'fix', label: 'In corrections', color: '#e53935', kind: 'feedback', statuses: keys('changes') },
      { key: 'ready', label: 'Ready from content', hint: 'review closed', color: '#43a047', kind: 'approved', statuses: keys('closed'), passing: true },
    ],
  };
  const taken = new Set(relay.steps.map(s => s.key));
  const dashboard: FlowDef = {
    key: 'dashboard',
    label: 'Dashboard',
    hint: 'After the review: design standardization to done',
    countLabel: 'on the dashboard',
    steps: mod.statuses
      .filter(s => s.state !== 'skipped' && ['after', 'done'].includes(journeyPart(mod, s.key)))
      .map(s => ({ key: taken.has(s.key) ? `${s.key}-stage` : s.key, label: s.label, color: s.color, kind: s.baseCategory ?? s.category, statuses: [s.key] })),
  };
  return [relay, dashboard];
}

function chapterSummary(mod: WorkTypeDefinition): GroupSummary {
  const partOf = (status: string) => journeyPart(mod, status);
  return {
    label: 'Chapter',
    columns: [
      { key: 'total', label: 'Journeys' },
      ...SERIES.map(s => ({ key: s.part, label: s.label })),
      { key: 'closedPct', label: 'Review closed %' },
    ],
    compute: items => {
      const counts = Object.fromEntries(SERIES.map(s => [s.part, 0])) as Record<JourneyPart, number>;
      for (const i of items) counts[partOf(i.status)]++;
      const total = items.length;
      const closed = counts.closed + counts.after + counts.done;
      const pct = total ? Math.round((closed / total) * 1000) / 10 : 0;
      return {
        cells: { total, ...counts, closedPct: total ? `${pct}%` : '—' },
        result: !total ? { label: 'No journeys', tone: 'muted' } : closed === total ? { label: 'All reviewed', tone: 'ok' } : counts.changes ? { label: 'Changes asked', tone: 'bad' } : { label: 'In progress', tone: 'warn' },
        series: Object.fromEntries(SERIES.map(s => [s.label, counts[s.part]])),
      };
    },
    seriesColors: Object.fromEntries(SERIES.map(s => [s.label, s.color])),
    seriesStatuses: Object.fromEntries(SERIES.map(s => [s.label, mod.statuses.filter(st => partOf(st.key) === s.part).map(st => st.key)])),
    successSeries: ['Ready from content', 'Dashboard steps', 'Done'],
    successLabel: 'Review closed',
    headline: 'closedPct',
  };
}

export const journeyApplet: WorkTypeDefinition = {
  key: 'journey-applet',
  name: 'Journey',
  description: 'Journeys built by SME creators with Claude, reviewed by an SME reviewer, then standardised and taken to prod.',
  icon: 'route',
  pages: { groups: 'Chapters', items: 'Journeys', teams: 'Teams', board: 'Relay board', feedback: 'Feedback' },
  relayBoard: true,
  teams: true,
  itemNoun: 'journey',
  labels: { assignee: 'SME creator', owner: 'SME reviewer', group: 'Chapter', due: 'Review closure due', delay: 'Review delay', accountable: 'Steward' },
  categoryLabels: { queue: 'Not started', active: 'Being worked', review: 'In review', feedback: 'Changes asked', approved: 'Review closed', done: 'Done', hold: 'Paused' },
  importRoles: { assignee: 'sme-creator', owner: 'sme-reviewer' },
  developerHandoff: { after: 'closed', role: 'developer', label: 'Developer' },

  roles: [
    { key: 'sme-creator', name: 'SME creator', description: 'Builds journeys with Claude: sets the Creation stage (Spine, Script, Build, Ship, Published), submits them (the submitted date is stamped), makes the corrections, does the last look after design (and sends it back to the developer with feedback until it is right; the SME reviewer or the steward can do the last look too). Pick-up dates are set by the coordinator.', color: '#ef6c00', capabilities: ['work'], dataScope: 'ALL', canEdit: true, pages: ['dashboard', 'items', 'reports'] },
    { key: 'sme-reviewer', name: 'SME reviewer', description: 'Reviews the journeys where they are the reviewer: starts the review, asks for changes, verifies corrections, closes the review, gives feedback to the creator, and after design does the last look (which is then the design check too) or checks the design after the creator’s last look (approve, or send back to the developer with feedback).', color: '#7e57c2', capabilities: ['review'], dataScope: 'ALL', canEdit: true, pages: ['dashboard', 'items', 'reports', 'board'] },
    { key: 'coordinator', name: 'Steward', description: 'Coordinator of a team and chapters:  adds chapters and journeys, allocates creators and reviewers, sets pick-up dates, edits details, moves journeys through the after-steps (also the last look and the design check, with the creator and the reviewer), gives feedback to the creator, and sends journeys back from QA for a fix. Also builds their own journeys like an SME creator. Acts in their own chapters, on every journey of their team and on their own journeys.', color: '#00897b', capabilities: ['work', 'assign', 'create', 'manageFields'], dataScope: 'ALL', canEdit: true, pages: ['dashboard', 'items', 'reports', 'export', 'board'] },
    { key: 'developer', name: 'Developer', description: 'Checks and fixes design standardization once a journey’s review is closed: the journey is assigned to them automatically (least busy developer first). Marks Design done, which sends it to the creator’s last look, then the reviewer/steward’s design check. If the creator sends it back with feedback, they fix it and mark Design done again. Sees only the journeys assigned to them.', color: '#26a69a', capabilities: [], dataScope: 'OWN', canEdit: true, pages: ['dashboard', 'items', 'reports'] },
    { key: 'qa', name: 'QA', description: 'Tests a journey once it is published on prod (User testing and QA): marks it done, or sends it back with a ticket, to the SME creator for a content fix or to the developer for a design fix. The fix then goes to prod again and comes back to QA.', color: '#3949ab', capabilities: ['qa'], dataScope: 'ALL', canEdit: true, pages: ['dashboard', 'items', 'board'] },
    { key: 'program-manager', name: 'Program manager', description: 'Watches the dashboards and reports; cannot change journeys.', color: '#546e7a', capabilities: [], dataScope: 'ALL', canEdit: false, pages: ['dashboard', 'items', 'reports', 'export'] },
  ],
  statuses,
  initialStatus: 'allocated',
  assignedStatus: 'allocated',

  transitions: [
    { from: 'review_in_progress', to: 'changes_asked', by: [...REVIEWER], label: 'Ask for changes', requires: 'feedback', stamp: ['reviewDate'] },
    { from: 'changes_asked', to: 'correction_verification', by: [...CREATOR], label: 'Corrections done' },
    { from: 'correction_verification', to: 'changes_asked', by: [...REVIEWER], label: 'Ask for changes again', requires: 'feedback' },
    { from: 'correction_verification', to: '@next:review_in_progress', by: [...REVIEWER], label: 'Close review', stamp: ['reviewDate'], settles: true },
    { from: 'last_look', to: 'design_changes_asked', by: [...LOOKER], label: 'Send back to design', requires: 'feedback' },
    { from: 'design_check', to: 'design_changes_asked', by: [...CHECKER], label: 'Send back to design', requires: 'feedback' },
    { from: 'design_changes_asked', to: '@next:design_standardization', by: [...DEVELOPER], label: 'Corrections done' },
    // QA sends a fault to the person who fixes it. A creator's fix is verified by the SME reviewer and then goes to prod again (QA_FIX);
    // a developer's fix (Design changes asked) gets its last look and design check and then goes to prod again.
    { from: 'user_testing_qa', to: 'changes_asked', by: [...QA], label: 'Send to creator', requires: 'feedback', set: { qaFix: 'Yes' } },
    { from: 'user_testing_qa', to: 'design_changes_asked', by: [...QA], label: 'Send to developer', requires: 'feedback' },
  ],

  fieldMoves: [{ field: 'creationStage', from: 'allocated', to: 'creating' }],
  headerFields: ['creationStage'],
  keyExample: 'G04C05ST1J1',
  groupFromKey: key => parseJourneyKey(key)?.chapter ?? null,

  fields: [
    { key: 'creationStage', label: 'Creation stage', type: 'select', options: CREATION_STAGES, source: 'data', editableBy: ['ASSIGNEE', 'manageFields'] },
    // Pick-up is the coordinator's to set (Start stamps it when it is still empty). Submitted is stamped by "Submit for review"; only an admin corrects it.
    { key: 'pickedUpAt', label: 'Picked up', type: 'date', source: 'data', editableBy: ['manageFields'] },
    { key: 'pickedUpHalf', label: 'Picked up in', type: 'select', options: HALF_DAYS, halfOf: 'pickedUpAt', source: 'data', editableBy: ['manageFields'] },
    { key: 'submittedAt', label: 'Submitted for review', type: 'date', source: 'data', editableBy: [] },
    { key: 'submittedHalf', label: 'Submitted in', type: 'select', options: HALF_DAYS, halfOf: 'submittedAt', source: 'data', editableBy: [] },
    { key: 'daysTaken', label: 'Days taken', type: 'number', source: 'data', editableBy: [], computed: true },
    { key: 'reviewDate', label: 'Review date', type: 'date', source: 'data', editableBy: ['OWNER', 'manageFields'] },
    { key: 'dueAt', label: 'Review closure due', type: 'date', source: 'core', editableBy: [], computed: true },
    { key: 'needsVideoReplacement', label: 'Needs video replacement', type: 'select', options: ['Yes', 'No'], source: 'data', editableBy: ['manageFields'] },
    { key: 'subtopic', label: 'Subtopic', type: 'text', source: 'data', editableBy: [], computed: true },
    { key: 'cmsUrl', label: 'UAT CMS journey', type: 'url', source: 'data', editableBy: ['ASSIGNEE', 'OWNER', 'manageFields'], linkLabel: 'Open CMS' },
    { key: 'aiTutorUrl', label: 'AI Tutor', type: 'url', source: 'data', editableBy: ['ASSIGNEE', 'OWNER', 'manageFields'], linkLabel: 'Open AI Tutor' },
    // Reported by the fix seat on the relay while the developer standardises the applets (POST /api/relay/journeys/<key>/applet-fixes).
    { key: 'appletFixes', label: 'Applets fixed', type: 'text', source: 'data', editableBy: ['DEVELOPER', 'manageFields'] },
    { key: 'fixReviewUrl', label: 'Fix review journey', type: 'url', source: 'data', editableBy: ['DEVELOPER', 'manageFields'], linkLabel: 'Open review copy' },
  ],

  dataSchema: z
    .object({
      creationStage: z.enum(CREATION_STAGES).optional(),
      pickedUpAt: z.string().optional(),
      pickedUpHalf: z.enum(HALF_DAYS).optional(),
      submittedAt: z.string().optional(),
      submittedHalf: z.enum(HALF_DAYS).optional(),
      daysTaken: z.number().optional(),
      reviewDate: z.string().optional(),
      needsVideoReplacement: z.enum(['Yes', 'No']).optional(),
      qaFix: z.string().optional(),
      subtopic: z.string().optional(),
      cmsUrl: z.string().optional(),
      aiTutorUrl: z.string().optional(),
      appletFixes: z.string().optional(),
      fixReviewUrl: z.string().optional(),
    })
    .passthrough(),

  columns: [
    { key: 'externalKey', label: 'Journey' },
    { key: 'title', label: 'Name' },
    { key: 'assignee', label: 'SME creator' },
    { key: 'owner', label: 'SME reviewer' },
    { key: 'status', label: 'Stage' },
    { key: 'dueAt', label: 'Review closure due' },
  ],
  table: {
    // After Name: SME creator, Flow, Creation stage, Status, SME reviewer, Steward, Developer; then the rest.
    // No Review state and no Final status: the Status column says both, and "Final status: Closed" on a journey in a design stage misled.
    order: ['assignee', 'flow', 'creationStage', 'status', 'owner', 'teamOwner', 'developer'],
    extra: [
      { field: 'flow', label: 'Flow' },
      { field: 'creationStage', label: 'Creation stage' },
      { field: 'teamOwner', label: 'Steward' },
      { field: 'developer', label: 'Developer' },
      { field: 'pickedUpAt', label: 'Picked up' },
      { field: 'submittedAt', label: 'Submitted for review' },
      { field: 'daysTaken', label: 'Days taken' },
      { field: 'reviewDate', label: 'Review date' },
    ],
  },

  sortOrder: data => Number(String(data.subtopic ?? '').replace(/\D/g, '')) * 100 + (Number(data.journeyNo) || 0),

  view: (item, mod) => {
    // Closed is the relay flow's last step (ready from content); every stage after it is the dashboard flow.
    const part = journeyPart(mod, item.status);
    return {
      creationStage: typeof item.data.creationStage === 'string' ? item.data.creationStage : 'Not started',
      flow: part === 'after' || part === 'done' ? 'Dashboard' : 'Relay',
    };
  },

  compute: ({ externalKey, data }, cal) => {
    const out: Record<string, unknown> = { ...data };
    const key = parseJourneyKey(externalKey);
    if (key) {
      out.subtopic = key.subtopic;
      out.journeyNo = key.journey;
    }
    const days = daysTaken(data.pickedUpAt, data.submittedAt, { pickedUp: data.pickedUpHalf, submitted: data.submittedHalf }, cal);
    if (days == null) delete out.daysTaken;
    else out.daysTaken = days;
    return { data: out, dueAt: addWorkingDays(data.reviewDate, 1, cal) };
  },

  groupSummaryFor: chapterSummary,
  flowsFor: journeyFlows,

  workDays: [1, 2, 3, 4, 5],
  dueEndsAt: 'approved',
  notifyOn: { submitted: true, approved: true },
  phaseLimits: { creation: { label: 'Creation (picked up → submitted)', hours: 18 } },
  stuckAfterHours: {},
};
