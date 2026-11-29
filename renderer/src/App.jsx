import { useEffect, useRef, useState } from "react";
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

  useEffect(() => {
    window.sampler.invoke("get_settings").then((settings) => {
      setStep(initialStep(settings));
    });
  }, []);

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
        {step === "url" && <UrlStep />}
        {step === "download" && <EmptyStep title="Загрузка" />}
        {step === "workspace" && <EmptyStep title="" workspace />}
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

function EmptyStep({ title, workspace }) {
  return (
    <section className={workspace ? "step step-workspace" : "step step-centered"}>
      {title ? <h1 className="step-title">{title}</h1> : null}
    </section>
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

function UrlStep() {
  return (
    <section className="step step-centered">
      <div className="step-panel step-panel-narrow">
        <h1 className="step-title">Ссылка на видео</h1>
        <input
          type="url"
          className="url-input"
          placeholder="https://www.youtube.com/watch?v=…"
          autoFocus
          onKeyDown={(e) => {
            if (e.key === "Enter") e.preventDefault();
          }}
        />
        <p className="hint">Enter — начать загрузку</p>
        <button type="button" className="youtube-login-btn">
          YouTube login
        </button>
        <p className="error"></p>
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
