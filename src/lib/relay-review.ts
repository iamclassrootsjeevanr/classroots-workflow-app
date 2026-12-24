/**
 * The relay's publish status (human-record-16: up_for_review, corrections_wip, ready_from_content) against the dashboard's stage. Pure (no DB).
 * The relay says who has the next move on the published journey. "Up for review" on the relay submits the journey here and "ready for
 * students" closes its review here; wherever the two still disagree the journey carries a note that says what to do.
 * "Ready from content" on the relay is not Done: it means the review is over and the journey is final in UAT. It lines up with Review
 * closed here; design standardization, the prod steps and Done come after it and live only in the dashboard.
 */
import { CREATION_STAGES } from './journey';

export type RelayPublish = { status: string; at: Date | null };

/** Where a journey sits here (journeyPart in the Journey definition). */
export type ReviewPart = 'not_started' | 'creating' | 'review' | 'changes' | 'closed' | 'after' | 'done';

export const PUBLISH_LABEL: Record<string, string> = { up_for_review: 'Up for review', corrections_wip: 'Corrections in progress', ready_from_content: 'Ready from content (review over, final in UAT)' };

/**
 * The stages the dashboard moves through because of the relay's publish status, in order:
 * - "up for review": a journey not yet submitted is submitted, and one in Changes asked goes to Correction verification (the corrections
 *   are published);
 * - "ready from content": the review is over on the relay, so it is closed here too (submitted and reviewed on the way, so the dates are
 *   stamped). Closing hands the journey to a developer for design standardization, as any closed review does.
 * - "corrections in progress": the relay's review asked for changes, so the journey goes to Changes asked here (submitted and review
 *   started on the way); one in Correction verification goes back to Changes asked (asked again). After the review is closed
 *   (Design standardization to Done) the correction is the developer's (Jeevan, 23 and 24 Dec 2026): the journey goes to
 *   Design changes asked, the stage a design send-back uses. It is the developer's correction loop, not the creator's.
 *   A developer's correction does not go on the relay: the sync's move is sent to the relay as the dashboard's own decision,
 *   and the relay then holds ready from content again (it copies it, as it copies a person's move here).
 * Only when the relay's status is later than the last stage change made here: a later change in the dashboard stands (a reviewer who asks
 * for changes, or QA sending a journey back, is not undone by an older relay status).
 */
/**
 * The note on the sync's move of a journey to the developer for corrections set on the relay. It goes to the relay with the move,
 * and the relay keeps it with the ready from content it copies (hyphens only, the relay's note rule).
 */
export const TO_DEVELOPER_NOTE = 'Corrections were set on the relay after the review was closed. A correction after the design is the developer\'s: it is with the developer on the dashboard (Design changes asked), and the relay keeps ready from content.';
/** The title of the ticket that carries the relay's correction note to the developer. */
export const RELAY_TICKET_TITLE = 'Corrections asked on the relay';

/** The stage a correction after the review goes to: the developer's Design changes asked. */
export const DEVELOPER_FIX_STAGE = 'design_changes_asked';
/** The stages a correction set on the relay moves to the developer from: the dashboard flow, the first design too. */
const TO_DEVELOPER = ['design_standardization', 'last_look', 'design_check', 'video_replacement', 'uat_to_prod', 'published_prod', 'user_testing_qa', 'done'];

/**
 * The developer's correction loop: the design, its corrections, the last look, the design check. Each look can send it back to
 * the developer. The loop is after ready from content (Jeevan, 24 Dec 2026): a developer's correction is the dashboard's and
 * does not go on the relay. The relay's word for every stage of the loop is ready from content (its PUBLISH_FOR); only a
 * correction given to the creator (Changes asked) is corrections in progress there.
 */
export const DEVELOPER_LOOP = ['design_standardization', DEVELOPER_FIX_STAGE, 'last_look', 'design_check'];

