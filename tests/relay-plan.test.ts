import { describe, expect, it } from 'vitest';
import { relayCameBack, relayRemovedJourneys } from '@/lib/relay-cut';
import { parseProjectSnapshot, planCheck, planCheckLine, planIsWhole } from '@/lib/relay-plan';
import { todoFollow, type RelayStanding } from '@/lib/relay-standing';

const snapshot = (journeys: { key: string; state: string; owner?: string | null }[], over: Record<string, unknown> = {}) => ({
  contract: 2,
  now: '2026-12-11T06:20:18.147Z',
  steps: { cut: { journeys: journeys.length }, alloc: { journeys: journeys.filter(j => j.owner).length, waiting: journeys.filter(j => !j.owner).length }, status: journeys.reduce<Record<string, number>>((n, j) => ({ ...n, [j.state]: (n[j.state] ?? 0) + 1 }), {}), ...over },
  chapters: [{ key: 'G07P1C08', subtopics: [{ key: 'G07P1C08ST1', journeys: journeys.map(j => ({ key: j.key, name: `${j.key}_name`, owner: j.owner ?? null, state: j.state, stage: '3a' })) }] }],
});

describe('the relay project plan', () => {
  it('reads every journey of the snapshot with its state, and the relay totals', () => {
    const plan = parseProjectSnapshot(snapshot([{ key: 'G07P1C08ST1J1', state: 'write', owner: 'A@x.in' }, { key: 'G07P1C08ST1J2', state: 'todo' }]))!;
    expect(plan.journeys.map(j => [j.key, j.state, j.owner])).toEqual([['G07P1C08ST1J1', 'write', 'a@x.in'], ['G07P1C08ST1J2', 'todo', null]]);
    expect(plan.cut).toBe(2);
    expect(plan.waiting).toBe(1);
    expect(planIsWhole(plan)).toBe(true);
  });

  it('is not a plan when the reply is not a snapshot, and not whole when the list is shorter than the relay count', () => {
    expect(parseProjectSnapshot({ error: 'unknown tool' })).toBeNull();
    expect(parseProjectSnapshot('text')).toBeNull();
    const short = parseProjectSnapshot(snapshot([{ key: 'G07P1C08ST1J1', state: 'write' }], { cut: { journeys: 5 } }))!;
    expect(planIsWhole(short)).toBe(false);
    expect(planIsWhole(parseProjectSnapshot(snapshot([]))!)).toBe(false);
  });

  it('is in step when every journey is here in the same state', () => {
    const plan = parseProjectSnapshot(snapshot([{ key: 'G07P1C08ST1J1', state: 'write' }, { key: 'G07P1C08ST1J2', state: 'done' }]))!;
    const c = planCheck(plan, [{ key: 'G07P1C08ST1J1', state: 'write' }, { key: 'g07p1c08st1j2', state: 'done' }]);
    expect(c.ok).toBe(true);
    expect(planCheckLine(c)).toBe('2 on the relay · 2 here · in step');
  });

  it('names what is not here, what is not on the relay and what is in a different step', () => {
    const plan = parseProjectSnapshot(snapshot([{ key: 'G07P1C08ST1J1', state: 'todo' }, { key: 'G07P1C08ST1J2', state: 'write' }]))!;
    const c = planCheck(plan, [{ key: 'G07P1C08ST1J1', state: 'build' }, { key: 'G07P1C08ST1J9', state: 'write' }]);
    expect(c.ok).toBe(false);
    expect(c.missing).toEqual(['G07P1C08ST1J2']);
    expect(c.extra).toEqual(['G07P1C08ST1J9']);
    expect(c.differ).toEqual([{ key: 'G07P1C08ST1J1', relay: 'todo', here: 'build' }]);
    expect(c.relay.byState.todo).toBe(1);
    expect(c.here.byState.build).toBe(1);
    expect(planCheckLine(c)).toBe('2 on the relay · 2 here · 1 not here · 1 not on the relay · 1 in a different step');
  });
});

