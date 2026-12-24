import type { Capability } from '@/lib/access-core';
import type { Actor, FieldDef, StageMark, Transition, WorkTypeDefinition } from '@/modules/types';

export type ActorContext = {
  isAdmin: boolean;
  /** Union of the person's role capabilities in this work type. */
  capabilities: ReadonlySet<Capability>;
  /** The acting user is the item's assignee. */
  isAssignee: boolean;
  /** The acting user is the item's owner (e.g. its reviewer). */
  isOwner?: boolean;
  /** The acting user is the item's developer (Journey: checks design standardization). */
  isDeveloper?: boolean;
  /** False = view only in this work type. */
  canEdit: boolean;
};

export function hasCap(ctx: ActorContext, cap: Capability): boolean {
  return ctx.isAdmin || (ctx.canEdit && ctx.capabilities.has(cap));
}

export function actorMatches(by: Actor[], ctx: ActorContext): boolean {
  if (ctx.isAdmin) return true;
  if (!ctx.canEdit) return false;
  return by.some(a =>
    a === 'ASSIGNEE' ? ctx.isAssignee && ctx.capabilities.has('work') : a === 'OWNER' ? Boolean(ctx.isOwner) && ctx.capabilities.has('review') : a === 'DEVELOPER' ? Boolean(ctx.isDeveloper) : ctx.capabilities.has(a),
  );
}

/** The move from `from` to `to` this person would make (undefined = not allowed). */
export function transitionFor(mod: WorkTypeDefinition, from: string, to: string, ctx: ActorContext): Transition | undefined {
  return allowedTransitions(mod, from, ctx).find(t => t.to === to);
}

/**
 * The hand-off gate (Journey: Closed = ready from content). A work type that hands its items to a developer when a stage is
 * reached lets nothing pass that stage by: an item enters the stages after it only from it, so the review is closed, the review
 * date is kept and a developer is assigned. True when a move from `from` to `to` would jump over the gate.
 */
export function jumpsHandoff(mod: Pick<WorkTypeDefinition, 'statuses' | 'developerHandoff'>, from: string, to: string): boolean {
  const gate = mod.developerHandoff?.after;
  if (!gate) return false;
  const main = mod.statuses.filter(s => (s.line ?? 'main') === 'main').map(s => s.key);
  const at = main.indexOf(gate);
  if (at < 0) return false;
  // A side stage (the review's correction loop) is before the gate, unless it belongs with a stage after it (`sideOf`).
  const place = (key: string) => main.indexOf(mod.statuses.find(s => s.key === key)?.sideOf ?? key);
  return place(to) > at && place(from) < at;
}

/**
 * Transitions offered to this actor from the item's current status. Admins may move to any status, but not over the hand-off
 * gate: they set the gate stage itself, which stamps what its own move stamps (Journey: the review date) and hands the item on.
 */
export function allowedTransitions(mod: WorkTypeDefinition, from: string, ctx: ActorContext): Transition[] {
  if (ctx.isAdmin) {
    const defined = mod.transitions.filter(t => t.from === from);
    const gate = mod.developerHandoff?.after;
    const extra = mod.statuses
      .filter(s => s.key !== from && !defined.some(t => t.to === s.key) && !jumpsHandoff(mod, from, s.key))
      .map(s => {
        const stamp = s.key === gate ? mod.transitions.find(t => t.to === gate && t.stamp?.length)?.stamp : undefined;
        return { from, to: s.key, by: [] as Actor[], label: `Set ${s.label}`, ...(stamp ? { stamp } : {}) };
      });
    return [...defined, ...extra];
  }
  return mod.transitions.filter(t => t.from === from && actorMatches(t.by, ctx));
}

export function canTransition(mod: WorkTypeDefinition, from: string, to: string, ctx: ActorContext): boolean {
  if (from === to || !mod.statuses.some(s => s.key === to)) return false;
  return allowedTransitions(mod, from, ctx).some(t => t.to === to);
}

/**
 * Who gives feedback to the creator: reviewers. Where the flow's send-back belongs to the item's owner (Journey), that owner (its SME
 * reviewer) and a steward who can act on the item (the "assign" capability stops at their chapters and teams).
 */
export function canGiveFeedback(mod: Pick<WorkTypeDefinition, 'transitions'>, ctx: ActorContext): boolean {
  if (ctx.isAdmin) return true;
  const ownerOnly = mod.transitions.some(t => t.requires === 'feedback' && t.by.includes('OWNER'));
  if (!ownerOnly) return hasCap(ctx, 'review');
  return (Boolean(ctx.isOwner) && hasCap(ctx, 'review')) || hasCap(ctx, 'assign');
}

export function canEditField(field: FieldDef, ctx: ActorContext): boolean {
  return actorMatches(field.editableBy, ctx);
}

/** Whether someone may delete (archive) items: admins and anyone who can edit item details. null = trusted system change. */
export function canDeleteItem(ctx: ActorContext | null): boolean {
  return !ctx || ctx.isAdmin || hasCap(ctx, 'manageFields');
}

/** A deleted item can be brought back for this long. */
export const UNDO_DELETE_MINUTES = 30;

/** True while a deleted item may still be restored. */
export function canUndoDelete(archivedAt: Date | null | undefined, now: Date = new Date()): boolean {
  return Boolean(archivedAt) && now.getTime() - archivedAt!.getTime() <= UNDO_DELETE_MINUTES * 60_000;
}

export type StageState = {
  status: string;
  assignedAt: Date | null;
  firstStartedAt: Date | null;
  lastSubmittedAt: Date | null;
  firstReviewAt: Date | null;
  lastFeedbackAt: Date | null;
  approvedAt: Date | null;
  completedAt: Date | null;
  reviewRounds: number;
  reopenCount: number;
};

export type StagePatch = Partial<StageState>;

/** Timestamp / counter changes caused by moving an item into status `to`. */
export function stagePatch(mod: WorkTypeDefinition, item: StageState, to: string, now: Date): StagePatch {
  const fromDef = mod.statuses.find(s => s.key === item.status);
  const toDef = mod.statuses.find(s => s.key === to);
  const marks = new Set<StageMark>(toDef?.marks ?? []);
  const patch: StagePatch = { status: to };

  if (marks.has('assigned') && !item.assignedAt) patch.assignedAt = now;
  if (marks.has('started') && !item.firstStartedAt) patch.firstStartedAt = now;
  if (marks.has('submitted')) {
    patch.lastSubmittedAt = now;
    patch.reviewRounds = item.reviewRounds + 1;
  }
  if (marks.has('review') && !item.firstReviewAt) patch.firstReviewAt = now;
  if (marks.has('feedback')) patch.lastFeedbackAt = now;
  if (marks.has('approved') && !item.approvedAt) patch.approvedAt = now;
  if (marks.has('completed')) patch.completedAt = now;

  // Leaving a done state = reopen.
  if (fromDef?.category === 'done' && toDef?.category !== 'done') {
    patch.reopenCount = item.reopenCount + 1;
    patch.completedAt = null;
    if (!marks.has('approved')) patch.approvedAt = null;
  }
  // Sent back for corrections after approval: approval no longer stands.
  if (toDef?.category === 'feedback' && item.approvedAt) patch.approvedAt = null;
  return patch;
}

/** Categories that count as an item being "open" on someone's plate. */
export const OPEN_CATEGORIES = new Set(['queue', 'active', 'review', 'feedback', 'hold']);
export const WORKING_CATEGORIES = new Set(['active', 'feedback']);
