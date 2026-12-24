import { describe, expect, it } from 'vitest';
import type { Capability } from '@/lib/access-core';
import { actsInFlow, flowOfStatus, flowStatuses, flowsShownTo, flowTally, pickedSteps, shownSteps, stepOf } from '@/lib/flows';
import { itemsWhere } from '@/lib/items-where';
import { applyStageConfig } from '@/lib/stages';
import { journeyApplet } from '@/modules/journey-applet/definition';
import { getModule } from '@/modules/registry';

const mod = getModule('journey-applet')!;
const flows = mod.flows!;
const [relay, dashboard] = flows;
const at = (status: string, creationStage?: string) => stepOf(flows, { status, data: creationStage ? { creationStage } : {} })?.step.key;

describe("Journey's two flows", () => {
  it('the relay flow runs from not started to ready from content, in the relay\'s own states', () => {
    expect(relay.key).toBe('relay');
    expect(relay.steps.map(s => s.key)).toEqual(['todo', 'write', 'build', 'shipped', 'review', 'fix', 'ready']);
    expect(relay.steps.map(s => s.label)).toEqual(['Not started', 'Spine and script', 'Build', 'Shipped', 'Up for review', 'In corrections', 'Ready from content']);
    expect(flowStatuses(relay)).toEqual(['allocated', 'creating', 'ready_for_review', 'review_in_progress', 'correction_verification', 'changes_asked', 'closed']);
  });

  it('the dashboard flow runs from design standardization to done, one step per stage', () => {
    expect(dashboard.key).toBe('dashboard');
    expect(dashboard.steps.map(s => s.key)).toEqual(['design_standardization', 'last_look', 'design_check', 'design_changes_asked', 'video_replacement', 'uat_to_prod', 'published_prod', 'user_testing_qa', 'done']);
    expect(dashboard.steps.map(s => s.label)).toEqual(dashboard.steps.map(s => mod.statuses.find(x => x.key === s.key)!.label));
  });

  it('every stage is in exactly one flow', () => {
    for (const s of mod.statuses) expect(flows.filter(f => flowStatuses(f).includes(s.key)).length, s.key).toBe(1);
    expect(flowOfStatus(flows, 'closed')?.key).toBe('relay');
    expect(flowOfStatus(flows, 'design_standardization')?.key).toBe('dashboard');
    expect(flowOfStatus(flows, 'nope')).toBeNull();
  });

  it('a journey in creation is at the step of its Creation stage, as the relay counts it', () => {
    expect(at('allocated')).toBe('todo');
    expect(at('creating', '3a · Spine')).toBe('write');
    expect(at('creating', '3b · Script')).toBe('write');
    expect(at('creating')).toBe('write');
    expect(at('creating', 'Not started')).toBe('write'); // the list's own word for no stage
    expect(at('creating', '4 · Build')).toBe('build');
    expect(at('creating', '5 · Ship')).toBe('shipped');
    expect(at('creating', 'Published')).toBe('shipped');
    expect(at('ready_for_review', '4 · Build')).toBe('review');
    expect(at('correction_verification')).toBe('review');
    expect(at('changes_asked')).toBe('fix');
    expect(at('closed')).toBe('ready');
    expect(at('last_look', 'Published')).toBe('last_look');
    expect(at('done')).toBe('done');
    expect(stepOf(flows, { status: 'nope' })).toBeNull();
  });

  it('the counts of the steps add up to the flow, and the flows to the total', () => {
    const items = [
      { status: 'allocated', data: {} },
      { status: 'creating', data: { creationStage: '3a · Spine' } },
      { status: 'creating', data: { creationStage: '4 · Build' } },
      { status: 'creating', data: {} },
      { status: 'changes_asked', data: {} },
      { status: 'design_standardization', data: {} },
      { status: 'design_standardization', data: {} },
      { status: 'last_look', data: {} },
      { status: 'creating' }, // a light row, with no data: still counted in its flow
    ];
    const [r, d] = flowTally(flows, items);
    expect(r.total).toBe(6);
    expect(d.total).toBe(3);
    expect(Object.fromEntries(r.steps.map(s => [s.step.key, s.count]))).toEqual({ todo: 1, write: 3, build: 1, shipped: 0, review: 0, fix: 1, ready: 0 });
    expect(d.steps.find(s => s.step.key === 'design_standardization')?.count).toBe(2);
  });

  it('Ready from content is a step journeys pass at once: its card shows only while a journey is there', () => {
    expect(relay.steps.filter(s => s.passing).map(s => s.key)).toEqual(['ready']);
    expect(dashboard.steps.some(s => s.passing)).toBe(false);
    const cards = (items: { status: string }[]) => shownSteps(flowTally(flows, items)[0].steps).map(s => s.step.key);
    expect(cards([{ status: 'creating' }])).toEqual(['todo', 'write', 'build', 'shipped', 'review', 'fix']);
    expect(cards([{ status: 'closed' }])).toEqual(['todo', 'write', 'build', 'shipped', 'review', 'fix', 'ready']);
    // It is still a step of the flow: a journey there is counted, and the list can filter on it.
    expect(flowTally(flows, [{ status: 'closed' }])[0].total).toBe(1);
    expect(pickedSteps(flows, 'ready')).toHaveLength(1);
  });

  it('a developer has no relay cards; every other role keeps both flows (11 Dec 2026)', () => {
    const caps = (...c: Capability[]) => new Set<Capability>(c);
    const shown = (who: { seesAll: boolean; capabilities: ReadonlySet<Capability> }, items: { status: string }[] = []) => flowsShownTo(flowTally(flows, items), mod.transitions, who).map(f => f.flow.key);
    // The Developer role: own data, no capability. Its journeys reach it when the review is closed.
    expect(shown({ seesAll: false, capabilities: caps() }, [{ status: 'design_standardization' }])).toEqual(['dashboard']);
    expect(shown({ seesAll: false, capabilities: caps() })).toEqual(['dashboard']);
    // A journey of theirs that QA sent back to its creator is in corrections: the relay cards come back with it.
    expect(shown({ seesAll: false, capabilities: caps() }, [{ status: 'changes_asked' }, { status: 'last_look' }])).toEqual(['relay', 'dashboard']);
    // Creator, reviewer and steward act in the relay flow, with own data too.
    for (const c of ['work', 'review', 'assign'] as const) expect(shown({ seesAll: false, capabilities: caps(c) }), c).toEqual(['relay', 'dashboard']);
    // A person who sees everything (QA, program manager, admin) sees every flow.
    expect(shown({ seesAll: true, capabilities: caps() })).toEqual(['relay', 'dashboard']);
    expect(shown({ seesAll: true, capabilities: caps('qa') })).toEqual(['relay', 'dashboard']);
    expect(actsInFlow(relay, mod.transitions, caps('qa'))).toBe(false);
    expect(actsInFlow(dashboard, mod.transitions, caps('qa'))).toBe(true);
    expect(actsInFlow(dashboard, mod.transitions, caps())).toBe(true);
  });

  it('a stage an admin adds falls in the flow it sits in; a skipped stage of the dashboard flow has no step', () => {
    const changed = applyStageConfig(journeyApplet, [
      { key: 'qa_check', custom: true, label: 'QA check', position: 25, state: 'active' },
      { key: 'copy_edit', custom: true, label: 'Copy edit', position: 105, state: 'active' },
      { key: 'video_replacement', state: 'skipped' },
    ] as never);
    const [r, d] = changed.flows!;
    expect(r.steps.find(s => s.key === 'build')?.statuses).toEqual(['creating', 'qa_check']);
    expect(d.steps.map(s => s.key)).toEqual(['design_standardization', 'last_look', 'design_check', 'design_changes_asked', 'copy_edit', 'uat_to_prod', 'published_prod', 'user_testing_qa', 'done']);
  });
});

