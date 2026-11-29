import { useEffect, useRef, useState } from "react";
import Overview from "./Overview.jsx";
import { mergeRanges, subtractRanges } from "./range-utils.js";
import "./App.css";

export function initialStep(settings) {
  if (settings?.downloads_dir && settings?.samples_dir) return "url";
  return "onboarding";
}

function pathsReady(downloads, samples) {
  return Boolean(downloads.trim() && samples.trim());
}

export default function App() {
  const [step, setStep] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [urlError, setUrlError] = useState("");
  const [sidecarError, setSidecarError] = useState("");
  const [loggedIn, setLoggedIn] = useState(false);
  const [browser, setBrowser] = useState(null);
  const [loginStatus, setLoginStatus] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [progress, setProgress] = useState({ message: "", percent: 0 });
  const [result, setResult] = useState(null);

  useEffect(() => {
    window.sampler.invoke("get_settings").then((settings) => {
      setStep(initialStep(settings));
    });
    window.sampler.invoke("check_youtube_login").then((res) => {
      if (res.status === "ok") {
        setLoggedIn(true);
        setLoginStatus("Вход выполнен");
        return;
      }
      setLoggedIn(false);
      setLoginStatus(
        res.status === "expired"
          ? "Сохранённый вход устарел — нажмите YouTube login"
          : "Нет сохранённого входа — нажмите YouTube login",
      );
    }).catch(() => {});
    window.sampler.invoke("check_sidecars").then((status) => {
      if (!status.ytdlp || !status.ffmpeg) {
        setSidecarError("Нет yt-dlp или ffmpeg — npm run fetch-binaries");
      }
    });
    const offs = [
      window.sampler.on("job-progress", (payload) => {
        setProgress({ message: payload.message ?? "", percent: payload.percent ?? 0 });
      }),
      window.sampler.on("job-stage", (payload) => {
        if (payload?.message) setProgress((current) => ({ ...current, message: payload.message }));
      }),
      window.sampler.on("login-status", (payload) => setLoginStatus(payload.message)),
      window.sampler.on("download-done", (payload) => {
        setResult(payload);
        setStep("workspace");
      }),
      window.sampler.on("download-error", (message) => {
        setUrlError(String(message));
        setStep("url");
      }),
    ];
    return () => offs.forEach((off) => off());
  }, []);

  async function beginDownload() {
    const trimmed = url.trim();
    if (!trimmed) {
      setUrlError("Введите ссылку на видео");
      return;
    }
    setUrlError("");
    setResult(null);
    setProgress({ message: "Запуск…", percent: 0 });
    setStep("download");
    try {
      await window.sampler.invoke("download_youtube_audio", {
        url: trimmed,
        download: { use_browser_auth: loggedIn, browser },
      });
    } catch (err) {
      setUrlError(String(err));
      setStep("url");
    }
  }

  async function cancelDownload() {
    await window.sampler.invoke("cancel_job");
    setProgress({ message: "", percent: 0 });
    setStep("url");
  }

  async function youtubeLogin() {
    setLoginBusy(true);
    setLoginStatus("Запуск…");
    setUrlError("");
    try {
      const res = await window.sampler.invoke("start_youtube_login");
      setLoggedIn(res.status === "ok");
      setBrowser(res.browser ?? null);
      setLoginStatus(res.status === "ok" ? `Вход выполнен (${res.browser})` : "");
      if (res.status !== "ok") setUrlError(res.message);
    } catch (err) {
      setLoginStatus("");
      setUrlError(String(err));
    } finally {
      setLoginBusy(false);
    }
  }

  if (!step) return null;

  return (
    <>
      <header className="titlebar">
        <span className="titlebar-text">YouTube Sampler</span>
        <div className="titlebar-actions">
          {step !== "onboarding" && (
            <button
              type="button"
              className="win-btn win-btn-icon"
              title="Настройки"
              onClick={() => setSettingsOpen(true)}
            >
              ⚙
            </button>
          )}
          <button
            type="button"
            className="win-btn"
            title="Закрыть"
            onClick={() => window.sampler.invoke("close_window")}
          >
            ×
          </button>
        </div>
      </header>
      <main>
        {step === "onboarding" && <Onboarding onDone={() => setStep("url")} />}
        {step === "url" && (
          <UrlStep
            url={url}
            error={urlError || sidecarError}
            loggedIn={loggedIn}
            loginStatus={loginStatus}
            loginBusy={loginBusy}
            onUrl={setUrl}
            onDownload={beginDownload}
            onLogin={youtubeLogin}
          />
        )}
        {step === "download" && <DownloadStep progress={progress} onCancel={cancelDownload} />}
        {step === "workspace" && (
          <Workspace result={result} url={url} onNewVideo={() => { setResult(null); setStep("url"); }} />
        )}
      </main>
      {settingsOpen && (
        <SettingsDialog
          onClose={() => setSettingsOpen(false)}
          onSaved={() => setSettingsOpen(false)}
        />
      )}
    </>
  );
}

