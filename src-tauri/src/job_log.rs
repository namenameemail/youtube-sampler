use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

use tauri::{AppHandle, Emitter};

static LOG_MUTEX: Mutex<()> = Mutex::new(());

pub fn init() -> PathBuf {
    let dir = std::env::temp_dir().join("youtube-sampler");
    let _ = fs::create_dir_all(&dir);
    dir.join("sampler.log")
}

pub fn path() -> PathBuf {
    init()
}

pub fn write(msg: &str) {
    let log_path = init();
    let Ok(_guard) = LOG_MUTEX.lock() else {
        return;
    };
    let ts = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
    if let Ok(mut f) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
    {
        let _ = writeln!(f, "[{ts}] {msg}");
    }
}

pub fn section(title: &str) {
    write(&format!("\n=== {title} ==="));
}

pub fn tail_lines(n: usize) -> String {
    let log_path = init();
    let Ok(text) = fs::read_to_string(&log_path) else {
        return String::new();
    };
    let lines: Vec<&str> = text.lines().collect();
    if lines.len() <= n {
        return lines.join("\n");
    }
    lines[lines.len() - n..].join("\n")
}

pub fn format_cmd(name: &str, args: &[&str]) -> String {
    let joined = args
        .iter()
        .map(|a| {
            if a.contains(' ') {
                format!("'{a}'")
            } else {
                (*a).to_string()
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    format!("{name} {joined}")
}

pub fn fail_tail(lines: &[String], n: usize) -> String {
    if lines.is_empty() {
        return "no stderr output".into();
    }
    let start = lines.len().saturating_sub(n);
    lines[start..].join("\n")
}

pub fn log_path_display() -> String {
    path().display().to_string()
}

pub fn write_app(app: &AppHandle, msg: &str) {
    write(msg);
    let _ = app.emit("job-log", serde_json::json!({ "message": msg }));
}

pub fn append_file_note(err: &str) -> String {
    format!("{err}\n\nЛог: {}", log_path_display())
}
