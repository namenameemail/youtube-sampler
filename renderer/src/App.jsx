import { useEffect, useState } from "react";
import "./App.css";

export default function App() {
  const [ping, setPing] = useState("");
  const [progress, setProgress] = useState("");

  useEffect(() => {
    const off = window.sampler.on("job-progress", (payload) => {
      setProgress(payload.message ?? "");
    });
    window.sampler.invoke("ping").then(setPing);
    return off;
  }, []);

  return (
    <>
      <h1 className="title">YouTube Sampler</h1>
      <p className="status">
        {ping}
        {progress ? ` · ${progress}` : ""}
      </p>
    </>
  );
}
