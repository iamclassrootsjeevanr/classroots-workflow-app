import { describe, expect, it } from 'vitest';
import type { FeedEvent } from '@/lib/relay-contract';
import { isReopenNoteOnly } from '@/lib/relay-review';
import { isRelayCut, recutFollow, relayStandings } from '@/lib/relay-standing';

let n = 0;
const row = (key: string, at: string, data: Record<string, unknown>, op = 'update'): FeedEvent => ({ seq: `states:${++n}`, source: 'states', id: n, at, by: 'steward@classrootsedu.com', entity: 'journey_state', op, key, data: { level: 'journey', ...data } });

describe("the relay's standing of a journey, from its own state rows", () => {
  it('keeps the latest state and stage, and when the stage last changed', () => {
    const s = relayStandings([
      row('G08P1C01ST1J2', '2026-12-01T10:00:00.000Z', { state: 'write', stage: '3a', in_cut: true }),
      row('G08P1C01ST1J2', '2026-12-03T10:00:00.000Z', { state: 'build', stage: '4', in_cut: true }),
      row('G08P1C01ST1J2', '2026-12-04T10:00:00.000Z', { state: 'build', stage: '4', in_cut: true, version: 20 }),
      // a chapter row and another feed entity are not journeys
      { ...row('G08P1C01', '2026-12-04T11:00:00.000Z', { state: 'open' }), entity: 'chapter_state' },
    ]);
    expect(Object.keys(s)).toEqual(['G08P1C01ST1J2']);
    expect(s.G08P1C01ST1J2).toMatchObject({ state: 'build', stage: '4', inCut: true, at: '2026-12-04T10:00:00.000Z', stageAt: '2026-12-03T10:00:00.000Z', cutAt: null });
  });

  it('a journey left out of a new cut, or no longer shown, is cut on the relay', () => {
    const s = relayStandings([
      row('G07P1C08ST3J2', '2026-12-01T10:00:00.000Z', { state: 'shipped', stage: '5', in_cut: true }),
      row('G07P1C08ST3J2', '2026-12-02T10:13:18.000Z', { state: 'out_of_cut', stage: '5', in_cut: false }),
      row('G07P1C08ST1J2', '2026-11-25T10:00:00.000Z', { state: 'write', stage: '3a', in_cut: true }),
      row('G07P1C08ST1J2', '2026-12-02T10:13:06.000Z', {}, 'delete'),
      row('G07P1C08ST1J1', '2026-12-02T10:13:06.000Z', { state: 'review', stage: '3a', in_cut: true }),
    ]);
    expect(isRelayCut(s.G07P1C08ST3J2)).toBe(true);
    expect(s.G07P1C08ST3J2.cutAt).toBe('2026-12-02T10:13:18.000Z');
    expect(s.G07P1C08ST1J2).toMatchObject({ state: 'removed', inCut: false, stage: '3a', cutAt: '2026-12-02T10:13:06.000Z' });
    expect(isRelayCut(s.G07P1C08ST1J1)).toBe(false);
    expect(isRelayCut(null)).toBe(false);
  });

  it('a journey put back in the cut is no longer cut, and rows read in a later run add to what was kept', () => {
    const first = relayStandings([row('G05C02ST1J1', '2026-12-01T10:00:00.000Z', { state: 'out_of_cut', stage: '3a', in_cut: false })]);
    const later = relayStandings([row('G05C02ST1J1', '2026-12-05T10:00:00.000Z', { state: 'write', stage: '3a', in_cut: true })], first);
    expect(isRelayCut(first.G05C02ST1J1)).toBe(true);
    expect(later.G05C02ST1J1).toMatchObject({ inCut: true, cutAt: null, stageAt: '2026-12-01T10:00:00.000Z' });
  });
});

describe('a stage the relay set back with no reopen (a scope done again)', () => {
  const standing = relayStandings([
    row('G08P1C01ST1J2', '2026-12-03T10:00:00.000Z', { state: 'build', stage: '4', in_cut: true }),
    row('G08P1C01ST1J2', '2026-12-09T14:40:00.000Z', { state: 'write', stage: '3a', in_cut: true }),
  ]).G08P1C01ST1J2;

  it('the Creation stage follows the relay back', () => {
    expect(recutFollow({ here: '4 · Build', relayStage: '3a · Spine', standing, lastHereAt: null })).toEqual({ to: '3a · Spine', at: new Date('2026-12-09T14:40:00.000Z'), note: 'Set back on the relay to 3a · Spine' });
  });
  it('a later change of the Creation stage made here stands', () => {
    expect(recutFollow({ here: '4 · Build', relayStage: '3a · Spine', standing, lastHereAt: new Date('2026-12-10T08:00:00.000Z') })).toBeNull();
    expect(recutFollow({ here: '4 · Build', relayStage: '3a · Spine', standing, lastHereAt: new Date('2026-12-08T08:00:00.000Z') })?.to).toBe('3a · Spine');
  });
  it('nothing to follow: not ahead, no state row, a row for another stage, a cut journey, or Published after Ship', () => {
    expect(recutFollow({ here: '3a · Spine', relayStage: '3a · Spine', standing, lastHereAt: null })).toBeNull();
    expect(recutFollow({ here: '3a · Spine', relayStage: '4 · Build', standing, lastHereAt: null })).toBeNull();
    expect(recutFollow({ here: '4 · Build', relayStage: '3a · Spine', standing: null, lastHereAt: null })).toBeNull();
    expect(recutFollow({ here: '5 · Ship', relayStage: '3b · Script', standing, lastHereAt: null })).toBeNull();
    expect(recutFollow({ here: '4 · Build', relayStage: '3a · Spine', standing: { ...standing, inCut: false }, lastHereAt: null })).toBeNull();
    const ship = { ...standing, stage: '5' };
    expect(recutFollow({ here: 'Published', relayStage: '5 · Ship', standing: ship, lastHereAt: null })).toBeNull();
  });
});

describe('the reopen note', () => {
  it('alone is information; with a status difference it is something to act on', () => {
    expect(isReopenNoteOnly('Reopened on the relay at 3a · Spine. The stage here did not move.')).toBe(true);
    expect(isReopenNoteOnly('Reopened on the relay at 2 · Scope. The stage here did not move.')).toBe(true);
    expect(isReopenNoteOnly('Reopened on the relay at 3a · Spine. The stage here did not move. Up for review on the relay. Press Corrections done here.')).toBe(false);
    expect(isReopenNoteOnly('Ready from content on the relay. Review not closed here.')).toBe(false);
  });
});
