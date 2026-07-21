import { drawWaveform, WAVEFORM_COLOR, WAVEFORM_PLAYING } from "./waveform.js";
import { mergeRanges, subtractRanges } from "./range-utils.js";
import * as overview from "./overview-wavesurfer.js";

const tauri = window.__TAURI__;
if (!tauri?.core?.invoke) {
  document.addEventListener("DOMContentLoaded", () => {
    const main = document.querySelector("main");
    if (main) {
      main.insertAdjacentHTML(
        "afterbegin",
        '<p class="error">Tauri API недоступен — запустите через npm run tauri dev</p>',
      );
    }
  });
  throw new Error("Tauri API недоступен");
}

const invoke = tauri.core.invoke;
const listen = tauri.event.listen;

const $ = (id) => document.getElementById(id);

const state = {
  youtubeLoggedIn: false,
  busy: false,
  playingIndex: null,
  playheadMs: null,
  scrubToken: 0,
  overview: {
    peaks: [],
    durationMs: 0,
    segments: [],
    title: "",
    sourcePath: "",
    videoId: "",
    selection: { startMs: 0, endMs: 0 },
    analyzedRanges: [],
  },
  segmentCards: new Map(),
  playToken: 0,
  overviewHolding: false,
  sampleHolding: false,
  downloadPending: false,
  playbackPlayheadBase: 0,
  playbackReady: false,
};

let preloadToken = 0;

function pickResult(result, snake, camel) {
  if (!result) return undefined;
  return result[snake] ?? result[camel];
}

async function applyDownloadResult(result) {
  if (!result) return;
  state.overview.title = pickResult(result, "title", "title") ?? state.overview.title;
  state.overview.videoId = pickResult(result, "video_id", "videoId") ?? state.overview.videoId;
  state.overview.sourcePath =
    pickResult(result, "source_path", "sourcePath") ?? state.overview.sourcePath;
  state.overview.peaks = pickResult(result, "source_peaks", "sourcePeaks") ?? result.peaks ?? [];
  state.overview.durationMs =
    pickResult(result, "duration_ms", "durationMs") ?? state.overview.durationMs;

  const segments = pickResult(result, "segments", "segments") ?? [];
  const analyzedRanges = pickResult(result, "analyzed_ranges", "analyzedRanges") ?? [];
  const analysisCached = pickResult(result, "analysis_cached", "analysisCached") ?? false;
  const samplesOutputDir = pickResult(result, "samples_output_dir", "samplesOutputDir") ?? "";

  state.overview.segments = segments;
  state.overview.analyzedRanges = analysisCached ? analyzedRanges : [];

  await showOverview({
    title: state.overview.title,
    source_path: state.overview.sourcePath,
    peaks: state.overview.peaks,
    duration_ms: state.overview.durationMs,
    segments,
    analyzed_ranges: state.overview.analyzedRanges,
    reset_ranges: !analysisCached,
  });

  if (segments.length > 0) {
    await restoreSegmentResults(segments, samplesOutputDir);
  }
}

async function restoreSegmentResults(segments, samplesOutputDir) {
  state.segmentCards.clear();
  $("segments-grid").innerHTML = "";
  $("results-title").textContent = "Сэмплы";
  $("results-count").textContent = `Найдено сэмплов: ${segments.length}${
    samplesOutputDir ? ` → ${samplesOutputDir}` : ""
  }`;
  $("results-section").classList.remove("hidden");
  await renderSegmentCards(segments);
}

async function finishDownload(result, cached) {
  await applyDownloadResult(result);
  const fromCache = cached ?? pickResult(result, "download_cached", "downloadCached");
  const sourceCached = pickResult(result, "source_cached", "sourceCached");
  const analysisCached = pickResult(result, "analysis_cached", "analysisCached");
  const hints = [];
  if (fromCache) hints.push("аудио из Downloads");
  if (sourceCached) hints.push("WAV из кэша");
  if (analysisCached) hints.push("анализ из кэша");
  const hint = hints.length ? ` · ${hints.join(", ")}` : "";
  setProgress(`Скачано${hint}`, 100);
  state.downloadPending = false;
  setBusy(false);
}

function onDownloadError(message) {
  showError(String(message));
  setProgress("", 0);
  state.downloadPending = false;
  setBusy(false);
}

