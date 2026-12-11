/**
 * Flows: runs of steps a work type's items go through, each run done in one place. Journey has two: the relay's (creation and
 * review, from not started to ready from content) and the dashboard's (design standardization to done). The Overview shows one
 * row of cards per flow, and the list filters by flow (`?flow=`) and by step (`?step=`). Pure (no DB): the list's database filter
 * is in `items-where.ts`.
 */
import type { Capability } from './access-core';
import type { Actor, FlowDef, FlowStep, Transition } from '@/modules/types';
import { inList } from './items-url';

type Row = { status: string; data?: Record<string, unknown> | null };

/** Every stage of a flow. */
export const flowStatuses = (flow: FlowDef): string[] => [...new Set(flow.steps.flatMap(s => s.statuses))];

/** The flow a stage belongs to. */
export const flowOfStatus = (flows: readonly FlowDef[], status: string): FlowDef | null => flows.find(f => f.steps.some(s => s.statuses.includes(status))) ?? null;

/** The values of a field that the steps of a flow name: any other value counts as not set. */
const namedValues = (flow: FlowDef, field: string) => new Set(flow.steps.flatMap(s => (s.where?.field === field ? s.where.in : [])));

/** The step an item is at, with its flow. Every item of a stage in a flow is at exactly one step. */
export function stepOf(flows: readonly FlowDef[], item: Row): { flow: FlowDef; step: FlowStep } | null {
  for (const flow of flows) {
    const at = flow.steps.filter(s => s.statuses.includes(item.status));
    if (!at.length) continue;
    let rest: FlowStep | null = null;
    for (const step of at) {
      if (!step.where) return { flow, step };
      const value = item.data?.[step.where.field];
      if (typeof value === 'string' && step.where.in.includes(value)) return { flow, step };
      if (step.where.orNotSet && !(typeof value === 'string' && namedValues(flow, step.where.field).has(value))) rest ??= step;
    }
    return { flow, step: rest ?? at[0] };
  }
  return null;
}

export type FlowTally = { flow: FlowDef; total: number; steps: { step: FlowStep; count: number }[] };

/** How many items are in each flow and at each of its steps. */
export function flowTally(flows: readonly FlowDef[], items: readonly Row[]): FlowTally[] {
  const counts = new Map<FlowStep, number>();
  for (const item of items) {
    const at = stepOf(flows, item);
    if (at) counts.set(at.step, (counts.get(at.step) ?? 0) + 1);
  }
  return flows.map(flow => {
    const steps = flow.steps.map(step => ({ step, count: counts.get(step) ?? 0 }));
    return { flow, total: steps.reduce((n, s) => n + s.count, 0), steps };
  });
}

/** The steps to show as cards or columns: a step items only pass through shows while an item is there. */
export const shownSteps = <T extends { step: FlowStep; count: number }>(steps: readonly T[]): T[] => steps.filter(s => !s.step.passing || s.count > 0);

/** What a move by the item's creator, reviewer or developer needs from a role: a capability, or nothing but being that person (the developer). */
const SLOT_NEEDS: Partial<Record<Actor, Capability | null>> = { ASSIGNEE: 'work', OWNER: 'review', DEVELOPER: null };

/** True when a role with these capabilities can make a move from a stage of this flow. */
export function actsInFlow(flow: FlowDef, transitions: readonly Pick<Transition, 'from' | 'by'>[], capabilities: ReadonlySet<Capability>): boolean {
  const from = new Set(flowStatuses(flow));
  const can = (a: Actor) => (a in SLOT_NEEDS ? SLOT_NEEDS[a] == null || capabilities.has(SLOT_NEEDS[a]!) : capabilities.has(a as Capability));
  return transitions.some(t => from.has(t.from) && t.by.some(can));
}

/**
 * The flows a person sees cards for (Jeevan, 11 Dec 2026: a developer comes after the review and does not need the relay cards).
 * A person who sees everything sees every flow. A person with own data sees the flows their roles act in, and any flow that
 * holds an item of theirs (a journey of a developer that QA sent back to its creator is in corrections: it is not hidden).
 */
export function flowsShownTo<T extends { flow: FlowDef; total: number }>(tallies: readonly T[], transitions: readonly Pick<Transition, 'from' | 'by'>[], who: { seesAll: boolean; capabilities: ReadonlySet<Capability> }): T[] {
  if (who.seesAll) return [...tallies];
  return tallies.filter(f => f.total > 0 || actsInFlow(f.flow, transitions, who.capabilities));
}

/** The flows a `?flow=` value names (a comma list). */
export const pickedFlows = (flows: readonly FlowDef[], value: string | undefined): FlowDef[] => (value ? flows.filter(f => inList(f.key, value)) : []);

/** The steps a `?step=` value names (a comma list). */
export const pickedSteps = (flows: readonly FlowDef[], value: string | undefined): FlowStep[] => (value ? flows.flatMap(f => f.steps).filter(s => inList(s.key, value)) : []);
