import type { z } from 'zod';
import type { Capability, DataScope, PageKey } from '@/lib/access-core';
import type { NavIcon } from '@/components/icons';
import type { WorkCalendar } from '@/lib/time';

/** What a status means for analytics and workload, independent of its label. */
export type StatusCategory =
  | 'queue' // waiting to be picked up (received, assigned/YTS)
  | 'active' // being worked on
  | 'review' // waiting for / in review
  | 'feedback' // corrections requested, back with the developer
  | 'approved' // reviewed / accepted
  | 'done'
  | 'hold'; // paused or blocked

/** Stage timestamps a status sets on the item when entered. */
export type StageMark = 'assigned' | 'started' | 'submitted' | 'review' | 'feedback' | 'approved' | 'completed';

/** active = normal · paused = items reach it and wait (counted as on hold) · skipped = moves jump over it. */
export type StageState = 'active' | 'paused' | 'skipped';

/** The button that moves an item from a stage on to the next active stage of the main line. */
export type NextMove = {
  label: string;
  by: Actor[];
  /** Date fields set to today when pressed (if empty). */
  stamp?: string[];
  /** Fields set to these values when pressed (if empty). */
  set?: Record<string, string>;
  /** See `Transition.settles`. */
  settles?: boolean;
};

export type SkipRule = { field: string; equals: string };

/**
 * One step of a flow: a card on the Overview and a value of the list's Step filter (`?step=<key>`).
 * A step is one or more stages; `where` narrows it to the items whose select field has one of the values.
 */
export type FlowStep = {
  key: string;
  label: string;
  color: string;
  /** One short line under the count. */
  hint?: string;
  /** What kind of step it is: picks the card's icon, and the red or green count. */
  kind: StatusCategory;
  /** The stages whose items are at this step. */
  statuses: string[];
  /**
   * Items do not wait at this step: they pass it at once (Journey: Ready from content, handed to design when the review closes).
   * Its card and its board column show only while an item is there.
   */
  passing?: boolean;
  /** Only the items whose field (a select kept in the item's data) has one of these values; `orNotSet` also takes the items with no value. */
  where?: { field: string; in: string[]; orNotSet?: boolean };
};

/**
 * A run of steps done in one place (Journey: the relay's steps, then the dashboard's). The Overview shows one row of cards per
 * flow, and the list filters by flow (`?flow=<key>`) and by step.
 */
export type FlowDef = {
  key: string;
  label: string;
  /** The first and last step, in words. */
  hint: string;
  /** How a count of its items reads in a sentence ("on the relay"). */
  countLabel: string;
  steps: FlowStep[];
};

export type StatusDef = {
  key: string;
  label: string;
  color: string;
  category: StatusCategory;
  marks?: StageMark[];
  /** Value written to / read from the sheet. null = app-only status (not pushed). */
  sheetValue?: string | null;
  /** main = the stage line items walk along; side = only reached by the module's own moves (e.g. a correction loop). */
  line?: 'main' | 'side';
  /**
   * A side stage that belongs with this main stage (Journey: the developer's Design changes asked, with Design standardization).
   * It has that stage's place in the line (after the hand-off gate, in the same flow), the developer can be changed there, and
   * the relay, which does not know the side stage, is told that stage.
   */
  sideOf?: string;
  /** Forward button to the next active stage. Stages with one can be paused, skipped and have stages added after them. */
  next?: NextMove;
  /** Initial state in code; after applyStageConfig, the effective state. */
  state?: StageState;
  /** Can be renamed but not paused, skipped or removed (first, last and side stages always are). */
  locked?: boolean;
  /** Business hours before an item here is flagged as stuck (overrides the category limit). */
  stuckHours?: number;
  /** Stages of one phase share a stuck limit measured from entering the phase (see `phaseLimits`). */
  phase?: string;
  /** Set by applyStageConfig: the category before a pause turned it into 'hold'. */
  baseCategory?: StatusCategory;
  /** Set by applyStageConfig: added by an admin, not in the module code. */
  custom?: boolean;
  /** Items whose field has this value pass straight on to the next stage (e.g. no videos to replace). A list = any of the rules. */
  skipWhen?: SkipRule | SkipRule[];
  /** Fields of the item's data removed when it enters this stage (Journey: the QA-fix mark, once the fix is on its way to prod). */
  clears?: string[];
  /**
   * A check stage that is passed at once when the person who moved the item into it may press its own button too: the same person
   * would check twice (Journey: Design check, when the SME reviewer or a steward does the last look).
   */
  passedByMover?: boolean;
};

