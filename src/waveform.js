const WAVEFORM_COLOR = "#444444";
const WAVEFORM_PLAYING = "#1a1a1a";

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

function drawPeaksLine(ctx, peaks, x, y, w, h, color) {
  if (!peaks?.length || w <= 0 || h <= 0) return;

  const mid = y + h / 2;
  const halfH = (h / 2) * 0.96;
  const step = peaks.length > 1 ? w / (peaks.length - 1) : 0;

  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  ctx.beginPath();
  for (let i = 0; i < peaks.length; i++) {
    const amp = Math.min(1, Math.max(0, peaks[i])) * halfH;
    const px = x + i * step;
    if (i === 0) ctx.moveTo(px, mid - amp);
    else ctx.lineTo(px, mid - amp);
  }
  ctx.stroke();

  ctx.beginPath();
  for (let i = 0; i < peaks.length; i++) {
    const amp = Math.min(1, Math.max(0, peaks[i])) * halfH;
    const px = x + i * step;
    if (i === 0) ctx.moveTo(px, mid + amp);
    else ctx.lineTo(px, mid + amp);
  }
  ctx.stroke();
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

  drawPeaksLine(ctx, peaks, padding, padding, width - padding * 2, height - padding * 2, color);
}

export { WAVEFORM_COLOR, WAVEFORM_PLAYING };
