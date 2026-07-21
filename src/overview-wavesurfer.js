import WaveSurfer from "./vendor/wavesurfer/wavesurfer.esm.js";
import RegionsPlugin from "./vendor/wavesurfer/plugins/regions.esm.js";
import HoverPlugin from "./vendor/wavesurfer/plugins/hover.esm.js";
import { defaultSelection } from "./range-utils.js";

const REGION_ANALYZE = "analyze";
const REGION_PLAYHEAD = "playhead";
const REGION_SCRUB_START = "scrub-start";
const REGION_ANALYZED_PREFIX = "analyzed-";
const REGION_SEGMENT_PREFIX = "seg-";

let ws = null;
let regionsPlugin = null;
let containerEl = null;
let zoomCleanup = null;
let panCleanup = null;
let shiftScrubHandler = null;
let segmentHoldHandler = null;
let selectionHandler = null;
let segments = [];
let ready = false;
let interactionAllowed = false;
let analyzeRegionLength = 0;
let fixingAnalyzeRegion = false;

function syncAnalyzeLength(region) {
  if (!region) return;
  analyzeRegionLength = region.end - region.start;
}

function clampAnalyzeDrag(region) {
  if (fixingAnalyzeRegion) return;
  const duration = ws?.getDuration();
  if (!duration || analyzeRegionLength <= 0) return;

  const len = analyzeRegionLength;
  const start = Math.max(0, Math.min(region.start, duration - len));
  const end = start + len;

  if (Math.abs(region.start - start) > 0.0001 || Math.abs(region.end - end) > 0.0001) {
    fixingAnalyzeRegion = true;
    region.setOptions({ start, end });
    fixingAnalyzeRegion = false;
  }
}

function clientXToSec(clientX) {
  if (!ws) return 0;
  const wrapper = ws.getWrapper();
  const scrollEl = wrapper?.parentElement;
  if (!scrollEl || !wrapper) return 0;
  const duration = ws.getDuration();
  if (!duration) return 0;
  const rect = scrollEl.getBoundingClientRect();
  const x = clientX - rect.left + scrollEl.scrollLeft;
  const width = wrapper.scrollWidth || scrollEl.clientWidth;
  return Math.max(0, Math.min(duration, (x / width) * duration));
}

function removeRegion(id) {
  if (!regionsPlugin) return;
  const r = regionsPlugin.getRegions().find((reg) => reg.id === id);
  r?.remove();
}

function onPointerDown(e) {
  if (e.button !== 0 || !ready || !interactionAllowed) return;
  if (!e.shiftKey) return;
  const sec = clientXToSec(e.clientX);
  const ms = Math.round(sec * 1000);

  for (const seg of segments) {
    if (ms >= seg.start_ms && ms <= seg.end_ms) {
      e.preventDefault();
      e.stopPropagation();
      segmentHoldHandler?.(seg);
      return;
    }
  }

  if (!shiftScrubHandler) return;
  e.preventDefault();
  e.stopPropagation();
  shiftScrubHandler(ms);
}

const ZOOM_MAX = 20000;
const ZOOM_SENSITIVITY = 0.0018;

function getScrollEl() {
  return ws?.getWrapper()?.parentElement ?? null;
}

function getCurrentZoom(duration, scrollEl) {
  if (!ws || !duration || !scrollEl) return 0;
  const minPxPerSec = ws.options.minPxPerSec;
  if (minPxPerSec > 0) return minPxPerSec;
  const width = ws.getWrapper()?.scrollWidth ?? scrollEl.clientWidth;
  return width / duration;
}

function isAnalyzeRegionTarget(target) {
  const regionEl = target?.closest?.('[part~="region"]');
  if (!regionEl) return false;
  const part = regionEl.getAttribute("part") ?? "";
  return part.split(/\s+/).includes(REGION_ANALYZE);
}

function canStartPan(e) {
  if (e.button !== 0 || !ready || !interactionAllowed || e.shiftKey) return false;
  if (e.target.closest('[part*="region-handle"]')) return false;
  if (isAnalyzeRegionTarget(e.target)) return false;
  return true;
}

function attachDragPan() {
  panCleanup?.();
  panCleanup = null;

  const scrollEl = getScrollEl();
  if (!scrollEl) return;

  let panning = false;
  let startX = 0;
  let startScroll = 0;

  const onMouseDown = (e) => {
    if (!canStartPan(e)) return;
    panning = true;
    startX = e.clientX;
    startScroll = scrollEl.scrollLeft;
    e.preventDefault();
    scrollEl.style.cursor = "grabbing";
  };

  const onMouseMove = (e) => {
    if (!panning) return;
    scrollEl.scrollLeft = startScroll - (e.clientX - startX);
  };

  const endPan = () => {
    if (!panning) return;
    panning = false;
    scrollEl.style.cursor = "";
  };

  scrollEl.addEventListener("mousedown", onMouseDown);
  window.addEventListener("mousemove", onMouseMove);
  window.addEventListener("mouseup", endPan);

  panCleanup = () => {
    scrollEl.removeEventListener("mousedown", onMouseDown);
    window.removeEventListener("mousemove", onMouseMove);
    window.removeEventListener("mouseup", endPan);
    scrollEl.style.cursor = "";
  };
}

