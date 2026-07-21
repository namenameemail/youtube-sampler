const WAVEFORM_COLOR = "#444444";
const WAVEFORM_PLAYING = "#1a1a1a";
const REGION_COLORS = [
  "rgba(80, 80, 80, 0.2)",
  "rgba(100, 100, 100, 0.2)",
  "rgba(60, 60, 60, 0.2)",
  "rgba(90, 90, 90, 0.2)",
  "rgba(70, 70, 70, 0.2)",
  "rgba(110, 110, 110, 0.2)",
];
const REGION_BORDER = "#666666";
const REGION_BORDER_ACTIVE = "#222222";
const OVERVIEW_PADDING = 2;

function dbToLinear(db) {
  return 10 ** (db / 20);
}

function setupCanvas(canvas, height = 64) {
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || canvas.parentElement?.clientWidth || 880;
  if (!canvas.clientWidth) canvas.style.width = "100%";
  canvas.style.height = `${height}px`;
  canvas.width = Math.floor(width * dpr);
  canvas.height = Math.floor(height * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, width, height };
}

export function positionAtClientX(canvas, durationMs, clientX) {
  if (!durationMs) return 0;
  const rect = canvas.getBoundingClientRect();
  const innerW = rect.width - OVERVIEW_PADDING * 2;
  const x = clientX - rect.left - OVERVIEW_PADDING;
  const ratio = Math.max(0, Math.min(1, x / innerW));
  return Math.round(ratio * durationMs);
}

export function drawWaveform(canvas, peaks, options = {}) {
  const color = options.color ?? WAVEFORM_COLOR;
  const padding = options.padding ?? 2;
  const { ctx, width, height } = setupCanvas(canvas, options.height ?? 64);

  ctx.clearRect(0, 0, width, height);

  if (!peaks?.length) {
    ctx.fillStyle = "#444";
    ctx.font = "12px system-ui";
    ctx.fillText("нет данных", padding, height / 2);
    return;
  }

  const mid = height / 2;
  const barW = (width - padding * 2) / peaks.length;

  ctx.fillStyle = color;
  for (let i = 0; i < peaks.length; i++) {
    const amp = Math.min(1, Math.max(0, peaks[i]));
    const barH = amp * (height - padding * 2);
    const x = padding + i * barW;
    ctx.fillRect(x, mid - barH / 2, Math.max(1, barW - 0.5), barH);
  }
}

export function drawOverviewWaveform(canvas, peaks, durationMs, segments = [], options = {}) {
  const padding = options.padding ?? OVERVIEW_PADDING;
  const activeIndex = options.activeIndex ?? null;
  const playheadMs = options.playheadMs ?? null;
  const { ctx, width, height } = setupCanvas(canvas, options.height ?? 120);

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#b8b8b8";
  ctx.fillRect(0, 0, width, height);

  if (!peaks?.length || !durationMs) {
    ctx.fillStyle = "#888";
    ctx.font = "12px system-ui";
    ctx.fillText("нет данных", padding, height / 2);
    return;
  }

  const mid = height / 2;
  const innerW = width - padding * 2;
  const innerH = height - padding * 2;
  const barW = innerW / peaks.length;

  if (options.silenceDb != null) {
    const bandH = Math.max(1, dbToLinear(options.silenceDb) * innerH);
    const y0 = mid - bandH / 2;
    ctx.fillStyle = "rgba(180, 50, 50, 0.18)";
    ctx.fillRect(padding, y0, innerW, bandH);
    ctx.strokeStyle = "rgba(180, 50, 50, 0.55)";
    ctx.lineWidth = 1;
    ctx.strokeRect(padding + 0.5, y0 + 0.5, innerW - 1, bandH - 1);
  }

  ctx.fillStyle = "#888888";
  for (let i = 0; i < peaks.length; i++) {
    const amp = Math.min(1, Math.max(0, peaks[i]));
    const barH = amp * (height - padding * 2);
    const x = padding + i * barW;
    ctx.fillRect(x, mid - barH / 2, Math.max(1, barW - 0.5), barH);
  }

  if (segments?.length) {
    for (const seg of segments) {
      const x0 = padding + (seg.start_ms / durationMs) * innerW;
      const x1 = padding + (seg.end_ms / durationMs) * innerW;
      const w = Math.max(2, x1 - x0);
      const isActive = seg.index === activeIndex;
      const colorIdx = seg.index % REGION_COLORS.length;

      ctx.fillStyle = isActive ? "rgba(40, 40, 40, 0.25)" : REGION_COLORS[colorIdx];
      ctx.fillRect(x0, padding, w, height - padding * 2);

      ctx.strokeStyle = isActive ? REGION_BORDER_ACTIVE : REGION_BORDER;
      ctx.lineWidth = isActive ? 2 : 1;
      ctx.strokeRect(x0, padding, w, height - padding * 2);

      ctx.fillStyle = isActive ? REGION_BORDER_ACTIVE : "#444";
      ctx.font = "bold 11px system-ui";
      ctx.fillText(`#${seg.index + 1}`, x0 + 4, padding + 14);
    }
  }

  if (playheadMs != null && durationMs > 0) {
    const x = padding + (playheadMs / durationMs) * innerW;
    ctx.strokeStyle = "#111111";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, padding);
    ctx.lineTo(x, height - padding);
    ctx.stroke();

    ctx.fillStyle = "#111111";
    ctx.beginPath();
    ctx.moveTo(x, padding);
    ctx.lineTo(x - 5, padding + 8);
    ctx.lineTo(x + 5, padding + 8);
    ctx.closePath();
    ctx.fill();
  }
}

export function segmentAtPosition(canvas, segments, durationMs, clientX) {
  if (!segments?.length || !durationMs) return null;
  const ms = positionAtClientX(canvas, durationMs, clientX);

  for (const seg of segments) {
    if (ms >= seg.start_ms && ms <= seg.end_ms) {
      return seg;
    }
  }
  return null;
}

export { WAVEFORM_COLOR, WAVEFORM_PLAYING };
