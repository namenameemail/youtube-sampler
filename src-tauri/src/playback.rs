use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use hound::{WavReader, WavSpec};
use rodio::{buffer::SamplesBuffer, OutputStream, OutputStreamHandle, Sink};
use tauri::{AppHandle, Emitter};

enum PlaybackCommand {
    Preload {
        path: PathBuf,
        reply: Sender<Result<(), String>>,
    },
    Start {
        path: PathBuf,
        start_ms: u64,
        app: AppHandle,
    },
    Stop,
}

#[derive(Clone)]
pub struct PlaybackManager {
    tx: Sender<PlaybackCommand>,
    generation: Arc<AtomicU64>,
}

impl PlaybackManager {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || run_audio_thread(rx));
        Self {
            tx,
            generation: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn stop(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let _ = self.tx.send(PlaybackCommand::Stop);
    }

    pub fn preload(&self, path: &Path) -> Result<(), String> {
        let (reply, rx) = mpsc::channel();
        self.tx
            .send(PlaybackCommand::Preload {
                path: path.to_path_buf(),
                reply,
            })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn start(&self, app: &AppHandle, path: &Path, start_ms: u64) -> Result<(), String> {
        self.stop();
        self.tx
            .send(PlaybackCommand::Start {
                path: path.to_path_buf(),
                start_ms,
                app: app.clone(),
            })
            .map_err(|e| e.to_string())
    }
}

struct SourceCache {
    path: PathBuf,
    spec: WavSpec,
    samples: Arc<Vec<i16>>,
}

struct AudioThreadState {
    cache: Option<SourceCache>,
    session: Option<PlaybackSession>,
}

struct PlaybackSession {
    playing: Arc<AtomicBool>,
    tick: thread::JoinHandle<()>,
    sink: Arc<Mutex<Sink>>,
}

fn run_audio_thread(rx: mpsc::Receiver<PlaybackCommand>) {
    let (_stream, handle) = match OutputStream::try_default() {
        Ok(v) => v,
        Err(_) => return,
    };
    let mut state = AudioThreadState {
        cache: None,
        session: None,
    };

    for cmd in rx {
        match cmd {
            PlaybackCommand::Preload { path, reply } => {
                let result = load_cache(&mut state.cache, &path).map(|_| ());
                let _ = reply.send(result);
            }
            PlaybackCommand::Stop => stop_session(&mut state.session),
            PlaybackCommand::Start {
                path,
                start_ms,
                app,
            } => {
                stop_session(&mut state.session);
                state.session = start_session(&handle, &mut state.cache, path, start_ms, app).ok();
            }
        }
    }
}

fn load_cache(cache: &mut Option<SourceCache>, path: &Path) -> Result<(WavSpec, Arc<Vec<i16>>), String> {
    if let Some(entry) = cache {
        if entry.path == path {
            return Ok((entry.spec, Arc::clone(&entry.samples)));
        }
    }

    let mut reader = WavReader::open(path).map_err(|e| e.to_string())?;
    let spec = reader.spec();
    let samples: Result<Vec<i16>, _> = reader.into_samples().collect();
    let samples = Arc::new(samples.map_err(|e| e.to_string())?);
    *cache = Some(SourceCache {
        path: path.to_path_buf(),
        spec,
        samples: Arc::clone(&samples),
    });
    Ok((spec, samples))
}

fn stop_session(session: &mut Option<PlaybackSession>) {
    let Some(active) = session.take() else {
        return;
    };
    active.playing.store(false, Ordering::SeqCst);
    if let Ok(sink) = active.sink.lock() {
        sink.stop();
    }
    let _ = active.tick.join();
}

fn start_session(
    handle: &OutputStreamHandle,
    cache: &mut Option<SourceCache>,
    path: PathBuf,
    start_ms: u64,
    app: AppHandle,
) -> Result<PlaybackSession, String> {
    let (spec, samples) = load_cache(cache, &path)?;
    let sample_idx = (start_ms as u128 * spec.sample_rate as u128 / 1000)
        .min(samples.len() as u128) as usize;
    let chunk = samples[sample_idx..].to_vec();

    let sink = Sink::try_new(handle).map_err(|e| e.to_string())?;
    sink.append(SamplesBuffer::new(spec.channels, spec.sample_rate, chunk));

    let sink = Arc::new(Mutex::new(sink));
    let playing = Arc::new(AtomicBool::new(true));
    let playing_tick = Arc::clone(&playing);
    let sink_tick = Arc::clone(&sink);
    let started_at = Instant::now();
    let tick = thread::spawn(move || {
        loop {
            thread::sleep(Duration::from_millis(50));
            if !playing_tick.load(Ordering::SeqCst) {
                break;
            }
            let empty = sink_tick.lock().map(|s| s.empty()).unwrap_or(true);
            if empty {
                let _ = app.emit("playback-ended", ());
                break;
            }
            let ms = start_ms + started_at.elapsed().as_millis() as u64;
            let _ = app.emit("playback-tick", serde_json::json!({ "ms": ms }));
        }
    });

    Ok(PlaybackSession {
        playing,
        tick,
        sink,
    })
}