function getMinFitZoom(duration, scrollEl) {
  if (!duration || !scrollEl?.clientWidth) return 0;
  return scrollEl.clientWidth / duration;
}

function fitOverviewZoom() {
  const scrollEl = getScrollEl();
  const duration = ws?.getDuration();
  if (!ws || !scrollEl || !duration) return;
  const minFit = getMinFitZoom(duration, scrollEl);
  ws.zoom(minFit);
  scrollEl.scrollLeft = 0;
}

function attachSmoothZoom() {
  zoomCleanup?.();
  zoomCleanup = null;

  const scrollEl = getScrollEl();
  if (!scrollEl) return;

  let pendingDelta = 0;
  let pointerX = 0;
  let rafId = 0;

  const applyZoom = () => {
    rafId = 0;
    if (!ws || !pendingDelta) return;

    const delta = pendingDelta;
    pendingDelta = 0;

    const duration = ws.getDuration();
    const el = getScrollEl();
    if (!duration || !el) return;

    const minFit = getMinFitZoom(duration, el);
    const zoom = getCurrentZoom(duration, el);
    const factor = Math.exp(delta * ZOOM_SENSITIVITY);
    const nextZoom = Math.min(ZOOM_MAX, Math.max(minFit, zoom * factor));

    const rect = el.getBoundingClientRect();
    const x = Math.max(0, Math.min(el.clientWidth, pointerX - rect.left));
    const pointerTime = (ws.getScroll() + x) / zoom;

    if (nextZoom * duration <= el.clientWidth) {
      ws.zoom(minFit);
      el.scrollLeft = 0;
      return;
    }

    ws.zoom(nextZoom);
    el.scrollLeft = Math.max(0, pointerTime * nextZoom - x);
  };

  const onWheel = (e) => {
    if (!ready || !interactionAllowed) return;
    e.preventDefault();
    if (Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
    pendingDelta += -e.deltaY;
    pointerX = e.clientX;
    if (!rafId) rafId = requestAnimationFrame(applyZoom);
  };

  scrollEl.addEventListener("wheel", onWheel, { passive: false });
  zoomCleanup = () => scrollEl.removeEventListener("wheel", onWheel);
}

export function initOverview(container) {
  destroyOverview();
  containerEl = container;
  containerEl.innerHTML = "";

  regionsPlugin = RegionsPlugin.create();

  ws = WaveSurfer.create({
    container: containerEl,
    height: 120,
    waveColor: "#888888",
    progressColor: "transparent",
    cursorColor: "transparent",
    cursorWidth: 0,
    interact: false,
    dragToSeek: false,
    hideScrollbar: true,
    minPxPerSec: 0,
    fillParent: true,
    normalize: true,
    plugins: [
      regionsPlugin,
      HoverPlugin.create({
        lineColor: "#666666",
        labelColor: "#333333",
        labelBackground: "#dddddd",
      }),
    ],
  });

  attachSmoothZoom();
  attachDragPan();

  containerEl.addEventListener("mousedown", onPointerDown, true);

  regionsPlugin.on("region-update", (region, side) => {
    if (region.id !== REGION_ANALYZE || side) return;
    clampAnalyzeDrag(region);
  });

  regionsPlugin.on("region-updated", (region) => {
    if (region.id !== REGION_ANALYZE) return;
    syncAnalyzeLength(region);
    selectionHandler?.(getSelection());
  });
}

export function loadOverview(peaks, durationMs) {
  if (!ws) return Promise.resolve();
  ready = false;
  const durationSec = durationMs / 1000;
  const channelPeaks = peaks?.length ? [peaks] : [[]];

  return new Promise((resolve) => {
    const onReady = () => {
      ws.un("ready", onReady);
      ready = true;
      fitOverviewZoom();
      attachSmoothZoom();
      attachDragPan();
      clearOverlayRegions();
      const sel = defaultSelection(durationMs);
      setSelection(sel.startMs, sel.endMs);
      resolve();
    };
    ws.on("ready", onReady);
    ws.load("", channelPeaks, durationSec);
  });
}

function clearOverlayRegions() {
  if (!regionsPlugin) return;
  for (const r of [...regionsPlugin.getRegions()]) {
    if (r.id !== REGION_ANALYZE) r.remove();
  }
}

export function setSelection(startMs, endMs) {
  if (!regionsPlugin || !ws) return;
  removeRegion(REGION_ANALYZE);
  const durationSec = ws.getDuration();
  if (!durationSec) return;
  const start = Math.max(0, startMs / 1000);
  const end = Math.min(durationSec, endMs / 1000);
  if (end <= start) return;
  regionsPlugin.addRegion({
    id: REGION_ANALYZE,
    start,
    end,
    color: "rgba(255, 200, 60, 0.22)",
    drag: true,
    resize: true,
  });
  const region = regionsPlugin.getRegions().find((reg) => reg.id === REGION_ANALYZE);
  syncAnalyzeLength(region);
  setAnalyzeRegionInteraction(interactionAllowed);
}

export function isReady() {
  return ready;
}

export function getSelection() {
  if (!regionsPlugin) return { startMs: 0, endMs: 0 };
  const r = regionsPlugin.getRegions().find((reg) => reg.id === REGION_ANALYZE);
  if (!r) return { startMs: 0, endMs: 0 };
  return {
    startMs: Math.round(r.start * 1000),
    endMs: Math.round(r.end * 1000),
  };
}

export function setAnalyzedRanges(ranges) {
  if (!regionsPlugin) return;
  for (const r of [...regionsPlugin.getRegions()]) {
    if (r.id.startsWith(REGION_ANALYZED_PREFIX)) r.remove();
  }
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    regionsPlugin.addRegion({
      id: `${REGION_ANALYZED_PREFIX}${i}`,
      start: range.startMs / 1000,
      end: range.endMs / 1000,
      color: "rgba(60, 120, 60, 0.22)",
      drag: false,
      resize: false,
    });
  }
}

