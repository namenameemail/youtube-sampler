export const DEFAULT_SELECTION_MS = 120_000;

export function defaultSelection(durationMs) {
  if (!durationMs) return { startMs: 0, endMs: 0 };
  return { startMs: 0, endMs: Math.min(durationMs, DEFAULT_SELECTION_MS) };
}

export function mergeRanges(ranges) {
  if (!ranges.length) return [];
  const sorted = [...ranges]
    .map((r) => ({ startMs: r.startMs, endMs: r.endMs }))
    .filter((r) => r.endMs > r.startMs)
    .sort((a, b) => a.startMs - b.startMs);
  const out = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const last = out[out.length - 1];
    if (cur.startMs <= last.endMs + 1) {
      last.endMs = Math.max(last.endMs, cur.endMs);
    } else {
      out.push({ ...cur });
    }
  }
  return out;
}

export function subtractRanges(selection, covered) {
  const sel = { startMs: selection.startMs, endMs: selection.endMs };
  if (sel.endMs <= sel.startMs) return [];
  let parts = [sel];
  for (const cov of mergeRanges(covered)) {
    const next = [];
    for (const part of parts) {
      if (cov.endMs <= part.startMs || cov.startMs >= part.endMs) {
        next.push(part);
        continue;
      }
      if (cov.startMs > part.startMs) {
        next.push({ startMs: part.startMs, endMs: Math.min(cov.startMs, part.endMs) });
      }
      if (cov.endMs < part.endMs) {
        next.push({ startMs: Math.max(cov.endMs, part.startMs), endMs: part.endMs });
      }
    }
    parts = next.filter((p) => p.endMs - p.startMs >= 50);
  }
  return parts;
}
