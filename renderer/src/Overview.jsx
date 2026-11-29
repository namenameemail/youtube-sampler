import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import WaveSurfer from "wavesurfer.js";
import HoverPlugin from "wavesurfer.js/dist/plugins/hover.esm.js";
import RegionsPlugin from "wavesurfer.js/dist/plugins/regions.esm.js";
import { defaultSelection, MAX_SELECTION_MS } from "./range-utils.js";

const REGION_ANALYZE = "analyze";
const REGION_ANALYZED = "analyzed-";
const REGION_SEGMENT = "seg-";
const MIN_SELECT_SEC = 0.05;
const MAX_SELECT_SEC = MAX_SELECTION_MS / 1000;
const ZOOM_MAX = 20000;
const ZOOM_SENSITIVITY = 0.0018;

function peakBuckets(durationMs) {
  const seconds = Math.max(1, Math.floor(Number(durationMs) / 1000));
  return Math.min(65536, Math.max(8192, seconds * 48));
}

function formatTime(ms) {
  const seconds = ms / 1000;
  const minutes = Math.floor(seconds / 60);
  const rest = (seconds % 60).toFixed(1);
  return minutes > 0 ? `${minutes}:${rest.padStart(4, "0")}` : `${rest} с`;
}

const Overview = forwardRef(function Overview(
  { title, sourcePath, durationMs, segments = [], analyzedRanges = [], onShiftScrub, onSegmentHold },
  ref,
) {
  const containerRef = useRef(null);
  const apiRef = useRef({});
  const holdRef = useRef({});
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState("Построение вейвформы…");
  const [error, setError] = useState("");
  holdRef.current = { onShiftScrub, onSegmentHold };

  useImperativeHandle(ref, () => ({
    getSelection: () => apiRef.current.getSelection?.() ?? { startMs: 0, endMs: 0 },
    setOverlays: (next) => apiRef.current.setOverlays?.(next),
    setPlayback: (state) => apiRef.current.setPlayback?.(state),
  }));

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !sourcePath || !durationMs) return undefined;

    let alive = true;
    let ws = null;
    let regions = null;
    let zoomCleanup = null;
    let panCleanup = null;
    let selectCleanup = null;
    let holdCleanup = null;
    let refreshTimer = 0;
    let refreshing = false;
    let currentBuckets = 0;
    let analyzeLength = 0;
    let fixing = false;
    let selecting = false;
    let allowed = false;
    const overlays = { segments, analyzedRanges, playingIndex: null };

    const scrollEl = () => ws?.getWrapper()?.parentElement ?? null;
    const duration = () => ws?.getDuration() || 0;
    const zoomOf = () => {
      const el = scrollEl();
      const length = duration();
      if (!el || !length) return 0;
      if (ws.options.minPxPerSec > 0) return ws.options.minPxPerSec;
      return (ws.getWrapper()?.scrollWidth || el.clientWidth) / length;
    };
    const clientXToSec = (clientX) => {
      const el = scrollEl();
      const wrapper = ws?.getWrapper();
      const length = duration();
      if (!el || !wrapper || !length) return 0;
      const rect = el.getBoundingClientRect();
      const x = clientX - rect.left + el.scrollLeft;
      const width = wrapper.scrollWidth || el.clientWidth;
      return Math.max(0, Math.min(length, (x / width) * length));
    };
    const findRegion = (id) => regions?.getRegions().find((region) => region.id === id);
    const removeRegion = (id) => findRegion(id)?.remove();
    const raiseAnalyze = () => {
      const el = findRegion(REGION_ANALYZE)?.element;
      if (el?.parentElement) el.parentElement.appendChild(el);
    };
    const paintAnalyze = (region) => {
      if (!region?.element) return;
      const marker = region.end - region.start < 0.001;
      const color = region.color ?? "rgba(255, 200, 60, 0.22)";
      region.element.style.backgroundColor = marker ? "none" : color;
      region.element.style.borderLeft = marker ? `2px solid ${color}` : "none";
      region.element.style.pointerEvents = "auto";
      region.element.style.zIndex = "10";
    };
    const paintUnder = (region) => {
      if (!region?.element) return;
      region.element.style.pointerEvents = "none";
      region.element.style.zIndex = "1";
    };

    function setSelection(startMs, endMs) {
      const length = duration() || durationMs / 1000;
      if (!length) return;
      removeRegion(REGION_ANALYZE);
      let start = Math.max(0, startMs / 1000);
      let end = Math.min(length, endMs / 1000);
      if (end - start > MAX_SELECT_SEC) end = start + MAX_SELECT_SEC;
      if (end > length) {
        end = length;
        start = Math.max(0, end - MAX_SELECT_SEC);
      }
      if (end <= start) return;
      regions.addRegion({
        id: REGION_ANALYZE,
        start,
        end,
        color: "rgba(255, 200, 60, 0.22)",
        drag: allowed,
        resize: allowed,
        minLength: MIN_SELECT_SEC,
        maxLength: MAX_SELECT_SEC,
      });
      const region = findRegion(REGION_ANALYZE);
      analyzeLength = region.end - region.start;
      paintAnalyze(region);
      raiseAnalyze();
    }

    function drawOverlays() {
      for (const region of [...regions.getRegions()]) {
        if (region.id.startsWith(REGION_ANALYZED) || region.id.startsWith(REGION_SEGMENT)) region.remove();
      }
      overlays.analyzedRanges.forEach((range, index) => {
        const startMs = range.startMs ?? range.start_ms ?? 0;
        const endMs = range.endMs ?? range.end_ms ?? 0;
        regions.addRegion({
          id: `${REGION_ANALYZED}${index}`,
          start: startMs / 1000,
          end: endMs / 1000,
          color: "rgba(60, 120, 60, 0.22)",
          drag: false,
          resize: false,
        });
        paintUnder(regions.getRegions().at(-1));
      });
      const colors = ["rgba(80, 80, 80, 0.2)", "rgba(100, 100, 100, 0.2)", "rgba(60, 60, 60, 0.2)"];
      for (const segment of overlays.segments) {
        const active = segment.index === overlays.playingIndex;
        regions.addRegion({
          id: `${REGION_SEGMENT}${segment.index}`,
          start: segment.start_ms / 1000,
          end: segment.end_ms / 1000,
          color: active ? "rgba(40, 40, 40, 0.45)" : colors[segment.index % colors.length],
          drag: false,
          resize: false,
          content: `#${segment.index + 1}`,
        });
        paintUnder(regions.getRegions().at(-1));
      }
      raiseAnalyze();
    }

    let playback = null;

    function playbackLayer() {
      const wrapper = ws?.getWrapper();
      if (!wrapper) return null;
      if (playback?.layer.isConnected) return playback;
      const layer = document.createElement("div");
      layer.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:20;";
      const start = document.createElement("div");
      start.style.cssText =
        "position:absolute;top:0;display:none;width:0;height:0;border-left:6px solid transparent;border-right:6px solid transparent;border-top:9px solid rgba(200,150,10,0.95);transform:translateX(-50%);";
      const line = document.createElement("div");
      line.style.cssText = "position:absolute;top:0;bottom:0;display:none;width:2px;background:#d21b1b;transform:translateX(-1px);";
      const label = document.createElement("div");
      label.style.cssText =
        "position:absolute;top:2px;left:4px;font-size:11px;line-height:1.2;color:#fff;background:#d21b1b;padding:1px 3px;border-radius:2px;white-space:nowrap;";
      line.appendChild(label);
      layer.appendChild(start);
      layer.appendChild(line);
      wrapper.appendChild(layer);
      playback = { layer, start, line, label };
      return playback;
    }

    function showMarker(el, ms, length) {
      if (ms == null || !length) {
        el.style.display = "none";
        return null;
      }
      const sec = Math.max(0, Math.min(length, ms / 1000));
      el.style.display = "";
      el.style.left = `${(sec / length) * 100}%`;
      return sec;
    }

    function reveal(sec, length) {
      const view = scrollEl();
      const wrapper = ws?.getWrapper();
      if (!view || !wrapper || !length) return;
      const x = (sec / length) * (wrapper.scrollWidth || view.clientWidth);
      const margin = 24;
      if (x < view.scrollLeft + margin) view.scrollLeft = Math.max(0, x - margin);
      else if (x > view.scrollLeft + view.clientWidth - margin) view.scrollLeft = x - view.clientWidth + margin;
    }

    apiRef.current.getSelection = selectionMs;
    apiRef.current.setOverlays = (next) => {
      overlays.segments = next?.segments ?? [];
      overlays.analyzedRanges = next?.analyzedRanges ?? [];
      if (regions) drawOverlays();
    };
    apiRef.current.setPlayback = ({ playheadMs, startMs, playingIndex }) => {
      if (!regions) return;
      if (playingIndex !== overlays.playingIndex) {
        overlays.playingIndex = playingIndex ?? null;
        drawOverlays();
      }
      const marks = playbackLayer();
      const length = duration() || durationMs / 1000;
      if (!marks) return;
      showMarker(marks.start, startMs, length);
      const sec = showMarker(marks.line, playheadMs, length);
      if (sec == null) return;
      marks.label.textContent = formatTime(playheadMs);
      reveal(sec, length);
      const view = scrollEl();
      const wrapper = ws.getWrapper();
      if (!view || !wrapper) return;
      const x = (sec / length) * (wrapper.scrollWidth || view.clientWidth);
      const nearRight = x > view.scrollLeft + view.clientWidth - 70;
      marks.label.style.left = nearRight ? "auto" : "4px";
      marks.label.style.right = nearRight ? "4px" : "auto";
    };

    function selectionMs() {
      const region = findRegion(REGION_ANALYZE);
      if (!region) return { startMs: 0, endMs: 0 };
      return { startMs: Math.round(region.start * 1000), endMs: Math.round(region.end * 1000) };
    }

    function desiredBuckets() {
      const el = scrollEl();
      const length = duration();
      if (!el || !length) return 8192;
      return Math.min(65536, Math.max(8192, Math.ceil((length * zoomOf()) / 1.5)));
    }

    async function refreshPeaks() {
      if (!alive || !ws || refreshing) return;
      const buckets = desiredBuckets();
      if (buckets <= currentBuckets) return;
      refreshing = true;
      const el = scrollEl();
      const scrollLeft = el?.scrollLeft ?? 0;
      const zoom = zoomOf();
      const selection = selectionMs();
      try {
        const peaks = await window.sampler.invoke("compute_source_peaks", { path: sourcePath, buckets });
        if (!alive) return;
        currentBuckets = Math.floor(peaks.length / 2);
        await new Promise((resolve, reject) => {
          ws.once("ready", resolve);
          ws.load("", [peaks], durationMs / 1000).catch(reject);
        });
        if (!alive) return;
        ws.zoom(zoom);
        if (scrollEl()) scrollEl().scrollLeft = scrollLeft;
        setSelection(selection.startMs, selection.endMs);
        drawOverlays();
        attachZoom();
        attachPan();
        attachSelect();
      } catch {
        // keep the peaks already on screen
      } finally {
        refreshing = false;
      }
    }

    function scheduleRefresh() {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        refreshTimer = 0;
        refreshPeaks();
      }, 200);
    }

    function attachZoom() {
      zoomCleanup?.();
      const el = scrollEl();
      if (!el) return;
      let pending = 0;
      let pointerX = 0;
      let raf = 0;
      const apply = () => {
        raf = 0;
        if (!ws || !pending) return;
        const delta = pending;
        pending = 0;
        const length = duration();
        const view = scrollEl();
        if (!length || !view) return;
        const minFit = view.clientWidth / length;
        const zoom = zoomOf();
        const next = Math.min(ZOOM_MAX, Math.max(minFit, zoom * Math.exp(delta * ZOOM_SENSITIVITY)));
        const rect = view.getBoundingClientRect();
        const x = Math.max(0, Math.min(view.clientWidth, pointerX - rect.left));
        const pointerTime = (ws.getScroll() + x) / zoom;
        if (next * length <= view.clientWidth) {
          ws.zoom(minFit);
          view.scrollLeft = 0;
        } else {
          ws.zoom(next);
          view.scrollLeft = Math.max(0, pointerTime * next - x);
        }
        scheduleRefresh();
      };
      const onWheel = (event) => {
        if (!allowed) return;
        event.preventDefault();
        if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
        pending += -event.deltaY;
        pointerX = event.clientX;
        if (!raf) raf = requestAnimationFrame(apply);
      };
      el.addEventListener("wheel", onWheel, { passive: false });
      zoomCleanup = () => {
        el.removeEventListener("wheel", onWheel);
        if (raf) cancelAnimationFrame(raf);
      };
    }

    function attachPan() {
      panCleanup?.();
      const el = scrollEl();
      if (!el) return;
      let panning = false;
      let startX = 0;
      let startScroll = 0;
      const onDown = (event) => {
        if (event.button !== 0 || !allowed || event.shiftKey || event.ctrlKey) return;
        if (event.target.closest?.('[part*="region-handle"]')) return;
        const regionEl = event.target.closest?.('[part~="region"]');
        const part = regionEl?.getAttribute("part") ?? "";
        if (part.split(/\s+/).includes(REGION_ANALYZE)) return;
        panning = true;
        startX = event.clientX;
        startScroll = el.scrollLeft;
        event.preventDefault();
        el.style.cursor = "grabbing";
      };
      const onMove = (event) => {
        if (!panning) return;
        el.scrollLeft = startScroll - (event.clientX - startX);
      };
      const onUp = () => {
        if (!panning) return;
        panning = false;
        el.style.cursor = "";
      };
      el.addEventListener("mousedown", onDown);
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      panCleanup = () => {
        el.removeEventListener("mousedown", onDown);
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        el.style.cursor = "";
      };
    }

    function attachSelect() {
      selectCleanup?.();
      let active = false;
      let anchor = 0;
      const onDown = (event) => {
        if (event.button !== 0 || !allowed || !event.ctrlKey || event.shiftKey) return;
        active = true;
        selecting = true;
        anchor = clientXToSec(event.clientX);
        event.preventDefault();
        event.stopPropagation();
        removeRegion(REGION_ANALYZE);
        const length = duration();
        const start = Math.max(0, Math.min(anchor, length));
        regions.addRegion({
          id: REGION_ANALYZE,
          start,
          end: Math.min(length, start + MIN_SELECT_SEC),
          color: "rgba(255, 200, 60, 0.22)",
          drag: false,
          resize: false,
        });
        paintAnalyze(findRegion(REGION_ANALYZE));
        raiseAnalyze();
        scrollEl()?.style.setProperty("cursor", "crosshair");
      };
      const onMove = (event) => {
        if (!active) return;
        const length = duration();
        const current = clientXToSec(event.clientX);
        const region = findRegion(REGION_ANALYZE);
        if (!region || !length) return;
        let lo = Math.min(anchor, current);
        let hi = Math.max(anchor, current);
        if (hi - lo > MAX_SELECT_SEC) {
          if (current >= anchor) hi = lo + MAX_SELECT_SEC;
          else lo = hi - MAX_SELECT_SEC;
        }
        fixing = true;
        region.setOptions({
          start: Math.max(0, lo),
          end: Math.min(length, hi),
        });
        paintAnalyze(region);
        fixing = false;
      };
      const onUp = () => {
        if (!active) return;
        active = false;
        selecting = false;
        scrollEl()?.style.removeProperty("cursor");
        const length = duration();
        const region = findRegion(REGION_ANALYZE);
        if (!region || !length) return;
        let start = region.start;
        let end = region.end;
        if (end - start < MIN_SELECT_SEC) {
          end = Math.min(length, start + MIN_SELECT_SEC);
          start = Math.max(0, Math.min(start, end - MIN_SELECT_SEC));
        }
        setSelection(Math.round(start * 1000), Math.round(end * 1000));
      };
      container.addEventListener("mousedown", onDown, true);
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      selectCleanup = () => {
        container.removeEventListener("mousedown", onDown, true);
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        selecting = false;
      };
    }

    function attachHold() {
      holdCleanup?.();
      const onDown = (event) => {
        if (event.button !== 0 || !allowed || !event.shiftKey) return;
        event.preventDefault();
        event.stopPropagation();
        const ms = Math.round(clientXToSec(event.clientX) * 1000);
        const segment = overlays.segments.find(
          (item) => item.file_path && ms >= item.start_ms && ms <= item.end_ms,
        );
        if (segment) holdRef.current.onSegmentHold?.(segment);
        else if (ms < durationMs - 20) holdRef.current.onShiftScrub?.(ms);
      };
      container.addEventListener("mousedown", onDown, true);
      holdCleanup = () => container.removeEventListener("mousedown", onDown, true);
    }

    regions = RegionsPlugin.create();
    regions.adjustScroll = () => {};
    ws = WaveSurfer.create({
      container,
      height: 120,
      waveColor: "#888888",
      progressColor: "transparent",
      cursorColor: "transparent",
      cursorWidth: 0,
      interact: false,
      dragToSeek: false,
      hideScrollbar: true,
      backend: "WebAudio",
      minPxPerSec: 0,
      fillParent: true,
      normalize: true,
      plugins: [
        regions,
        HoverPlugin.create({
          lineColor: "#666666",
          labelColor: "#333333",
          labelBackground: "#dddddd",
        }),
      ],
    });

    regions.on("region-update", (region, side) => {
      if (region.id !== REGION_ANALYZE || fixing || selecting) return;
      if (side) {
        analyzeLength = region.end - region.start;
        return;
      }
      const length = duration();
      if (!length || analyzeLength <= 0) return;
      const start = Math.max(0, Math.min(region.start, length - analyzeLength));
      const end = start + analyzeLength;
      if (Math.abs(region.start - start) > 0.0001 || Math.abs(region.end - end) > 0.0001) {
        fixing = true;
        region.setOptions({ start, end });
        fixing = false;
      }
    });

    const load = async () => {
      setReady(false);
      setError("");
      setStatus("Построение вейвформы…");
      let phase = "wave";
      try {
        const buckets = peakBuckets(durationMs);
        const peaks = await window.sampler.invoke("compute_source_peaks", {
          path: sourcePath,
          buckets,
        });
        if (!alive) return;
        currentBuckets = Math.floor(peaks.length / 2);
        await new Promise((resolve, reject) => {
          ws.once("ready", resolve);
          ws.load("", [peaks], durationMs / 1000).catch(reject);
        });
        if (!alive) return;
        const view = scrollEl();
        const length = duration();
        if (view && length) {
          view.style.scrollbarWidth = "none";
          ws.zoom(view.clientWidth / length);
          view.scrollLeft = 0;
        }
        const initial = defaultSelection(durationMs);
        setSelection(initial.startMs, initial.endMs);
        drawOverlays();
        attachZoom();
        attachPan();
        attachSelect();
        attachHold();
        phase = "playback";
        if (alive) setStatus("Подготовка воспроизведения…");
        await window.sampler.invoke("preload_playback", { path: sourcePath });
        if (!alive) return;
        allowed = true;
        findRegion(REGION_ANALYZE)?.setOptions({ drag: true, resize: true });
        setReady(true);
      } catch (err) {
        if (!alive) return;
        setError(String(err.message || err));
        setStatus(phase === "playback" ? "Ошибка подготовки" : "Ошибка вейвформы");
      }
    };
    load();

    return () => {
      alive = false;
      apiRef.current = {};
      clearTimeout(refreshTimer);
      zoomCleanup?.();
      panCleanup?.();
      selectCleanup?.();
      holdCleanup?.();
      ws.destroy();
    };
  }, [sourcePath, durationMs]);

  useEffect(() => {
    if (!ready) return;
    apiRef.current.setOverlays?.({ segments, analyzedRanges });
  }, [segments, analyzedRanges, ready]);

  return (
    <div className="source-waveform-wrap">
      <p className="waveform-title">{title || "Аудио"}</p>
      <p className="hint">{durationMs ? `Длительность: ${formatTime(durationMs)}` : ""}</p>
      <div className={ready ? "overview-stage ready" : "overview-stage"}>
        <div ref={containerRef} className="overview-waveform" />
        <div className="overview-preloader">
          <span className="overview-preloader-spinner" />
          <span className="overview-preloader-text">{status}</span>
        </div>
      </div>
      <p className="hint">Колёсико — зум, перетаскивание — пан · Ctrl+перетаскивание — выделение, максимум 2 мин · Shift+удержание — прослушивание</p>
      <p className="error">{error}</p>
    </div>
  );
});

export default Overview;