/**
 * Who may move an item or edit a field: a capability from the person's roles in this work type.
 * 'ASSIGNEE' = has the "work" capability and the item is assigned to them.
 * 'OWNER' = has the "review" capability and is the item's owner (e.g. its reviewer). Admins may do anything.
 */
export type Actor = Capability | 'ASSIGNEE' | 'OWNER' | 'DEVELOPER';

/** `to` is a status key, or `@next:<key>` = the next active main-line stage after <key>. */
export type Transition = {
  from: string;
  to: string;
  by: Actor[];
  label?: string;
  /** Date fields set to today when pressed (if empty). */
  stamp?: string[];
  /** Fields set to these values when pressed (if empty). */
  set?: Record<string, string>;
  /** Can only be done together with feedback (the Feedback card's send-back button). */
  requires?: 'feedback';
  /** The move settles the stage's work: open tickets are shown first and closed with it (Close review, Design approved, Mark done). */
  settles?: boolean;
};

export type FieldType = 'text' | 'longtext' | 'url' | 'date' | 'number' | 'select';

export type FieldDef = {
  key: string;
  label: string;
  type: FieldType;
  /** Where the value lives: a WorkItem column, the item's `data` JSON, or (APK Testing) the shared version / test case tables. */
  source: 'core' | 'data' | 'version' | 'case';
  editableBy: Actor[];
  /** Short label for link columns in tables (e.g. "Open CMS"). */
  linkLabel?: string;
  /** Worked out by the module's `compute` (shown, not typed). */
  computed?: boolean;
  /** `select`: the values to choose from (stored as written here). */
  options?: readonly string[];
  /** A First half / Second half field for this date field: filled from the clock when the date is stamped by a move. */
  halfOf?: string;
};

/** How one sheet column maps to the app. */
export type SheetColumn =
  | { column: string; kind: 'key' }
  | { column: string; kind: 'title' }
  | { column: string; kind: 'status' }
  | { column: string; kind: 'assignee' }
  | { column: string; kind: 'owner' }
  | { column: string; kind: 'group' }
  | { column: string; kind: 'dueAt' }
  | { column: string; kind: 'data'; field: string; type: FieldType };

/**
 * Other tabs of the same spreadsheet that the main tab depends on (dropdown lists, reference tables). Before rows are pushed to the
 * main tab, these are brought up to date in the order listed, so a new version or test case exists everywhere it is referenced.
 */
export type LinkedTab =
  /** A column of allowed values (e.g. the "Lists" tab): values from the items are appended when missing. */
  | { tab: string; kind: 'values'; column: string; from: 'group' | 'assignee' }
  /** A reference table keyed by one column: a row per distinct key. `fill` only fills empty cells, `update` keeps cells in step with the app. */
  | LinkedSummary
  | { tab: string; kind: 'rows'; key: LinkedSource; mode: 'fill' | 'update'; keyHeader: string; columns: { header: string; from: LinkedSource }[] };

/** (continued) A summary table with one formula row per entry of another tab, above a Total row: new keys get a copy of the last row. */
export type LinkedSummary = { tab: string; kind: 'summary'; keyHeader: string; totalLabel: string; from: 'group' };

export type LinkedSource = 'group' | 'title' | 'assignee' | { field: string };

export type TableColumn = {
  key: string;
  label: string;
};

/** What one person did, as the "Work done" analytics sees it (pure; no DB types). */
export type DoneInput = {
  /** The work items they hold (APK Testing: versions). */
  work: { status: string; category: StatusCategory }[];
  /** Their test results (APK Testing only). */
  results: { status: string }[];
  /** Times they moved a result to Fixed (APK Testing only). */
  fixes: number;
};

