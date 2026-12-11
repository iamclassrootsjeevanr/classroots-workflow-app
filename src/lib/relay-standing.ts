/**
 * Where the relay says each journey stands. The relay works this out itself and serves it as `journey_state` rows in the feed
 * (source `states`): the state (todo, write, build, shipped, review, fix, done, out_of_cut), the stage, and whether the journey is
 * still in the cut of its subtopic. A scope done again (a recut) can drop a journey from the cut, or send its stage back, with no
 * reopen recorded. The dashboard takes these from the relay's own rows and does not work them out a second time. Pure (no DB).
 */
import { CREATION_STAGES, journeyKeyOf } from './journey';
import type { FeedEvent } from './relay-contract';
import { relayStageLabel } from './relay-review';

/** The feed source that holds the `journey_state` rows. */
export const STANDING_FEED_SOURCE = 'states';

export type RelayStanding = {
  /** The relay's state of the journey; `removed` when the relay no longer shows it. */
  state: string;
  /** The relay's stage as it writes it ("3a"), or null. */
  stage: string | null;
  /** False when the journey is not in the cut that stands for its subtopic, or is gone. */
  inCut: boolean;
  /** When the relay last changed anything of this standing. */
  at: string;
  /** When the relay last changed the stage. */
  stageAt: string | null;
  /** When the journey left the cut, while it is out. */
  cutAt: string | null;
};

/** The relay's latest standing of each journey in these rows (oldest first), on top of what was kept before. */
export function relayStandings(events: readonly FeedEvent[], into: Readonly<Record<string, RelayStanding>> = {}): Record<string, RelayStanding> {
  const out: Record<string, RelayStanding> = { ...into };
  for (const e of events) {
    if (e.entity !== 'journey_state' || !e.key) continue;
    const key = journeyKeyOf(e.key);
    if (!key) continue;
    const prev = out[key];
    const state = typeof e.data?.state === 'string' ? e.data.state : null;
    if (e.op === 'delete' || state === 'removed') {
      out[key] = { state: 'removed', stage: prev?.stage ?? null, inCut: false, at: e.at, stageAt: prev?.stageAt ?? null, cutAt: prev && !prev.inCut ? prev.cutAt : e.at };
      continue;
    }
    if (!state) continue;
    const stage = typeof e.data.stage === 'string' && e.data.stage.trim() ? e.data.stage.trim() : null;
    const inCut = state !== 'out_of_cut' && e.data.in_cut !== false;
    out[key] = {
      state,
      stage,
      inCut,
      at: e.at,
      stageAt: !prev || prev.stage !== stage ? e.at : prev.stageAt,
      cutAt: inCut ? null : prev && !prev.inCut ? prev.cutAt : e.at,
    };
  }
  return out;
}

/** True when the relay has cut the journey: it is out of the cut that stands, or the relay no longer shows it. */
export const isRelayCut = (s: RelayStanding | null | undefined): s is RelayStanding => Boolean(s) && !s!.inCut;

/** What a journey the relay cut says here, while it is kept (work was started on it). */
export const RELAY_CUT_LABEL = 'Cut on the relay';
export const relayCutLine = (noun: string) => `The relay cut this ${noun}: its subtopic was scoped again and this ${noun} is not in the new cut. It is kept here because work was started. Delete it if it is not needed.`;

const creationIndex = (s: unknown) => CREATION_STAGES.findIndex(x => x === s);

/**
 * A stage the relay set back with no reopen (a recut makes the approvals after it stop counting). The Creation stage here follows
 * the relay back, as it does for a reopen: only when the stage here is ahead of the relay's, the relay's own state row holds that
 * stage, and the relay changed it after the last change of the Creation stage made here. Null when there is nothing to follow.
 */
export function recutFollow(a: { here: string | null; relayStage: string | null; standing: RelayStanding | null | undefined; lastHereAt: Date | null }): { to: string; at: Date; note: string } | null {
  const s = a.standing;
  if (!a.here || !a.relayStage || !s || !s.stageAt || !s.inCut) return null;
  if (relayStageLabel(s.stage) !== a.relayStage) return null;
  if (creationIndex(a.here) <= creationIndex(a.relayStage) || creationIndex(a.relayStage) < 0) return null;
  // Published is this side's own step after Ship: the two are in step.
  if (a.here === 'Published' && a.relayStage === '5 · Ship') return null;
  const at = new Date(s.stageAt);
  if (Number.isNaN(at.getTime()) || (a.lastHereAt && at.getTime() <= a.lastHereAt.getTime())) return null;
  return { to: a.relayStage, at, note: `Set back on the relay to ${a.relayStage}` };
}

/** The note on a journey that started again because the relay's state went back to Not started. */
export const RELAY_TODO_NOTE = 'Not started on the relay again';
/** The note on a journey the relay cut and then took into a cut again, starting from nothing. */
export const RELAY_NEW_NOTE = 'Added again on the relay as a new journey';

/**
 * The relay's own state of a journey went back to Not started (its approvals were taken back, or its scope was cut again), and
 * the journey here is further on: it starts again here. Only before the review is closed (after that the dashboard flow owns the
 * journey), and only when the relay changed its state after the last stage change a person made here: a later change made here
 * stands, and the numbers check names the journey instead. Null when there is nothing to follow.
 */
export function todoFollow(a: { standing: RelayStanding | null | undefined; ahead: boolean; reviewClosed: boolean; lastHereAt: Date | null }): { at: Date } | null {
  const s = a.standing;
  if (!s || !s.inCut || s.state !== 'todo' || !a.ahead || a.reviewClosed) return null;
  const at = new Date(s.at);
  if (Number.isNaN(at.getTime()) || (a.lastHereAt && at.getTime() <= a.lastHereAt.getTime())) return null;
  return { at };
}
