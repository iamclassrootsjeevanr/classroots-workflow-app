/**
 * The relay's project plan: every journey in the cut that stands, with the state the relay gives it. It is what the relay's
 * `/journeys/project` page draws (`project_snapshot`, see the relay's docs/DASHBOARD-SYNC.md). The relay is the authority for which
 * journeys exist and where each stands before the review is closed; the dashboard follows it and checks its own numbers against
 * it in every sync. Pure (no DB).
 */
import { journeyKeyOf } from './journey';

/** The relay's journey states, in its order. `done` is "ready from content". */
export const RELAY_STATES = ['todo', 'write', 'build', 'shipped', 'review', 'fix', 'done'] as const;
export const RELAY_STATE_LABEL: Record<string, string> = { todo: 'Not started', write: 'Spine and script', build: 'Build', shipped: 'Shipped', review: 'Up for review', fix: 'In corrections', done: 'Ready from content' };

export type PlanJourney = { key: string; state: string; stage: string | null; name: string | null; owner: string | null };
export type RelayPlan = {
  /** When the relay read it. */
  at: string | null;
  journeys: PlanJourney[];
  /** The relay's own count of journeys per state (the page's step 4), and of journeys cut and allocated. */
  status: Record<string, number>;
  cut: number | null;
  allocated: number | null;
  waiting: number | null;
};

const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The plan in a `project_snapshot` reply; null when the reply is not one (an older relay, an error text). */
export function parseProjectSnapshot(reply: unknown): RelayPlan | null {
  const top = rec(reply);
  if (!top || !Array.isArray(top.chapters)) return null;
  const steps = rec(top.steps);
  const journeys: PlanJourney[] = [];
  for (const c of top.chapters) {
    for (const s of (rec(c)?.subtopics as unknown[] | undefined) ?? []) {
      for (const j of (rec(s)?.journeys as unknown[] | undefined) ?? []) {
        const row = rec(j);
        const key = row ? journeyKeyOf(String(row.key ?? '')) : null;
        const state = row ? str(row.state) : null;
        if (!row || !key || !state) continue;
        journeys.push({ key, state, stage: str(row.stage), name: str(row.name), owner: str(row.owner)?.toLowerCase() ?? null });
      }
    }
  }
  const status: Record<string, number> = {};
  for (const [k, v] of Object.entries(rec(steps?.status) ?? {})) if (num(v) != null) status[k] = num(v)!;
  return { at: str(top.now), journeys, status, cut: num(rec(steps?.cut)?.journeys), allocated: num(rec(steps?.alloc)?.journeys), waiting: num(rec(steps?.alloc)?.waiting) };
}

export type PlanCheck = {
  /** The relay's numbers: journeys in the plan, and per state. */
  relay: { total: number; byState: Record<string, number> };
  /** The dashboard's numbers for the same states (open journeys). */
  here: { total: number; byState: Record<string, number> };
  /** In the relay's plan, no open journey here. */
  missing: string[];
  /** Open here, not in the relay's plan. */
  extra: string[];
  /** In both, in a different state. */
  differ: { key: string; relay: string; here: string }[];
  /** The relay's own totals do not add up to its journey list (the reply was cut short): nothing is decided from such a plan. */
  whole: boolean;
  ok: boolean;
};

/**
 * The dashboard's journeys against the relay's plan. `here` gives each open journey's state in the relay's words (its relay-flow
 * step; `done` once it is past the review).
 */
export function planCheck(plan: RelayPlan, here: readonly { key: string; state: string | null }[]): PlanCheck {
  const tally = (rows: readonly { state: string | null }[]) => {
    const out: Record<string, number> = Object.fromEntries(RELAY_STATES.map(s => [s, 0]));
    for (const r of rows) if (r.state) out[r.state] = (out[r.state] ?? 0) + 1;
    return out;
  };
  const relayBy = new Map(plan.journeys.map(j => [j.key.toUpperCase(), j]));
  const hereBy = new Map(here.map(j => [j.key.toUpperCase(), j]));
  const missing = plan.journeys.filter(j => !hereBy.has(j.key.toUpperCase())).map(j => j.key).sort();
  const extra = here.filter(j => !relayBy.has(j.key.toUpperCase())).map(j => j.key).sort();
  const differ = plan.journeys
    .flatMap(j => {
      const h = hereBy.get(j.key.toUpperCase());
      return h && h.state !== j.state ? [{ key: j.key, relay: j.state, here: h.state ?? '?' }] : [];
    })
    .sort((a, b) => a.key.localeCompare(b.key));
  const byState = tally(plan.journeys);
  const whole = planIsWhole(plan);
  return { relay: { total: plan.journeys.length, byState }, here: { total: here.length, byState: tally(here) }, missing, extra, differ, whole, ok: whole && !missing.length && !extra.length && !differ.length };
}

/** True when the plan's journey list agrees with the relay's own totals: a reply cut short never removes or makes a journey. */
export function planIsWhole(plan: RelayPlan): boolean {
  if (!plan.journeys.length) return false;
  if (plan.cut != null && plan.cut !== plan.journeys.length) return false;
  const counted = Object.values(plan.status).reduce((n, v) => n + v, 0);
  return !Object.keys(plan.status).length || counted === plan.journeys.length;
}

/** One line for a person: "125 on the relay · 125 here · in step", or what differs. */
export function planCheckLine(c: PlanCheck): string {
  const head = `${c.relay.total} on the relay · ${c.here.total} here`;
  if (!c.whole) return `${head} · the relay's project numbers could not be read whole`;
  if (c.ok) return `${head} · in step`;
  const parts = [c.missing.length ? `${c.missing.length} not here` : null, c.extra.length ? `${c.extra.length} not on the relay` : null, c.differ.length ? `${c.differ.length} in a different step` : null].filter(Boolean);
  return `${head} · ${parts.join(' · ')}`;
}
