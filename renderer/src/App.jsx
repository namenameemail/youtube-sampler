import { useEffect, useState } from "react";
import "./App.css";

export default function App() {
  const [ping, setPing] = useState("");
  const [progress, setProgress] = useState("");
  const [settings, setSettings] = useState(null);
  const [picked, setPicked] = useState("");

  useEffect(() => {
    const off = window.sampler.on("job-progress", (payload) => {
      setProgress(payload.message ?? "");
    });
    window.sampler.invoke("ping").then(setPing);
    window.sampler.invoke("get_settings").then(setSettings);
    return off;
  }, []);

  async function pick(channel) {
    const dir = await window.sampler.invoke(channel);
    setPicked(dir ?? "");
  }

  return (
    <>
      <h1 className="title">YouTube Sampler</h1>
      <p className="status">
        {ping}
        {progress ? ` · ${progress}` : ""}
      </p>
      <p className="status">{settings?.downloads_dir ?? ""}</p>
      <p className="status">{settings?.samples_dir ?? ""}</p>
      <p className="status">{picked}</p>
      <div className="row">
        <button type="button" onClick={() => pick("pick_downloads_folder")}>
          Загрузки
        </button>
        <button type="button" onClick={() => pick("pick_samples_folder")}>
          Сэмплы
        </button>
      </div>
    </>
  );
}