export function setSegments(segs, activeIndex = null) {
  segments = segs ?? [];
  if (!regionsPlugin) return;
  for (const r of [...regionsPlugin.getRegions()]) {
    if (r.id.startsWith(REGION_SEGMENT_PREFIX)) r.remove();
  }
  const colors = [
    "rgba(80, 80, 80, 0.2)",
    "rgba(100, 100, 100, 0.2)",
    "rgba(60, 60, 60, 0.2)",
    "rgba(90, 90, 90, 0.2)",
  ];
  for (const seg of segments) {
    const isActive = seg.index === activeIndex;
    regionsPlugin.addRegion({
      id: `${REGION_SEGMENT_PREFIX}${seg.index}`,
      start: seg.start_ms / 1000,
      end: seg.end_ms / 1000,
      color: isActive ? "rgba(40, 40, 40, 0.25)" : colors[seg.index % colors.length],
      drag: false,
      resize: false,
      content: `#${seg.index + 1}`,
    });
  }
}

export function setPlayheadMs(ms) {
  if (!regionsPlugin || !ws || ms == null) return;
  const duration = ws.getDuration();
  if (!duration) return;
  const t = Math.max(0, Math.min(duration, ms / 1000));
  const w = Math.max(0.02, duration / 2000);
  removeRegion(REGION_PLAYHEAD);
  regionsPlugin.addRegion({
    id: REGION_PLAYHEAD,
    start: t,
    end: Math.min(duration, t + w),
    color: "rgba(17, 17, 17, 0.85)",
    drag: false,
    resize: false,
  });
}

export function setScrubStartMs(ms) {
  if (!regionsPlugin || !ws || ms == null) return;
  const duration = ws.getDuration();
  if (!duration) return;
  const t = Math.max(0, Math.min(duration, ms / 1000));
  const w = Math.max(0.02, duration / 2000);
  removeRegion(REGION_SCRUB_START);
  regionsPlugin.addRegion({
    id: REGION_SCRUB_START,
    start: t,
    end: Math.min(duration, t + w),
    color: "rgba(200, 150, 10, 0.9)",
    drag: false,
    resize: false,
  });
}

export function clearPlaybackMarkers() {
  removeRegion(REGION_PLAYHEAD);
  removeRegion(REGION_SCRUB_START);
}

export function onShiftScrub(handler) {
  shiftScrubHandler = handler;
}

export function onSegmentHold(handler) {
  segmentHoldHandler = handler;
}

export function onSelectionChange(handler) {
  selectionHandler = handler;
}

function setAnalyzeRegionInteraction(enabled) {
  if (!regionsPlugin) return;
  const region = regionsPlugin.getRegions().find((reg) => reg.id === REGION_ANALYZE);
  region?.setOptions({ drag: enabled, resize: enabled });
}

export function setInteractionAllowed(allowed) {
  interactionAllowed = allowed;
  setAnalyzeRegionInteraction(allowed);
}

export function isInteractionAllowed() {
  return interactionAllowed;
}

export function destroyOverview() {
  ready = false;
  interactionAllowed = false;
  segments = [];
  zoomCleanup?.();
  zoomCleanup = null;
  panCleanup?.();
  panCleanup = null;
  if (containerEl) {
    containerEl.removeEventListener("mousedown", onPointerDown, true);
  }
  ws?.destroy();
  ws = null;
  regionsPlugin = null;
  containerEl = null;
}
