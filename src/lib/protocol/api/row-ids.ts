/**
 * Row ids for a list whose source ids can repeat (one command can log several rows for the same player,
 * e.g. claim-all across rounds): the first keeps its id, repeats get a suffix that no other row uses.
 * React keys stay unique for any input (B20).
 */
export function uniqueIds(ids: readonly string[]): string[] {
  const used = new Set(ids);
  const seen = new Set<string>();
  return ids.map((id) => {
    if (!seen.has(id)) {
      seen.add(id);
      return id;
    }
    let n = 1;
    while (used.has(`${id}-${n}`)) n++;
    const out = `${id}-${n}`;
    used.add(out);
    return out;
  });
}
