import { describe, expect, it } from 'vitest';
import { stepOf } from '@/lib/flows';
import { buildBoard, columnTotals, daysSince, gradeLabel, STAGE_MARK, toneOf, type BoardColumn, type BoardInput } from '@/lib/relay-board';
import { getModule } from '@/modules/registry';

const now = new Date('2026-11-16T12:00:00Z');
const ago = (d: number) => new Date(now.getTime() - d * 86_400_000);
const flow = getModule('journey-applet')!.flows!.find(f => f.key === 'relay')!;
const columns: BoardColumn[] = flow.steps.map(s => ({ key: s.key, label: s.label }));
/** The column the board gives a journey: its step of the relay flow, as the loader works it out. */
const columnOf = (status: string, creationStage?: string) => stepOf([flow], { status, data: { creationStage } })?.step.key ?? null;
const j = (over: Partial<BoardInput>): BoardInput => ({ id: over.key ?? 'x', key: 'G06C07ST1J1', personId: 'u1', personName: 'Animesh', column: 'todo', since: null, ...over });

describe('relay board', () => {
  it('has one column per step of the relay flow, not started to ready from content', () => {
    expect(columns.map(c => c.label)).toEqual(['Not started', 'Spine and script', 'Build', 'Shipped', 'Up for review', 'In corrections', 'Ready from content']);
  });

  it('places journeys in columns by their step; a journey in the dashboard flow is not on the board', () => {
    expect(columnOf('allocated')).toBe('todo');
    expect(columnOf('creating', '3a · Spine')).toBe('write');
    expect(columnOf('creating', '4 · Build')).toBe('build');
    expect(columnOf('creating', '5 · Ship')).toBe('shipped');
    expect(columnOf('ready_for_review', '5 · Ship')).toBe('review');
    expect(columnOf('correction_verification', '5 · Ship')).toBe('review');
    expect(columnOf('changes_asked', '5 · Ship')).toBe('fix');
    expect(columnOf('closed', 'Published')).toBe('ready');
    expect(columnOf('design_standardization', 'Published')).toBeNull();
    expect(columnOf('done', 'Published')).toBeNull();
  });

  it('counts whole days and tones by age', () => {
    expect(daysSince(ago(3.9), now)).toBe(3);
    expect(daysSince(ago(-1), now)).toBe(0);
    expect(daysSince(null, now)).toBeNull();
    expect([toneOf(1), toneOf(3), toneOf(5), toneOf(null)]).toEqual(['fresh', 'mid', 'old', 'none']);
  });

  it('groups not-started journeys by grade and sorts chips oldest first', () => {
    const rows = buildBoard(
      [
        j({ key: 'G07P1C03ST1J1' }),
        j({ key: 'G07P1C03ST1J2' }),
        j({ key: 'G06C07ST1J1' }),
        j({ key: 'G06C07ST2J1', column: 'build', since: ago(1) }),
        j({ key: 'G06C07ST2J2', column: 'build', since: ago(7) }),
        j({ key: 'G06C07ST3J1', column: 'fix', since: ago(3) }),
        j({ key: 'G06C07ST4J1', column: null }),
        j({ key: 'G04C05ST1J1', personId: null, personName: null, column: 'write', mark: STAGE_MARK['3a · Spine'], since: ago(2) }),
      ],
      columns,
      now,
    );
    expect(rows.map(r => r.name)).toEqual(['Animesh', 'Unassigned']);
    const a = rows[0]!;
    expect(a.total).toBe(6);
    expect(a.cells.todo.groups).toEqual([{ label: 'G6', count: 1 }, { label: 'G7', count: 2 }]);
    expect(a.cells.build.chips.map(c => [c.key, c.days, c.tone])).toEqual([['G06C07ST2J2', 7, 'old'], ['G06C07ST2J1', 1, 'fresh']]);
    expect(a.cells.fix.chips[0]).toMatchObject({ key: 'G06C07ST3J1', mark: null, tone: 'mid' });
    expect(rows[1]!.cells.write.chips[0]).toMatchObject({ mark: '3a' });
    expect(columnTotals(rows, columns)).toEqual({ todo: 3, write: 1, build: 2, shipped: 0, review: 0, fix: 1, ready: 0 });
  });

  it('labels grades', () => {
    expect(gradeLabel('G07P1C03ST1J1')).toBe('G7');
    expect(gradeLabel('G10C01ST1J1')).toBe('G10');
    expect(gradeLabel('weird')).toBe('Other');
  });
});