describe('the list filters by flow and by step', () => {
  const where = (f: Record<string, string>) => JSON.stringify(itemsWhere(mod, f, 'u1'));
  it('flow: the stages of the flow', () => {
    expect(itemsWhere(mod, { flow: 'dashboard' }, 'u1')).toEqual({ AND: [{ status: { in: flowStatuses(dashboard) } }] });
    expect(itemsWhere(mod, { flow: 'relay,dashboard' }, 'u1')).toEqual({ AND: [{ status: { in: [...flowStatuses(relay), ...flowStatuses(dashboard)] } }] });
    expect(itemsWhere(mod, { flow: 'nope' }, 'u1')).toEqual({ AND: [{ status: { in: [] } }] });
  });
  it('step: its stages, and its Creation stages where it has them', () => {
    expect(itemsWhere(mod, { step: 'fix' }, 'u1')).toEqual({ AND: [{ OR: [{ status: { in: ['changes_asked'] } }] }] });
    expect(itemsWhere(mod, { step: 'build' }, 'u1')).toEqual({ AND: [{ OR: [{ status: { in: ['creating'] }, OR: [{ data: { path: ['creationStage'], equals: '4 · Build' } }] }] }] });
    // Spine and script also takes a journey in creation with no stage yet.
    expect(where({ step: 'write' })).toContain('3b · Script');
    expect((itemsWhere(mod, { step: 'write' }, 'u1') as { AND: { OR: { OR: unknown[] }[] }[] }).AND[0].OR[0].OR).toHaveLength(4);
    expect(pickedSteps(flows, 'build,last_look').map(s => s.key)).toEqual(['build', 'last_look']);
    expect(itemsWhere(mod, { step: 'nope' }, 'u1')).toEqual({ AND: [{ id: '__none__' }] });
  });
});
