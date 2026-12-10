/**
 * The relay board: who holds which journey at which step of the relay flow, and how long it has sat there. Pure (no DB).
 * Rows are people; columns are the steps of the relay flow (Not started to Ready from content: `journeyFlows`), the same steps
 * as the Overview's cards, so a column's count and its card's count are the same journeys. Journeys not started are grouped by
 * grade ("G7 x3") instead of listed. A journey in the dashboard flow (design standardization and after) is not on the board.
 */
export type BoardColumn = { key: string; label: string };

/** The step whose journeys are counted per grade, not listed. */
export const GROUPED_STEP = 'todo';

/** A short mark on a chip in a step that holds two Creation stages (Spine and script): which of the two. */
export const STAGE_MARK: Record<string, string> = { '3a · Spine': '3a', '3b · Script': '3b' };

export type BoardInput = {
  id: string;
  /** Journey key, e.g. G06C07ST3J1. */
  key: string;
  personId: string | null;
  personName: string | null;
  /** The step of the relay flow the journey is at. Null = not on the board (it is in the dashboard flow). */
  column: string | null;
  /** Shown after the days on the chip ("3a"), or null. */
  mark?: string | null;
  /** When the journey entered its current state (latest relay event, else the pick-up date). */
  since: Date | null;
};

export type BoardChip = { id: string; key: string; days: number | null; tone: 'fresh' | 'mid' | 'old' | 'none'; mark: string | null };
export type BoardCell = { chips: BoardChip[]; /** Not-started journeys: count per grade, e.g. G7 x3. */ groups: { label: string; count: number }[] };
export type BoardRow = { personId: string | null; name: string; cells: Record<string, BoardCell>; total: number };

const DAY_MS = 86_400_000;
export const FRESH_DAYS = 2;
export const OLD_DAYS = 5;

/** Whole days since `since`, never negative. */
export const daysSince = (since: Date | null, now: Date): number | null => (since ? Math.max(0, Math.floor((now.getTime() - since.getTime()) / DAY_MS)) : null);

export const toneOf = (days: number | null): BoardChip['tone'] => (days == null ? 'none' : days <= FRESH_DAYS ? 'fresh' : days >= OLD_DAYS ? 'old' : 'mid');

/** "G06C07ST3J1" → "G6", "G7" for the not-started groups. */
export const gradeLabel = (key: string): string => {
  const m = /^G0?(\d+)/i.exec(key);
  return m ? `G${m[1]}` : 'Other';
};

const emptyCells = (columns: readonly BoardColumn[]): Record<string, BoardCell> => Object.fromEntries(columns.map(c => [c.key, { chips: [], groups: [] } as BoardCell]));

/** Group journeys into one row per person, oldest chip first in each cell. People sort by name; nobody-assigned goes last. */
export function buildBoard(inputs: BoardInput[], columns: readonly BoardColumn[], now: Date): BoardRow[] {
  const rows = new Map<string, BoardRow>();
  for (const i of inputs) {
    if (!i.column || !columns.some(c => c.key === i.column)) continue;
    const id = i.personId ?? '';
    const row = rows.get(id) ?? { personId: i.personId, name: i.personName ?? 'Unassigned', cells: emptyCells(columns), total: 0 };
    rows.set(id, row);
    row.total++;
    const cell = row.cells[i.column];
    if (i.column === GROUPED_STEP) {
      const label = gradeLabel(i.key);
      const g = cell.groups.find(x => x.label === label);
      if (g) g.count++;
      else cell.groups.push({ label, count: 1 });
      continue;
    }
    const days = daysSince(i.since, now);
    cell.chips.push({ id: i.id, key: i.key, days, tone: toneOf(days), mark: i.mark ?? null });
  }
  for (const r of rows.values()) {
    for (const c of Object.values(r.cells)) {
      c.chips.sort((a, b) => (b.days ?? -1) - (a.days ?? -1) || a.key.localeCompare(b.key));
      c.groups.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
    }
  }
  return [...rows.values()].sort((a, b) => Number(a.personId === null) - Number(b.personId === null) || a.name.localeCompare(b.name));
}

/** Journeys per column across all rows, for the column headers. */
export function columnTotals(rows: BoardRow[], columns: readonly BoardColumn[]): Record<string, number> {
  const t: Record<string, number> = Object.fromEntries(columns.map(c => [c.key, 0]));
  for (const r of rows) for (const c of columns) t[c.key] += r.cells[c.key].chips.length + r.cells[c.key].groups.reduce((n, g) => n + g.count, 0);
  return t;
}
