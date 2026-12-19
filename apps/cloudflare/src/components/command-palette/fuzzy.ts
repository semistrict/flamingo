import { GROUP_ORDER, type CommandGroup, type PaletteItem, type PaletteSection } from "./types";

/** Lightweight fuzzy scorer: exact/prefix > word boundary > substring > ordered subsequence. */
export function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = target.toLowerCase();
  if (t === q) return 120;
  if (t.startsWith(q)) return 100;
  const subIdx = t.indexOf(q);
  if (subIdx >= 0) {
    const prev = t[subIdx - 1];
    const atBoundary = prev === " " || prev === "-" || prev === "_" || prev === "/";
    return (atBoundary ? 85 : 70) - Math.min(subIdx, 25) * 0.5;
  }
  let qi = 0;
  let streak = 0;
  let score = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
      streak++;
      score += 4 + streak * 2;
    } else {
      streak = 0;
    }
  }
  return qi === q.length ? score : 0;
}

export function filterPaletteItems(allItems: PaletteItem[], query: string): PaletteItem[] {
  const trimmed = query.trim();
  if (!trimmed) {
    // Show up to 6 top databases first when query is empty, plus all views/settings/actions.
    const topDbs = allItems.filter((item) => item.group === "Databases").slice(0, 6);
    const rest = allItems.filter((item) => item.group !== "Databases");
    return [...topDbs, ...rest];
  }
  return allItems
    .map((item) => ({
      item,
      score: Math.max(
        fuzzyScore(trimmed, item.label) * 1.2,
        fuzzyScore(trimmed, item.keywords),
      ),
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.item);
}

export function groupPaletteItems(filteredItems: PaletteItem[]): {
  sections: PaletteSection[];
  ordered: PaletteItem[];
} {
  const map = new Map<CommandGroup, Array<{ item: PaletteItem; flatIndex: number }>>();
  for (const group of GROUP_ORDER) map.set(group, []);
  let flatIndex = 0;
  const ordered: PaletteItem[] = [];
  for (const group of GROUP_ORDER) {
    for (const item of filteredItems) {
      if (item.group === group) {
        map.get(group)!.push({ item, flatIndex });
        ordered.push(item);
        flatIndex++;
      }
    }
  }
  return {
    sections: GROUP_ORDER.map((group) => ({ group, entries: map.get(group)! })).filter(
      (s) => s.entries.length > 0,
    ),
    ordered,
  };
}
