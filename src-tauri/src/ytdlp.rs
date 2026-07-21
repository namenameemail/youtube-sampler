use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::time::Instant;

use tauri::AppHandle;
use tauri::Emitter;

use crate::job_log;

fn find_in_path(name: &str) -> Option<PathBuf> {
    let out = Command::new("which").arg(name).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if path.is_empty() {
        None
    } else {
        Some(PathBuf::from(path))
    }
}

fn find_node() -> Option<PathBuf> {
    if let Some(path) = find_in_path("node") {
        return Some(path);
    }
    if let Ok(home) = std::env::var("HOME") {
        let nvm = PathBuf::from(home).join(".nvm/versions/node");
        if let Ok(entries) = std::fs::read_dir(nvm) {
            let mut versions: Vec<PathBuf> = entries
                .filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            versions.sort();
            for dir in versions.into_iter().rev() {
                let node = dir.join("bin/node");
                if node.is_file() {
                    return Some(node);
                }
            }
        }
    }
    for path in ["/usr/bin/node", "/usr/local/bin/node"] {
        let p = PathBuf::from(path);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

pub fn js_runtime_args() -> Vec<String> {
    if let Some(path) = find_node() {
        return vec![
            "--js-runtimes".into(),
            format!("node:{}", path.display()),
        ];
    }
    if let Some(path) = find_in_path("deno") {
        return vec![
            "--js-runtimes".into(),
            format!("deno:{}", path.display()),
        ];
    }
    Vec::new()
}

pub fn cookies_path() -> PathBuf {
    job_log::init().parent().unwrap().join("youtube.cookies.txt")
}

pub fn clear_cookie_cache() {
    let path = cookies_path();
    if path.is_file() {
        let display = path.display().to_string();
        let _ = fs::remove_file(&path);
        job_log::write(&format!("[cookies] cleared {display}"));
    }
}

pub fn cookie_auth_args(use_auth: bool, browser: Option<&str>) -> Vec<String> {
    if !use_auth {
        return Vec::new();
    }
    let path = cookies_path();
    if path.is_file() {
        return vec![
            "--cookies".into(),
            path.to_string_lossy().into(),
        ];
    }
    cookie_auth_args_force_browser(use_auth, browser)
}

pub fn cookie_auth_args_force_browser(use_auth: bool, browser: Option<&str>) -> Vec<String> {
    if !use_auth {
        return Vec::new();
    }
    let path = cookies_path();
    vec![
        "--cookies-from-browser".into(),
        browser.unwrap_or("chrome").into(),
        "--cookies".into(),
        path.to_string_lossy().into(),
    ]
}

pub fn cookies_from_cache(use_auth: bool) -> bool {
    use_auth && cookies_path().is_file()
}

pub fn stage_label(phase: &str) -> String {
    match phase {
        "cookies read" => "Читаем cookies".into(),
        "cookies" => "Cookies готовы".into(),
        "webpage" => "Страница YouTube".into(),
        "player api" => "API плеера".into(),
        "player js" => "Загрузка player".into(),
        "js challenge" => "Проверка YouTube".into(),
        "m3u8" => "Поток m3u8".into(),
        "formats selected" => "Форматы получены".into(),
        "bytes start" => "Скачивание файла".into(),
        "extract_audio" => "Извлечение аудио…".into(),
        "merger" => "Склейка потоков…".into(),
        "ffmpeg" => "Постобработка…".into(),
        "json ready" => "Разбор форматов".into(),
        "process" => "Обработка клипов".into(),
        "merge" => "Склейка".into(),
        "save" => "Сохранение".into(),
        "probe_start" => "Проверка качества".into(),
        "merge_start" => "Начало".into(),
        "done" => "Готово".into(),
        _ => phase.into(),
    }
}

pub fn emit_stage(app: &AppHandle, context: &str, phase: &str) {
    let message = stage_label(phase);
    job_log::write(&format!("[stage/{context}] {message}"));
    let _ = app.emit(
        "job-stage",
        serde_json::json!({
            "context": context,
            "message": message,
        }),
    );
}

pub fn log_ytdlp_line(
    app: &AppHandle,
    context: &str,
    started: Instant,
    line: &str,
    bytes_started: &mut bool,
) {
    let ms = started.elapsed().as_millis();
    if line.starts_with("Extracting cookies") {
        emit_stage(app, context, "cookies read");
        job_log::write_app(app, &format!("[{context}] +{ms}ms cookies: reading"));
    } else if line.starts_with("Extracted ") {
        emit_stage(app, context, "cookies");
        job_log::write_app(app, &format!("[{context}] +{ms}ms cookies: {line}"));
    } else if line.contains(": Downloading webpage") {
        emit_stage(app, context, "webpage");
        job_log::write_app(app, &format!("[{context}] +{ms}ms webpage"));
    } else if line.contains(": Downloading tv ") || line.contains(": Downloading android ") {
        emit_stage(app, context, "player api");
        job_log::write_app(app, &format!("[{context}] +{ms}ms player api"));
    } else if line.contains(": Downloading player ") {
        emit_stage(app, context, "player js");
        job_log::write_app(app, &format!("[{context}] +{ms}ms player js"));
    } else if line.contains("Solving JS challenges") {
        emit_stage(app, context, "js challenge");
        job_log::write_app(app, &format!("[{context}] +{ms}ms js challenge"));
    } else if line.contains(": Downloading m3u8") {
        emit_stage(app, context, "m3u8");
        job_log::write_app(app, &format!("[{context}] +{ms}ms m3u8"));
    } else if line.starts_with("[info]") {
        emit_stage(app, context, "formats selected");
        job_log::write_app(app, &format!("[{context}] +{ms}ms formats selected"));
    } else if line.contains("[download]") && !*bytes_started {
        *bytes_started = true;
        emit_stage(app, context, "bytes start");
        job_log::write_app(app, &format!("[{context}] +{ms}ms bytes start"));
    } else if line.contains("[ExtractAudio]") {
        emit_stage(app, context, "extract_audio");
        job_log::write_app(app, &format!("[{context}] +{ms}ms extract audio"));
    } else if line.contains("[Merger]") {
        emit_stage(app, context, "merger");
        job_log::write_app(app, &format!("[{context}] +{ms}ms merger"));
    } else if line.contains("[ffmpeg]") || line.contains("Deleting original file") {
        emit_stage(app, context, "ffmpeg");
        job_log::write_app(app, &format!("[{context}] +{ms}ms postprocess"));
    }
}