export function reviewMoves(status: string, publish: RelayPublish | null, lastHereAt: Date | null): string[] {
  if (!publish || !publish.at) return [];
  if (lastHereAt && publish.at.getTime() <= lastHereAt.getTime()) return [];
  if (publish.status === 'up_for_review') {
    if (status === 'allocated') return ['creating', 'ready_for_review'];
    if (status === 'creating') return ['ready_for_review'];
    if (status === 'changes_asked') return ['correction_verification'];
    return [];
  }
  if (publish.status === 'corrections_wip') {
    const toChanges = ['creating', 'ready_for_review', 'review_in_progress', 'changes_asked'];
    const at = ['allocated', ...toChanges].indexOf(status);
    if (at >= 0 && status !== 'changes_asked') return toChanges.slice(at);
    if (status === 'correction_verification') return ['changes_asked'];
    if (TO_DEVELOPER.includes(status)) return [DEVELOPER_FIX_STAGE];
    return [];
  }
  if (publish.status === 'ready_from_content') {
    const toClosed = ['creating', 'ready_for_review', 'review_in_progress', 'closed'];
    const at = ['allocated', ...toClosed].indexOf(status);
    if (at >= 0 && status !== 'closed') return toClosed.slice(at);
    if (status === 'changes_asked') return ['correction_verification', 'closed'];
    if (status === 'correction_verification') return ['closed'];
  }
  return [];
}

/**
 * Review dates a journey lacks, taken from the relay's own review times. A journey past its review here with no review date did
 * not pass Close review (an admin set a later stage by hand). When the relay says "ready from content", its times say when the
 * review was: the first "up for review" is when it was submitted, "ready from content" is when the review ended. These are the
 * times a sync that closed the review itself stamps. Null when there is nothing to fill: the review date is set, the journey is
 * not past its review, or the relay does not say ready from content.
 */
export function reviewDatesFromRelay(a: { part: ReviewPart; reviewDate: unknown; submittedAt: unknown; publish: RelayPublish | null; upForReviewAt: readonly Date[] }): { reviewAt: Date; submittedAt: Date | null } | null {
  const past = a.part === 'closed' || a.part === 'after' || a.part === 'done';
  if (!past || a.reviewDate || a.publish?.status !== 'ready_from_content' || !a.publish.at) return null;
  const end = a.publish.at;
  const firstUp = a.upForReviewAt.filter(d => d.getTime() <= end.getTime()).sort((x, y) => x.getTime() - y.getTime())[0] ?? null;
  return { reviewAt: end, submittedAt: a.submittedAt ? null : (firstUp ?? end) };
}

/** Moves that happened when the creator first called the journey up for review (not when the review ended): they take that time. */
export const SUBMIT_MOVES = new Set(['creating', 'ready_for_review']);

/** A row the relay recorded for a journey, as far as a reopen needs it: its kind (approval, reopen, …), relay stage and time. */
export type RelayRow = { kind: string; stage: string | null; at: Date; withdrawn?: boolean };

const RELAY_STAGE_LABEL: Record<string, string> = { '1': '1 · Chapter', '2': '2 · Scope', '3a': '3a · Spine', '3b': '3b · Script', '4': '4 · Build', '5': '5 · Ship' };
/** A relay stage as it reads here: "3b" → "3b · Script". */
export const relayStageLabel = (stage: string | null) => (stage ? RELAY_STAGE_LABEL[stage.trim().toLowerCase()] : undefined) ?? `stage ${stage ?? '?'}`;

const creationIndex = (s: unknown) => CREATION_STAGES.findIndex(x => x === s);
const SHIP = creationIndex('5 · Ship');
const lastReopen = (rows: readonly RelayRow[]) => rows.reduce<RelayRow | null>((last, r) => (r.kind === 'reopen' && (!last || r.at.getTime() >= last.at.getTime()) ? r : last), null);

/**
 * A reopen on the relay to follow (human-record-15: the steward went back; every approval of that stage and after stops counting).
 * The Creation stage here goes back to the stage the relay shows now: `relayStage` for a reopen at the journey's own key, and no stage at
 * all when the chapter or subtopic above it was reopened (`reopenedAbove`: nothing of the journey counts until it is approved again).
 * Only when the stage here is ahead of that, and only when the reopen is later than the last change of the Creation stage made here: a
 * later change in the dashboard stands. Null when there is nothing to follow.
 */
