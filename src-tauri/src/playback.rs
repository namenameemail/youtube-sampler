use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use hound::{WavReader, WavSpec};
use rodio::{OutputStream, OutputStreamHandle, Sink, Source};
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
    sink: Arc<Mutex<Sink>>,
}

struct OffsetSamples {
    samples: Arc<Vec<i16>>,
    pos: usize,
    channels: u16,
    sample_rate: u32,
}

impl Iterator for OffsetSamples {
    type Item = i16;

    fn next(&mut self) -> Option<Self::Item> {
        if self.pos >= self.samples.len() {
            return None;
        }
        let sample = self.samples[self.pos];
        self.pos += 1;
        Some(sample)
    }
}

impl Source for OffsetSamples {
    fn current_frame_len(&self) -> Option<usize> {
        None
    }

    fn channels(&self) -> u16 {
        self.channels
    }

    fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    fn total_duration(&self) -> Option<Duration> {
        let remaining = self.samples.len().saturating_sub(self.pos);
        if remaining == 0 || self.channels == 0 || self.sample_rate == 0 {
            return Some(Duration::ZERO);
        }
        let frames = remaining / self.channels as usize;
        Some(Duration::from_secs_f64(
            frames as f64 / self.sample_rate as f64,
        ))
    }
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

fn load_cache(
    cache: &mut Option<SourceCache>,
    path: &Path,
) -> Result<(WavSpec, Arc<Vec<i16>>), String> {
    if let Some(entry) = cache {
        if entry.path == path {
            return Ok((entry.spec, Arc::clone(&entry.samples)));
        }
    }

    let reader = WavReader::open(path).map_err(|e| e.to_string())?;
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
    };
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

    let sink = Sink::try_new(handle).map_err(|e| e.to_string())?;
    sink.append(OffsetSamples {
        samples: Arc::clone(&samples),
        pos: sample_idx,
        channels: spec.channels,
        sample_rate: spec.sample_rate,
    });

    let sink = Arc::new(Mutex::new(sink));
    let playing = Arc::new(AtomicBool::new(true));
    let playing_tick = Arc::clone(&playing);
    let sink_tick = Arc::clone(&sink);
    let started_at = Instant::now();
    thread::spawn(move || {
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

    Ok(PlaybackSession { playing, sink })
}
