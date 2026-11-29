export const DEFAULT_SELECTION_MS = 120_000;

export function normalizeRange(range) {
  return {
    startMs: range.startMs ?? range.start_ms ?? 0,
    endMs: range.endMs ?? range.end_ms ?? 0,
  };
}

export function defaultSelection(durationMs) {
  if (!durationMs) return { startMs: 0, endMs: 0 };
  return { startMs: 0, endMs: Math.min(durationMs, DEFAULT_SELECTION_MS) };
}

export function mergeRanges(ranges) {
  const sorted = ranges
    .map(normalizeRange)
    .filter((range) => range.endMs > range.startMs)
    .sort((a, b) => a.startMs - b.startMs);
  if (!sorted.length) return [];
  const out = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const last = out[out.length - 1];
    if (cur.startMs <= last.endMs + 1) last.endMs = Math.max(last.endMs, cur.endMs);
    else out.push({ ...cur });
  }
  return out;
}

export function subtractRanges(selection, covered) {
  const sel = normalizeRange(selection);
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
    parts = next.filter((part) => part.endMs - part.startMs >= 50);
  }
  return parts;
}