/** One column of "Work done by person". `cap` = the role it is for: people see the columns for what they can do, everything if they assign or are admin. */
export type DoneMetric = {
  key: string;
  label: string;
  hint?: string;
  kind: 'count' | 'percent';
  cap?: 'work' | 'review';
  value: (p: DoneInput) => number | null;
};

/** One item as seen by a group summary (pure; no DB types). */
export type GroupSummaryItem = { status: string; category: StatusCategory; data: Record<string, unknown>; assigneeId: string | null };

export type GroupSummaryRow = {
  cells: Record<string, string | number>;
  result?: { label: string; tone: 'ok' | 'warn' | 'bad' | 'muted' };
  /** Stacked-bar segments for this group (label → count). */
  series?: Record<string, number>;
  /** Links for this group (e.g. the APK file), shown as buttons in the group table. */
  links?: { label: string; url: string }[];
};

/** A per-group rollup shown above item lists and in reports, e.g. "per APK version" with pass %. */
export type GroupSummary = {
  label: string;
  /** What a group counts when it is not the work item itself (APK Testing counts tests; the work is the version). */
  unit?: string;
  columns: TableColumn[];
  compute: (items: GroupSummaryItem[]) => GroupSummaryRow;
  seriesColors?: Record<string, string>;
  /** Status keys each series stands for, so clicking a chart segment can filter the item list. */
  seriesStatuses?: Record<string, string[]>;
  /** Series that count as success; drive the trend line (share of items) in the group chart. */
  successSeries?: string | string[];
  /** Name of the trend line when several series count as success. */
  successLabel?: string;
  /** Cell shown as the big number on group cards (default `passRate`). */
  headline?: string;
  /** Threshold lines on the trend chart, in percent (e.g. the tracker's Good / Stable cut-offs). */
  rateLines?: { label: string; at: number }[];
};

/** A role this work type's flow needs. Roles are created from these when the work type is enabled or its flow changes. */
export type RoleTemplate = {
  key: string;
  name: string;
  description: string;
  color: string;
  capabilities: Capability[];
  dataScope: DataScope;
  canEdit: boolean;
  pages: PageKey[];
};