function DownloadStep({ progress, onCancel }) {
  return (
    <section className="step step-centered">
      <div className="step-panel step-panel-narrow">
        <h1 className="step-title">Загрузка</h1>
        <div className="progress-wrap">
          <p className="progress-msg">{progress.message}</p>
          <progress value={progress.percent} max="100" />
        </div>
        <div className="row step-actions">
          <button type="button" className="secondary" onClick={onCancel}>
            Отмена
          </button>
        </div>
        <LogDetails />
      </div>
    </section>
  );
}

function Workspace({ result, url, onNewVideo }) {
  const overviewRef = useRef(null);
  const [segments, setSegments] = useState(result?.segments ?? []);
  const [analyzedRanges, setAnalyzedRanges] = useState(result?.analyzed_ranges ?? []);
  const [outputDir, setOutputDir] = useState(result?.samples_output_dir ?? "");
  const [mode, setMode] = useState("silence");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [playingIndex, setPlayingIndex] = useState(null);
  const holdRef = useRef({ kind: null, token: 0, base: 0 });
  const visualRef = useRef({ playheadMs: null, startMs: null, playingIndex: null });

  function paint(next) {
    visualRef.current = { ...visualRef.current, ...next };
    overviewRef.current?.setPlayback?.(visualRef.current);
    if (Object.prototype.hasOwnProperty.call(next, "playingIndex")) setPlayingIndex(next.playingIndex);
  }

  function stopHold() {
    holdRef.current.token += 1;
    holdRef.current.kind = null;
    paint({ playheadMs: null, startMs: null, playingIndex: null });
    window.sampler.invoke("stop_playback").catch(() => {});
  }

  const stopRef = useRef(stopHold);
  stopRef.current = stopHold;

  function startScrub(ms) {
    stopHold();
    const token = ++holdRef.current.token;
    holdRef.current.kind = "scrub";
    holdRef.current.base = 0;
    paint({ playheadMs: ms, startMs: ms, playingIndex: null });
    window.sampler.invoke("start_playback", { path: result.source_path, startMs: ms }).catch((err) => {
      if (holdRef.current.token !== token) return;
      stopHold();
      setError(String(err.message || err));
    });
  }

  function startSegment(segment) {
    if (!segment?.file_path) return;
    stopHold();
    const token = ++holdRef.current.token;
    holdRef.current.kind = "segment";
    holdRef.current.base = segment.start_ms;
    paint({ playheadMs: segment.start_ms, startMs: segment.start_ms, playingIndex: segment.index });
    window.sampler.invoke("start_playback", { path: segment.file_path, startMs: 0 }).catch((err) => {
      if (holdRef.current.token !== token) return;
      stopHold();
      setError(String(err.message || err));
    });
  }

  useEffect(() => {
    stopRef.current();
    setSegments(result?.segments ?? []);
    setAnalyzedRanges(result?.analyzed_ranges ?? []);
    setOutputDir(result?.samples_output_dir ?? "");
    setError("");
    setProgress("");
  }, [result]);

  useEffect(() => {
    const offTick = window.sampler.on("playback-tick", (payload) => {
      if (!holdRef.current.kind) return;
      const ms = Number(payload?.ms);
      if (!Number.isFinite(ms)) return;
      paint({ playheadMs: holdRef.current.base + ms });
    });
    const offEnd = window.sampler.on("playback-ended", () => {
      if (holdRef.current.kind) stopRef.current();
    });
    const up = (event) => {
      if (event.button === 0 && holdRef.current.kind) stopRef.current();
    };
    window.addEventListener("mouseup", up);
    return () => {
      offTick();
      offEnd();
      window.removeEventListener("mouseup", up);
      stopRef.current();
    };
  }, []);

  useEffect(() => {
    return window.sampler.on("job-progress", (payload) => {
      if (payload?.step === "analyze") setProgress(payload.message ?? "");
    });
  }, []);

  async function analyze() {
    const selection = overviewRef.current?.getSelection() ?? { startMs: 0, endMs: 0 };
    const pending = subtractRanges(selection, analyzedRanges);
    if (!pending.length) {
      setError("Выделенная область уже проанализирована");
      return;
    }
    setError("");
    setBusy(true);
    setProgress("Анализ…");
    try {
      const settings = await window.sampler.invoke("get_settings");
      const response = await window.sampler.invoke("analyze_youtube_audio", {
        url,
        title: result.title,
        sourcePath: result.source_path,
        samplesDir: settings.samples_dir,
        detection: detectionParams(mode),
        analyzeRanges: pending.map((range) => ({ startMs: range.startMs, endMs: range.endMs })),
        existingSegments: segments,
      });
      setSegments(response.segments ?? []);
      setOutputDir(response.samples_output_dir ?? "");
      setAnalyzedRanges(mergeRanges([...(response.analyzed_ranges ?? []), ...pending]));
      setProgress("Готово");
    } catch (err) {
      const message = String(err.message || err);
      setProgress("");
      if (!message.includes("cancelled")) setError(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="step step-workspace">
      {result?.source_path && (
        <Overview
          ref={overviewRef}
          title={result.title}
          sourcePath={result.source_path}
          durationMs={result.duration_ms}
          segments={segments}
          analyzedRanges={analyzedRanges}
          onShiftScrub={startScrub}
          onSegmentHold={startSegment}
        />
      )}
      <fieldset className="detect-mode">
        <legend>Режим детекции</legend>
        <label className="check">
          <input type="radio" name="mode" checked={mode === "silence"} onChange={() => setMode("silence")} />
          По тишине
        </label>
        <label className="check">
          <input type="radio" name="mode" checked={mode === "onset"} onChange={() => setMode("onset")} />
          По ударам
        </label>
      </fieldset>
      <form
        className="row analyze-row"
        onSubmit={(event) => {
          event.preventDefault();
          analyze();
        }}
      >
        <button type="submit" disabled={busy || !result?.source_path}>
          Анализировать
        </button>
        <button
          type="button"
          className="secondary"
          disabled={!busy}
          onClick={() => window.sampler.invoke("cancel_job")}
        >
          Отмена
        </button>
        <button
          type="button"
          className="secondary"
          onClick={() => {
            stopHold();
            onNewVideo();
          }}
        >
          Другое видео
        </button>
      </form>
      {progress && (
        <div className="progress-wrap">
          <p className="progress-msg">{progress}</p>
        </div>
      )}
      <p className="error">{error}</p>
      {segments.length > 0 && (
        <section className="samples">
          <p className="hint">
            Найдено сэмплов: {segments.length}
            {outputDir ? ` → ${outputDir}` : ""}
          </p>
          <div className="segments-grid">
            {segments.map((segment) => (
              <SegmentCard
                key={segment.index}
                segment={segment}
                playing={playingIndex === segment.index}
                onHoldStart={startSegment}
                onHoldEnd={() => {
                  if (holdRef.current.kind === "segment") stopHold();
                }}
              />
            ))}
          </div>
        </section>
      )}
      <LogDetails />
    </section>
  );
}

function detectionParams(mode) {
  if (mode === "onset") {
    return {
      mode: "onset",
      silence_db: -35,
      silence_min_gap: 0.25,
      min_duration: 0.05,
      max_duration: 3,
      sensitivity: 0.5,
    };
  }
  return {
    mode: "silence",
    silence_db: -35,
    silence_min_gap: 0.25,
    min_duration: 0.1,
    max_duration: 3,
    sensitivity: 0.5,
  };
}

function formatSpan(ms) {
  const seconds = ms / 1000;
  const minutes = Math.floor(seconds / 60);
  const rest = (seconds % 60).toFixed(1);
  return minutes > 0 ? `${minutes}:${rest.padStart(4, "0")}` : `${rest} с`;
}

function SegmentCard({ segment, playing, onHoldStart, onHoldEnd }) {
  const canvasRef = useRef(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth || 260;
    const height = 64;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const peaks = segment.peaks ?? [];
    if (!peaks.length) return;
    const mid = height / 2;
    const half = mid * 0.96;
    const step = peaks.length > 1 ? width / (peaks.length - 1) : 0;
    ctx.strokeStyle = playing ? "#1a1a1a" : "#444";
    ctx.lineWidth = 1;
    ctx.beginPath();
    peaks.forEach((value, index) => {
      const amp = Math.min(1, Math.max(0, value)) * half;
      const x = index * step;
      if (index === 0) ctx.moveTo(x, mid - amp);
      else ctx.lineTo(x, mid - amp);
    });
    ctx.stroke();
    ctx.beginPath();
    peaks.forEach((value, index) => {
      const amp = Math.min(1, Math.max(0, value)) * half;
      const x = index * step;
      if (index === 0) ctx.moveTo(x, mid + amp);
      else ctx.lineTo(x, mid + amp);
    });
    ctx.stroke();
  }, [segment, playing]);

  return (
    <article
      className={playing ? "segment-card playing" : "segment-card"}
      onMouseDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        onHoldStart(segment);
      }}
      onMouseLeave={() => {
        if (playing) onHoldEnd();
      }}
    >
      <div className="segment-header">
        <span className="segment-num">#{segment.index + 1}</span>
        <span className="segment-time">
          {formatSpan(segment.start_ms)} – {formatSpan(segment.end_ms)}
        </span>
        <span className="segment-dur">{formatSpan(segment.duration_ms ?? segment.end_ms - segment.start_ms)}</span>
      </div>
      <canvas ref={canvasRef} className="waveform-canvas" title="Удерживайте для воспроизведения" />
    </article>
  );
}