function setYoutubeLogin(ok) {
  state.youtubeLoggedIn = ok;
  const check = $("youtube-login-check");
  check.textContent = ok ? "✓" : "";
  check.classList.toggle("visible", ok);
}

function getMode() {
  return document.querySelector('input[name="mode"]:checked')?.value ?? "silence";
}

function updateModePanels() {
  const mode = getMode();
  $("params-silence").classList.toggle("hidden", mode !== "silence");
  $("params-onset").classList.toggle("hidden", mode !== "onset");
}

function bindRange(id, valId, fmt, onInput) {
  const el = $(id);
  const val = $(valId);
  const update = () => {
    val.textContent = fmt(el.value);
    onInput?.();
  };
  el.addEventListener("input", update);
  update();
}

function getDetectionParams() {
  const mode = getMode();
  if (mode === "onset") {
    return {
      mode: "onset",
      silence_db: -35,
      silence_min_gap: 0.25,
      min_duration: parseFloat($("onset-min-dur").value),
      max_duration: parseFloat($("onset-max-dur").value),
      sensitivity: parseFloat($("onset-sensitivity").value),
    };
  }
  return {
    mode: "silence",
    silence_db: parseFloat($("silence-db").value),
    silence_min_gap: parseFloat($("silence-gap").value),
    min_duration: parseFloat($("silence-min-dur").value),
    max_duration: 3.0,
    sensitivity: 0.5,
  };
}

function formatTime(ms) {
  const s = ms / 1000;
  const m = Math.floor(s / 60);
  const sec = (s % 60).toFixed(1);
  return m > 0 ? `${m}:${sec.padStart(4, "0")}` : `${sec} с`;
}

function setBusy(busy) {
  state.busy = busy;
  $("btn-download").disabled = busy;
  $("btn-analyze").disabled = busy || !state.overview.sourcePath;
  $("btn-cancel").disabled = !busy;
}

function setProgress(msg, pct) {
  $("progress-msg").textContent = msg ?? "";
  if (typeof pct === "number") {
    $("progress-bar").value = pct;
  }
}

function showError(msg) {
  $("error-msg").textContent = msg ?? "";
}

function uiLog(msg) {
  const pre = $("log-content");
  if (!pre) return;
  const ts = new Date().toLocaleTimeString("ru-RU", { hour12: false });
  pre.textContent += `[ui ${ts}] ${msg}\n`;
  pre.scrollTop = pre.scrollHeight;
}

const jobLogBuffer = [];
let jobLogFlushTimer = null;
const MAX_LOG_LINES = 200;

function flushJobLog() {
  jobLogFlushTimer = null;
  const pre = $("log-content");
  if (!pre || jobLogBuffer.length === 0) return;
  pre.textContent += `${jobLogBuffer.join("\n")}\n`;
  jobLogBuffer.length = 0;
  const lines = pre.textContent.split("\n");
  if (lines.length > MAX_LOG_LINES) {
    pre.textContent = lines.slice(-MAX_LOG_LINES).join("\n");
  }
  pre.scrollTop = pre.scrollHeight;
}

function appendJobLog(message) {
  jobLogBuffer.push(message);
  if (jobLogFlushTimer !== null) return;
  jobLogFlushTimer = setTimeout(flushJobLog, 100);
}

function downloadAuthPayload() {
  return { use_browser_auth: state.youtubeLoggedIn };
}

async function refreshLog() {
  try {
    const tail = await invoke("get_sampler_log_tail", { lines: 200 });
    $("log-content").textContent = tail || "";
  } catch (e) {
    console.warn("refreshLog", e);
  }
}

function updateOverviewHint() {
  const hasSegments = state.overview.segments.length > 0;
  const sel = state.overview.selection;
  $("overview-hint").textContent = hasSegments
    ? `Найдено сэмплов: ${state.overview.segments.length} · выделение ${formatTime(sel.startMs)}–${formatTime(sel.endMs)} · Shift+удержание — прослушивание`
    : "Колёсико — зум, перетаскивание — пан · жёлтая область — анализ · Shift+удержание — прослушивание";
}

