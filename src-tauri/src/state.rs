use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tauri_plugin_shell::process::CommandChild;
use uuid::Uuid;

use crate::playback::PlaybackManager;

pub struct AppState {
    pub cancel: Arc<AtomicBool>,
    pub active_job: Mutex<Option<Uuid>>,
    pub child: Mutex<Option<CommandChild>>,
    pub playback: PlaybackManager,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            cancel: Arc::new(AtomicBool::new(false)),
            active_job: Mutex::new(None),
            child: Mutex::new(None),
            playback: PlaybackManager::new(),
        }
    }

    pub fn reset_cancel(&self) {
        self.cancel.store(false, Ordering::SeqCst);
    }

    pub fn request_cancel(&self) {
        self.cancel.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.child.lock() {
            if let Some(child) = guard.take() {
                let _ = child.kill();
            }
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }

    pub fn set_child(&self, child: Option<CommandChild>) {
        if let Ok(mut guard) = self.child.lock() {
            *guard = child;
        }
    }
}

pub fn job_dir(job_id: Uuid) -> PathBuf {
    std::env::temp_dir()
        .join("youtube-sampler")
        .join(job_id.to_string())
}