function LogDetails() {
  const [file, setFile] = useState("");
  const [text, setText] = useState("");

  async function load() {
    setText(await window.sampler.invoke("get_sampler_log_tail", 120));
  }

  useEffect(() => {
    window.sampler.invoke("get_sampler_log_path").then(setFile);
    return window.sampler.on("job-log", () => {
      load();
    });
  }, []);

  return (
    <details className="log-wrap" onToggle={(e) => e.target.open && load()}>
      <summary>Лог ({file})</summary>
      <pre>{text}</pre>
    </details>
  );
}

function FolderField({ label, value, onPick }) {
  return (
    <>
      <label>{label}</label>
      <div className="path-row">
        <input type="text" readOnly value={value} placeholder="Выберите папку…" />
        <button type="button" className="secondary" onClick={onPick}>
          Выбрать
        </button>
      </div>
    </>
  );
}

async function pickInto(channel, setValue) {
  const dir = await window.sampler.invoke(channel);
  if (dir) setValue(dir);
}

function Onboarding({ onDone }) {
  const [downloads, setDownloads] = useState("");
  const [samples, setSamples] = useState("");
  const [error, setError] = useState("");
  const ready = pathsReady(downloads, samples);

  async function continueNext() {
    if (!ready) return;
    setError("");
    try {
      await window.sampler.invoke("save_app_settings", {
        downloads_dir: downloads.trim(),
        samples_dir: samples.trim(),
      });
      onDone();
    } catch (err) {
      setError(String(err));
    }
  }

  return (
    <section className="step step-centered">
      <div className="step-panel">
        <h1 className="step-title">Добро пожаловать</h1>
        <p className="hint">Укажите папки для работы приложения</p>
        <FolderField
          label="Папка для скачанных файлов"
          value={downloads}
          onPick={() => pickInto("pick_downloads_folder", setDownloads)}
        />
        <FolderField
          label="Папка для сэмплов"
          value={samples}
          onPick={() => pickInto("pick_samples_folder", setSamples)}
        />
        <div className="row step-actions">
          <button type="button" disabled={!ready} onClick={continueNext}>
            Продолжить
          </button>
        </div>
        <p className="error">{error}</p>
      </div>
    </section>
  );
}