export type WorkTypeDefinition = {
  key: string;
  name: string;
  description: string;
  /** Work types whose shared facts live in their own tables instead of every row's data (see src/server/apk/store.ts). */
  storage?: 'apk';
  /** Sidebar icon key (see NAV_ICONS). Default: a checklist. */
  icon?: NavIcon;
  /** Singular noun for one item, e.g. "journey". */
  itemNoun: string;
  /** Column / field names shown in the UI for this work type. */
  labels?: { assignee?: string; owner?: string; group?: string; due?: string; /** The Delay column, when the due date is for one part of the work only (Journey: the review). */ delay?: string; /** Teams: the coordinator who owns the item's completion. */ accountable?: string };
  /** What each status category is called in this work type's KPI tiles (defaults are journey words). */
  categoryLabels?: Partial<Record<StatusCategory, string>>;
  /**
   * People work in teams (src/lib/teams.ts): the coordinator of the assignee's team owns the item and is its default owner
   * (reviewer), and groups have stewards. Adds the Teams page.
   */
  teams?: boolean;
  /**
   * A person of `role` is assigned (least busy first) when an item enters the stage after `after`, and the item moves on at once.
   * Journey: when the review closes, a developer checks design standardization. The slot is `WorkItem.developerId`; the actor
   * 'DEVELOPER' is the person in it.
   */
  developerHandoff?: { after: string; role: string; label: string };
  /** Role keys given to people created from the sheet / import (assignee column, owner column). */
  importRoles?: { assignee: string; owner?: string };
  /** Roles of this work type. Omit to derive them from the flow (who moves statuses, who edits fields). */
  roles?: RoleTemplate[];
  statuses: StatusDef[];
  initialStatus: string;
  /** Status given when an item is first assigned (if it is still in a queue status). */
  assignedStatus: string;
  transitions: Transition[];
  fields: FieldDef[];
  dataSchema: z.ZodTypeAny;
  /** Columns of list tables (core keys: externalKey, title, status, assignee, owner, dueAt, group; or field keys). */
  columns: TableColumn[];
  /** How much one open item weighs in workload (1 = a journey; e.g. 0.05 when 20 small tests ≈ one piece of work). */
  workloadWeight?: number;
  /** Order of items inside a group (e.g. journey number, test-case number). */
  sortOrder?: (data: Record<string, unknown>) => number;
  groupSummary?: GroupSummary;
  /** The flows of this work type, from the effective stages (set from `flowsFor`). */
  flows?: FlowDef[];
  /** Columns of the Work done card on the Overview. Omit for the default (work items done / still open). */
  doneMetrics?: DoneMetric[];
  /** Item list columns: hide default ones, add data fields. */
  /**
   * List columns. `order` lists the columns right after Title, first to last: 'assignee', 'owner', 'status' and `extra` field
   * names. Columns it leaves out follow in their usual order (assignee/owner, status, then `extra`).
   */
  table?: { hide?: ('owner' | 'expected' | 'delay')[]; extra?: { field: string; label: string }[]; order?: string[] };
  /** APK Testing: the columns of a version's test results (the work is the version; its results are listed on its page). */
  runTable?: { hide?: ('owner' | 'expected' | 'delay')[]; extra?: { field: string; label: string }[] };
  /** Tab names for this work type's pages (defaults: Overview, Items; a groups tab shows when there is a groupSummary). */
  pages?: { groups?: string; items?: string; cases?: string; teams?: string; board?: string; /** A tab with the tickets waiting on me and the ones I raised. */ feedback?: string };
  /** Journey: a Relay board tab (people × creation stage, days in stage). Needs the reports page. */
  relayBoard?: boolean;
  /** Groups can be added in the app (an APK version = a group of tests copied from an earlier one). */
  versions?: boolean;
  /** Item pages show a time log (status changes, bug and remark edits, time per status). */
  timeLog?: boolean;
  sheet?: {
    defaultTab: string;
    /** Several 'key' columns make a composite key, joined with " | ". */
    columns: SheetColumn[];
    /** Optional column the sync job stamps with the last app write time. */
    updatedAtColumn?: string;
    /** Tabs to update first, in order (see LinkedTab). */
    linked?: LinkedTab[];
  };
  /** Hours an item may sit in a category before it is flagged as stuck (business hours). */
  stuckAfterHours?: Partial<Record<StatusCategory, number>>;
  /** Stuck limits for a run of stages (`StatusDef.phase`), measured from entering the first stage of the run. */
  phaseLimits?: Record<string, { label: string; hours: number }>;
  /** Working days of this work type (0 = Sunday … 6 = Saturday); default: the app calendar. */
  workDays?: number[];
  /** The due date is met once the item is approved (not when it is completed). */
  dueEndsAt?: 'approved';
  /** Inbox messages on stage marks: `submitted` → the owner, `approved` → the assignee. */
  notifyOn?: { submitted?: boolean; approved?: boolean };
  /** New items: an example key for the form, and the group read from a key (null = not a valid key for this work type). */
  keyExample?: string;
  groupFromKey?: (key: string) => string | null;
  /** Choice fields shown beside the status on the item page, saved as soon as they change. */
  headerFields?: string[];
  /** Setting `field` while the item is in stage `from` moves it to `to` (e.g. a creation stage given to an Allocated journey). */
  fieldMoves?: { field: string; from: string; to: string }[];
  /** Calculated fields: called after every change with the item's data; may also set the due date ('YYYY-MM-DD' or null). */
  compute?: (input: { externalKey: string; data: Record<string, unknown> }, cal: WorkCalendar) => { data: Record<string, unknown>; dueAt?: string | null };
  /** Read-only values worked out from the stage, shown as list columns (merged into the row's data on read). */
  view?: (item: { status: string; data: Record<string, unknown> }, mod: WorkTypeDefinition) => Record<string, string>;
  /** Group summary built from the effective stages (wins over `groupSummary`). */
  groupSummaryFor?: (mod: WorkTypeDefinition) => GroupSummary;
  /** Flows built from the effective stages, so a stage added, renamed or skipped by an admin falls in place. */
  flowsFor?: (mod: WorkTypeDefinition) => FlowDef[];
};
