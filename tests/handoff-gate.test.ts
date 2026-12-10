import { describe, expect, it } from 'vitest';
import type { Capability } from '@/lib/access-core';
import { applyStageConfig } from '@/lib/stages';
import { allowedTransitions, canTransition, jumpsHandoff, transitionFor } from '@/lib/workflow';
import { journeyApplet } from '@/modules/journey-applet/definition';
import { getModule } from '@/modules/registry';

const mod = getModule('journey-applet')!;
const apk = getModule('apk-testing')!;
const admin = { isAdmin: true, capabilities: new Set<Capability>(), isAssignee: false, canEdit: true };
const RELAY = ['allocated', 'creating', 'ready_for_review', 'review_in_progress', 'changes_asked', 'correction_verification'];
const DASHBOARD = ['design_standardization', 'last_look', 'design_check', 'video_replacement', 'uat_to_prod', 'published_prod', 'user_testing_qa', 'done'];

describe('the hand-off gate: a journey enters the dashboard flow only when it is ready from content (review closed)', () => {
  it('no move jumps from the relay flow over Closed into the dashboard flow', () => {
    for (const from of RELAY) for (const to of DASHBOARD) expect(jumpsHandoff(mod, from, to), `${from} → ${to}`).toBe(true);
    for (const to of DASHBOARD) expect(jumpsHandoff(mod, 'closed', to), `closed → ${to}`).toBe(false);
    for (const from of DASHBOARD) for (const to of [...DASHBOARD, ...RELAY, 'closed']) expect(jumpsHandoff(mod, from, to), `${from} → ${to}`).toBe(false);
    for (const from of RELAY) for (const to of [...RELAY, 'closed']) expect(jumpsHandoff(mod, from, to), `${from} → ${to}`).toBe(false);
  });

  it('an admin is not offered a design stage for a journey still in creation or review', () => {
    for (const from of RELAY) {
      const to = allowedTransitions(mod, from, admin).map(t => t.to);
      expect(to.filter(k => DASHBOARD.includes(k)), from).toEqual([]);
      expect(to, from).toContain('closed');
      expect(canTransition(mod, from, 'design_standardization', admin), from).toBe(false);
    }
    // Inside the dashboard flow, and back from it, an admin still sets any stage.
    expect(canTransition(mod, 'design_standardization', 'uat_to_prod', admin)).toBe(true);
    expect(canTransition(mod, 'last_look', 'creating', admin)).toBe(true);
    expect(canTransition(mod, 'closed', 'last_look', admin)).toBe(true);
  });

  it("an admin's Set Closed stamps the review date, as Close review does", () => {
    expect(transitionFor(mod, 'creating', 'closed', admin)).toMatchObject({ label: 'Set Closed', stamp: ['reviewDate'] });
    expect(transitionFor(mod, 'review_in_progress', 'closed', admin)).toMatchObject({ label: 'Close review', stamp: ['reviewDate'], settles: true });
    expect(transitionFor(mod, 'creating', 'ready_for_review', admin)?.label).toBe('Submit for review');
    expect(transitionFor(mod, 'allocated', 'review_in_progress', admin)?.stamp).toBeUndefined();
  });

  it('the moves of the roles never needed the gate: the only way in is from Closed, and the QA fix loop still comes back', () => {
    for (const t of mod.transitions) expect(jumpsHandoff(mod, t.from, t.to), `${t.from} → ${t.to}`).toBe(false);
    expect(mod.transitions.some(t => t.from === 'user_testing_qa' && t.to === 'changes_asked')).toBe(true);
    expect(mod.transitions.some(t => t.from === 'correction_verification' && t.to === 'closed')).toBe(true);
  });

  it('a stage an admin adds falls on its side of the gate; a work type with no hand-off has no gate', () => {
    const changed = applyStageConfig(journeyApplet, [{ key: 'copy_edit', custom: true, label: 'Copy edit', position: 105, state: 'active' }] as never);
    expect(jumpsHandoff(changed, 'creating', 'copy_edit')).toBe(true);
    expect(jumpsHandoff(changed, 'closed', 'copy_edit')).toBe(false);
    const [a, b] = [apk.statuses[0].key, apk.statuses.at(-1)!.key];
    expect(jumpsHandoff(apk, a, b)).toBe(false);
    expect(canTransition(apk, a, b, admin)).toBe(true);
  });
});