function UrlStep({ url, error, loggedIn, loginStatus, loginBusy, onUrl, onDownload, onLogin }) {
  return (
    <section className="step step-centered">
      <div className="step-panel step-panel-narrow">
        <h1 className="step-title">Ссылка на видео</h1>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onDownload();
          }}
        >
          <input
            type="url"
            className="url-input"
            placeholder="https://www.youtube.com/watch?v=…"
            autoFocus
            value={url}
            onChange={(e) => onUrl(e.target.value)}
          />
        </form>
        <p className="hint">Enter — начать загрузку</p>
        <button type="button" className="youtube-login-btn" disabled={loginBusy} onClick={onLogin}>
          YouTube login
          <span className={loggedIn ? "youtube-login-check visible" : "youtube-login-check"}>✓</span>
        </button>
        <p className="login-status">{loginStatus}</p>
        <p className="error">{error}</p>
      </div>
    </section>
  );
}

function SettingsDialog({ onClose, onSaved }) {
  const ref = useRef(null);
  const [downloads, setDownloads] = useState("");
  const [samples, setSamples] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    const dialog = ref.current;
    let alive = true;
    window.sampler.invoke("get_settings").then((settings) => {
      if (!alive) return;
      setDownloads((current) => current || settings.downloads_dir || "");
      setSamples((current) => current || settings.samples_dir || "");
    });
    dialog.showModal();
    const onCancel = (e) => {
      e.preventDefault();
      onClose();
    };
    dialog.addEventListener("cancel", onCancel);
    return () => {
      alive = false;
      dialog.removeEventListener("cancel", onCancel);
      if (dialog.open) dialog.close();
    };
  }, []);

  async function save(e) {
    e.preventDefault();
    if (!pathsReady(downloads, samples)) {
      setError("Укажите обе папки");
      return;
    }
    setError("");
    try {
      await window.sampler.invoke("save_app_settings", {
        downloads_dir: downloads.trim(),
        samples_dir: samples.trim(),
      });
      onSaved();
    } catch (err) {
      setError(String(err));
    }
  }

  return (
    <dialog ref={ref} className="settings-modal">
      <form onSubmit={save}>
        <h2>Настройки</h2>
        <FolderField
          label="Папка для скачанных файлов"
          value={downloads}
          onPick={() => pickInto("pick_downloads_folder", setDownloads)}
        />
        <FolderField
          label="Папка для сэмплов"
          value={samples}
          onPick={() => pickInto("pick_samples_folder", setSamples)}
        />
        <div className="row modal-actions">
          <button type="submit">Сохранить</button>
          <button type="button" onClick={onClose}>
            Отмена
          </button>
        </div>
        <p className="error">{error}</p>
      </form>
    </dialog>
  );
}