function refreshOverview() {
  if (!overview.isReady()) return;
  overview.setAnalyzedRanges(state.overview.analyzedRanges);
  overview.setSegments(state.overview.segments, state.playingIndex);
  if (state.playheadMs != null) {
    overview.setPlayheadMs(state.playheadMs);
  }
}

function setPlaybackReady(ready) {
  state.playbackReady = ready;
  $("overview-stage")?.classList.toggle("ready", ready);
  overview.setInteractionAllowed(ready);
}

function setOverviewPreloaderText(text) {
  const el = $("overview-preloader-text");
  if (el) el.textContent = text;
}

async function preloadPlayback(path) {
  if (!path) return;
  const token = ++preloadToken;
  setPlaybackReady(false);
  setOverviewPreloaderText("Подготовка воспроизведения…");
  try {
    await invoke("playback_preload", { path });
    if (token !== preloadToken) return;
    setPlaybackReady(true);
  } catch (e) {
    if (token !== preloadToken) return;
    showError(String(e));
    setPlaybackReady(false);
    setOverviewPreloaderText("Ошибка подготовки");
  }
}

async function showOverview(payload) {
  setPlaybackReady(false);
  setOverviewPreloaderText("Построение вейвформы…");
  state.overview.peaks = payload.peaks ?? state.overview.peaks;
  state.overview.durationMs = payload.duration_ms ?? state.overview.durationMs;
  state.overview.segments = payload.segments ?? state.overview.segments;
  if (payload.title) state.overview.title = payload.title;
  if (payload.source_path) state.overview.sourcePath = payload.source_path;

  if (payload.reset_ranges) {
    state.overview.analyzedRanges = [];
  } else if (payload.analyzed_ranges) {
    state.overview.analyzedRanges = payload.analyzed_ranges;
  }

  $("source-waveform-wrap").classList.remove("hidden");
  $("waveform-title").textContent = state.overview.title || "Аудио";
  $("waveform-duration").textContent = state.overview.durationMs
    ? `Длительность: ${formatTime(state.overview.durationMs)}`
    : "";

  const sourcePath = state.overview.sourcePath;
  const preloadPromise = sourcePath ? preloadPlayback(sourcePath) : null;

  if (state.overview.peaks?.length && state.overview.durationMs) {
    await overview.loadOverview(state.overview.peaks, state.overview.durationMs);
    state.overview.selection = overview.getSelection();
    overview.setAnalyzedRanges(state.overview.analyzedRanges);
  }

  updateOverviewHint();
  refreshOverview();
  setBusy(state.busy);

  if (preloadPromise) {
    await preloadPromise;
  } else {
    setPlaybackReady(false);
  }
}

function stopNativePlayback() {
  invoke("playback_stop").catch(() => {});
}

function clearPlayhead() {
  state.playheadMs = null;
  overview.clearPlaybackMarkers();
}

function stopOverviewScrub(resetPlayhead = true) {
  state.scrubToken++;
  state.overviewHolding = false;
  stopNativePlayback();
  overview.clearPlaybackMarkers();
  if (resetPlayhead) {
    state.playheadMs = null;
  }
}

function clearPlayingHighlight() {
  if (state.playingIndex != null) {
    const card = state.segmentCards.get(state.playingIndex);
    if (card) {
      card.el.classList.remove("playing");
      drawWaveform(card.canvas, card.peaks, { color: WAVEFORM_COLOR });
    }
  }
  state.playingIndex = null;
  refreshOverview();
}