describe('a journey the relay removed', () => {
  const row = (over: Partial<Parameters<typeof relayRemovedJourneys>[0][number]>) => ({ key: 'G07P1C08ST1J2', archived: false, cut: true, inPlan: false as boolean | null, ...over });

  it('is removed here at any stage when the relay state row says it is cut', () => {
    expect(relayRemovedJourneys([row({}), row({ key: 'G07P1C08ST3J2' })])).toEqual(['G07P1C08ST1J2', 'G07P1C08ST3J2']);
    expect(relayRemovedJourneys([row({ inPlan: null })])).toEqual(['G07P1C08ST1J2']);
  });

  it('stays when the relay did not cut it, when the plan still lists it, or when it is archived already', () => {
    expect(relayRemovedJourneys([row({ cut: false }), row({ inPlan: true }), row({ archived: true }), row({ key: 'APK-1' })])).toEqual([]);
  });

  it('comes back as it was when the relay carries on, and as new when the relay starts it again', () => {
    const base = { archivedByCut: true, inCut: true as boolean | null, allocated: true, inPlan: true as boolean | null };
    expect(relayCameBack({ ...base, state: 'build' })).toBe('continue');
    expect(relayCameBack({ ...base, state: 'todo' })).toBe('new');
    expect(relayCameBack({ ...base, state: 'write', inPlan: null })).toBe('continue');
    // No state row: an allocation brings it back (as before).
    expect(relayCameBack({ ...base, state: null, inCut: null, inPlan: null })).toBe('continue');
  });

  it('stays archived when it was deleted by a person, is still cut, or the plan does not list it', () => {
    const base = { archivedByCut: true, state: 'write', inCut: true as boolean | null, allocated: true, inPlan: true as boolean | null };
    expect(relayCameBack({ ...base, archivedByCut: false })).toBeNull();
    expect(relayCameBack({ ...base, inCut: false })).toBeNull();
    expect(relayCameBack({ ...base, inPlan: false })).toBeNull();
    expect(relayCameBack({ ...base, inCut: null, allocated: false, inPlan: null })).toBeNull();
  });
});

describe('Not started on the relay again', () => {
  const standing = (over: Partial<RelayStanding> = {}): RelayStanding => ({ state: 'todo', stage: '0', inCut: true, at: '2026-12-10T06:49:26.700Z', stageAt: '2026-12-10T06:49:26.700Z', cutAt: null, ...over });

  it('starts the journey again here when it is further on', () => {
    expect(todoFollow({ standing: standing(), ahead: true, reviewClosed: false, lastHereAt: null })?.at.toISOString()).toBe('2026-12-10T06:49:26.700Z');
    expect(todoFollow({ standing: standing(), ahead: true, reviewClosed: false, lastHereAt: new Date('2026-12-09T10:00:00Z') })).not.toBeNull();
  });

  it('changes nothing for another state, a journey not ahead, a closed review, a cut journey, or a later change made here', () => {
    expect(todoFollow({ standing: standing({ state: 'write' }), ahead: true, reviewClosed: false, lastHereAt: null })).toBeNull();
    expect(todoFollow({ standing: standing(), ahead: false, reviewClosed: false, lastHereAt: null })).toBeNull();
    expect(todoFollow({ standing: standing(), ahead: true, reviewClosed: true, lastHereAt: null })).toBeNull();
    expect(todoFollow({ standing: standing({ inCut: false }), ahead: true, reviewClosed: false, lastHereAt: null })).toBeNull();
    expect(todoFollow({ standing: standing(), ahead: true, reviewClosed: false, lastHereAt: new Date('2026-12-10T08:00:00Z') })).toBeNull();
    expect(todoFollow({ standing: null, ahead: true, reviewClosed: false, lastHereAt: null })).toBeNull();
  });
});