export function reopenFollow(a: { here: string | null; relayStage: string | null; reopenedAbove: boolean; rows: readonly RelayRow[]; lastHereAt: Date | null }): { to: string | null; at: Date; note: string } | null {
  const reopen = lastReopen(a.rows);
  if (!reopen || !a.here) return null;
  if (a.lastHereAt && reopen.at.getTime() <= a.lastHereAt.getTime()) return null;
  const to = a.reopenedAbove ? null : a.relayStage;
  if (to === null ? !a.reopenedAbove : creationIndex(a.here) <= creationIndex(to)) return null;
  return { to, at: reopen.at, note: `Reopened on the relay at ${relayStageLabel(reopen.stage)}` };
}

/**
 * The reopen that still stands for a journey, or null: its last reopen, until the journey is back at Ship on the relay with something
 * approved after the reopen. `creationStage` is the Creation stage here (it follows the relay); `rows` what the relay recorded, any order.
 */
export function reopenStanding(rows: readonly RelayRow[], creationStage: string | null): RelayRow | null {
  const reopen = lastReopen(rows);
  if (!reopen) return null;
  if (creationIndex(creationStage) < SHIP) return reopen;
  return rows.some(r => r.kind === 'approval' && !r.withdrawn && r.at.getTime() > reopen.at.getTime()) ? null : reopen;
}

/** The note for a journey reopened on the relay while it is in review or later here: the review stage is not moved back, a person decides. */
export function reopenLine(part: ReviewPart, reopen: RelayRow | null): string | null {
  if (!reopen || part === 'not_started' || part === 'creating') return null;
  return `Reopened on the relay at ${relayStageLabel(reopen.stage)}. The stage here did not move.`;
}

/** True for a note that is only the reopen line: the two sides agree, and nothing is to be done until the journey is shipped again. */
export const isReopenNoteOnly = (text: string) => /^Reopened on the relay at [^.]+\. The stage here did not move\.$/.test(text.trim());

/**
 * What to do where the relay and the dashboard disagree, or null when they agree. `status` is the stage key, `part` its place in the line,
 * `reopen` a relay reopen that still stands (`reopenStanding`).
 */
export function relayMismatch(status: string, part: ReviewPart, publish: string | null, reopen: RelayRow | null = null): string | null {
  const lines = [reopenLine(part, reopen), publishMismatch(status, part, publish)].filter(Boolean);
  return lines.length ? lines.join(' ') : null;
}

function publishMismatch(status: string, part: ReviewPart, publish: string | null): string | null {
  if (!publish) return null;
  const early = part === 'not_started' || part === 'creating';
  if (publish === 'up_for_review') {
    if (early) return 'Up for review on the relay. Submit for review here.';
    if (status === 'changes_asked') return 'Up for review on the relay. Press Corrections done here.';
    if (part === 'closed' || part === 'after' || part === 'done') return 'Review closed here. Set the relay status: ready from content.';
    return null;
  }
  if (publish === 'corrections_wip') {
    if (early) return 'In corrections on the relay. Submit for review here.';
    if (part === 'review') return 'In corrections on the relay. Ask for changes here, or set the relay status: up for review.';
    if (DEVELOPER_LOOP.includes(status)) return 'In corrections on the relay; here the developer has it, after ready from content. A developer\'s correction does not go on the relay. Set the relay status: ready from content.';
    if (part === 'closed' || part === 'after' || part === 'done') return 'Review closed here, still in corrections on the relay. Set the relay status: ready from content.';
    return null;
  }
  if (publish === 'ready_from_content') {
    if (early) return 'Ready from content on the relay. Not submitted for review here.';
    if (part === 'review' || part === 'changes') return 'Ready from content on the relay. Review not closed here.';
    return null;
  }
  return null;
}

/** "12 of 27" for the applet fixes a fix seat reports, or an error message. Whole numbers, fixed ≤ total, total ≥ 1. */
export function appletFixesText(fixed: unknown, total: unknown): { text: string } | { error: string } {
  const f = Number(fixed);
  const t = Number(total);
  if (!Number.isInteger(f) || !Number.isInteger(t) || f < 0 || t < 1 || f > t || t > 500) return { error: 'fixed and total must be whole numbers, 0 ≤ fixed ≤ total, total ≥ 1' };
  return { text: `${f} of ${t}` };
}