function startSampleHold(seg) {
  if (!seg?.file_path) return;

  stopOverviewScrub(false);
  stopSampleHold();

  const token = ++state.playToken;
  state.sampleHolding = true;
  state.playingIndex = seg.index;
  state.playbackPlayheadBase = seg.start_ms;

  const card = state.segmentCards.get(seg.index);
  if (card) {
    card.el.classList.add("playing");
    drawWaveform(card.canvas, card.peaks, { color: WAVEFORM_PLAYING });
    card.el.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  refreshOverview();

  invoke("playback_start", { path: seg.file_path, startMs: 0 }).catch((e) => {
    if (token !== state.playToken) return;
    showError(String(e));
    stopSampleHold();
  });
}

function stopSampleHold() {
  if (!state.sampleHolding) return;
  state.sampleHolding = false;
  state.playToken++;
  stopNativePlayback();
  clearPlayingHighlight();
}

function startHoldScrub(startMs) {
  if (!state.playbackReady || !state.overview.durationMs || !state.overview.sourcePath) return;
  if (startMs >= state.overview.durationMs - 20) return;

  stopOverviewScrub(false);
  stopSampleHold();
  state.playToken++;
  clearPlayingHighlight();

  const token = ++state.scrubToken;
  state.overviewHolding = true;
  state.playbackPlayheadBase = 0;
  state.playheadMs = startMs;
  overview.setScrubStartMs(startMs);
  overview.setPlayheadMs(startMs);

  invoke("playback_start", {
    path: state.overview.sourcePath,
    startMs,
  }).catch((e) => {
    if (token !== state.scrubToken) return;
    state.overviewHolding = false;
    showError(String(e));
    clearPlayhead();
  });
}

async function renderSegments(result, { incremental = false, prevCount = 0 } = {}) {
  state.overview.peaks = result.source_peaks ?? state.overview.peaks;
  state.overview.durationMs = result.duration_ms ?? state.overview.durationMs;
  state.overview.segments = result.segments ?? [];
  state.overview.title = result.title ?? state.overview.title;
  state.overview.sourcePath = result.source_path ?? state.overview.sourcePath;
  state.overview.videoId = result.video_id ?? state.overview.videoId;

  await showOverview({
    peaks: state.overview.peaks,
    duration_ms: state.overview.durationMs,
    segments: state.overview.segments,
    title: state.overview.title,
    source_path: state.overview.sourcePath,
    analyzed_ranges: state.overview.analyzedRanges,
  });

  const grid = $("segments-grid");
  if (!incremental) {
    state.segmentCards.clear();
    grid.innerHTML = "";
  }

  $("results-title").textContent = "Сэмплы";
  $("results-count").textContent = `Найдено сэмплов: ${result.segments.length}${
    result.samples_output_dir ? ` → ${result.samples_output_dir}` : ""
  }`;
  $("results-section").classList.remove("hidden");

  return incremental ? (result.segments ?? []).slice(prevCount) : (result.segments ?? []);
}

function appendSegmentCard(seg) {
  const grid = $("segments-grid");
  const card = document.createElement("article");
  card.className = "segment-card";
  card.dataset.index = seg.index;

  const header = document.createElement("div");
  header.className = "segment-header";
  header.innerHTML = `
    <span class="segment-num">#${seg.index + 1}</span>
    <span class="segment-time">${formatTime(seg.start_ms)} – ${formatTime(seg.end_ms)}</span>
    <span class="segment-dur">${formatTime(seg.duration_ms)}</span>
  `;

  const canvas = document.createElement("canvas");
  canvas.className = "waveform-canvas";
  canvas.title = "Удерживайте для воспроизведения";

  card.appendChild(header);
  card.appendChild(canvas);
  grid.appendChild(card);

  drawWaveform(canvas, seg.peaks, { color: WAVEFORM_COLOR });
  state.segmentCards.set(seg.index, { el: card, canvas, peaks: seg.peaks, seg });

  card.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    startSampleHold(seg);
  });
  card.addEventListener("mouseleave", () => {
    if (state.sampleHolding && state.playingIndex === seg.index) {
      stopSampleHold();
    }
  });
}

async function renderSegmentCards(segments) {
  const batchSize = 20;
  for (let i = 0; i < segments.length; i += batchSize) {
    const end = Math.min(i + batchSize, segments.length);
    setProgress(`Отрисовка ${end}/${segments.length}…`, 98);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    for (let j = i; j < end; j++) {
      appendSegmentCard(segments[j]);
    }
  }
}

async function runDownload() {
  const url = $("video-url").value.trim();
  if (!url) {
    showError("Введите ссылку на видео");
    return;
  }

  uiLog(`скачать: ${url.slice(0, 80)}`);
  showError("");
  state.downloadPending = true;
  setBusy(true);
  setProgress("Запуск…", 0);
  preloadToken++;
  setPlaybackReady(false);
  setOverviewPreloaderText("Подготовка…");
  stopNativePlayback();
  stopOverviewScrub();
  overview.destroyOverview();
  overview.initOverview($("overview-waveform"));
  state.playToken++;
  state.playingIndex = null;
  state.segmentCards.clear();
  state.overview.segments = [];
  state.overview.analyzedRanges = [];
  $("results-section").classList.add("hidden");

  invoke("download_youtube_audio", {
    url,
    download: downloadAuthPayload(),
  })
    .then(() => {
      uiLog("invoke download_youtube_audio ok");
      if (state.downloadPending) {
        setProgress("Скачивание…", 5);
      }
    })
    .catch((e) => {
      uiLog(`invoke error: ${e}`);
      onDownloadError(e);
      setTimeout(() => refreshLog().catch(() => {}), 0);
    });
}

async function runAnalyze() {
  const url = $("video-url").value.trim();
  const samplesDir = $("samples-dir").value.trim();
  if (!url) {
    showError("Введите ссылку на видео");
    return;
  }
  if (!samplesDir) {
    showError("Выберите папку для сэмплов");
    return;
  }
  if (!state.overview.sourcePath) {
    showError("Сначала скачайте аудио");
    return;
  }

  state.overview.selection = overview.getSelection();
  const toAnalyze = subtractRanges(state.overview.selection, state.overview.analyzedRanges);
  if (toAnalyze.length === 0) {
    showError("Выделенная область уже проанализирована");
    return;
  }

  showError("");
  setBusy(true);
  setProgress("Анализ…", 0);
  stopNativePlayback();
  stopOverviewScrub();
  state.playToken++;
  state.playingIndex = null;

  const prevCount = state.overview.segments.length;
  const incremental = prevCount > 0;

  try {
    const result = await invoke("analyze_youtube_audio", {
      url,
      title: state.overview.title,
      sourcePath: state.overview.sourcePath,
      samplesDir: samplesDir,
      detection: getDetectionParams(),
      analyzeRanges: toAnalyze,
      existingSegments: state.overview.segments,
    });

    state.overview.analyzedRanges = mergeRanges([
      ...state.overview.analyzedRanges,
      ...toAnalyze,
    ]);

    const newSegments = await renderSegments(result, { incremental, prevCount });
    if (result.analyzed_ranges?.length) {
      state.overview.analyzedRanges = result.analyzed_ranges;
      overview.setAnalyzedRanges(state.overview.analyzedRanges);
    }
    await renderSegmentCards(newSegments);
    setProgress("Готово", 100);
  } catch (e) {
    showError(String(e));
    setProgress("", 0);
  } finally {
    setBusy(false);
    setTimeout(() => refreshLog().catch(() => {}), 0);
  }
}

async function youtubeLogin() {
  const url = $("video-url").value.trim();
  const verifyUrls = url ? [url] : [];
  try {
    const res = await invoke("start_youtube_login", { verifyUrls });
    if (res.status === "ok") {
      setYoutubeLogin(true);
      showError("");
    } else {
      showError(res.message ?? "Войдите в YouTube в браузере");
    }
  } catch (e) {
    showError(String(e));
  }
}

function setupTitlebar() {
  const bar = document.querySelector(".titlebar");
  if (!bar) return;

  const getWin = () => window.__TAURI__?.window?.getCurrentWindow?.();

  bar.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    if (e.target.closest(".titlebar-actions")) return;
    const win = getWin();
    if (!win) return;
    e.preventDefault();
    win.startDragging().catch((err) => console.warn("startDragging", err));
  });
}

async function init() {
  overview.initOverview($("overview-waveform"));
  overview.onShiftScrub((startMs) => startHoldScrub(startMs));
  overview.onSegmentHold((seg) => startSampleHold(seg));
  overview.onSelectionChange((sel) => {
    state.overview.selection = sel;
    updateOverviewHint();
  });

  await listen("playback-tick", ({ payload }) => {
    const ms = payload?.ms ?? payload;
    if (typeof ms !== "number") return;
    if (!state.overviewHolding && !state.sampleHolding) return;
    state.playheadMs = state.playbackPlayheadBase + ms;
    overview.setPlayheadMs(state.playheadMs);
  });

  await listen("playback-ended", () => {
    if (state.sampleHolding) {
      stopSampleHold();
      return;
    }
    if (state.overviewHolding) {
      stopOverviewScrub(false);
    }
  });

  await listen("download-done", async ({ payload }) => {
    uiLog("event download-done");
    if (!state.downloadPending) return;
    await finishDownload(payload);
    setTimeout(() => refreshLog().catch(() => {}), 0);
  });

  await listen("download-error", ({ payload }) => {
    uiLog(`event download-error: ${payload}`);
    if (!state.downloadPending) return;
    onDownloadError(payload);
    setTimeout(() => refreshLog().catch(() => {}), 0);
  });

  await listen("job-progress", ({ payload }) => {
    setProgress(payload.message, payload.percent ?? undefined);
  });

  await listen("job-stage", ({ payload }) => {
    if (payload.message) {
      setProgress(payload.message, undefined);
    }
  });

  await listen("source-waveform", ({ payload }) => {
    if (state.downloadPending) return;
    showOverview(payload);
  });

  await listen("job-log", ({ payload }) => {
    if (payload.message) appendJobLog(payload.message);
  });

  bindRange("silence-db", "silence-db-val", (v) => `${v} dB`);
  bindRange("silence-gap", "silence-gap-val", (v) => `${v} с`);
  bindRange("silence-min-dur", "silence-min-dur-val", (v) => `${v} с`);
  bindRange("onset-sensitivity", "onset-sensitivity-val", (v) => v);
  bindRange("onset-min-dur", "onset-min-dur-val", (v) => `${v} с`);
  bindRange("onset-max-dur", "onset-max-dur-val", (v) => `${v} с`);

  document.querySelectorAll('input[name="mode"]').forEach((el) => {
    el.addEventListener("change", updateModePanels);
  });
  updateModePanels();
  setupTitlebar();

  $("btn-pick-samples").addEventListener("click", async () => {
    const dir = await invoke("pick_samples_folder");
    if (dir) $("samples-dir").value = dir;
  });

  $("btn-download").addEventListener("click", runDownload);
  $("video-url").addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    runDownload();
  });
  $("btn-analyze").addEventListener("click", runAnalyze);
  $("btn-cancel").addEventListener("click", () => invoke("cancel_job"));
  $("btn-youtube-login").addEventListener("click", youtubeLogin);

  $("btn-win-close")?.addEventListener("click", () => {
    window.__TAURI__?.window?.getCurrentWindow()?.close();
  });

  window.addEventListener("mouseup", (e) => {
    if (e.button !== 0) return;
    if (state.sampleHolding) {
      stopSampleHold();
      return;
    }
    if (state.overviewHolding) {
      stopOverviewScrub(false);
    }
  });

  let resizeTimer;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      for (const [, card] of state.segmentCards) {
        drawWaveform(card.canvas, card.peaks, {
          color: card.el.classList.contains("playing") ? WAVEFORM_PLAYING : WAVEFORM_COLOR,
        });
      }
    }, 100);
  });

  $("log-wrap")?.addEventListener("toggle", () => {
    if ($("log-wrap").open) refreshLog();
  });

  try {
    const ping = await invoke("ping");
    uiLog(`ping → ${ping}`);
    if (ping !== "ok") {
      showError("Связь с backend не работает");
    }
    $("log-path").textContent = await invoke("get_sampler_log_path");
    await refreshLog();
    const downloadsDir = await invoke("get_downloads_dir");
    $("downloads-hint").textContent = `Аудио скачивается в: ${downloadsDir} (повторно по той же ссылке не качается)`;

    const appSettings = await invoke("get_settings");
    if (appSettings.samples_dir) {
      $("samples-dir").value = appSettings.samples_dir;
    }

    const sidecars = await invoke("check_sidecars");
    if (!sidecars.ytdlp || !sidecars.ffmpeg) {
      showError("Sidecars не найдены — запустите: npm run setup");
    }
  } catch {
    /* dev without tauri */
  }
}

window.addEventListener("error", (e) => {
  showError(`JS: ${e.message}`);
  uiLog(`js error: ${e.message} (${e.filename}:${e.lineno})`);
});

window.addEventListener("unhandledrejection", (e) => {
  showError(`JS: ${e.reason}`);
  uiLog(`unhandled rejection: ${e.reason}`);
});

init().catch((e) => {
  console.error("init failed", e);
  showError(String(e));
});
