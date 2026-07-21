use std::path::{Path, PathBuf};
use std::time::Instant;

use regex::Regex;
use serde::Deserialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_shell::process::CommandEvent;
use tauri_plugin_shell::ShellExt;

use crate::formats::ytdlp_format;
use crate::job_log;
use crate::state::AppState;
use crate::youtube_auth;
use crate::ytdlp;

#[derive(Debug, Clone, Deserialize)]
pub struct DownloadAuth {
    pub use_browser_auth: bool,
    pub browser: Option<String>,
}

fn sidecar(app: &AppHandle, name: &str) -> Result<tauri_plugin_shell::process::Command, String> {
    app.shell()
        .sidecar(name)
        .map_err(|_| format!("sidecar {name} not found, run scripts/fetch-binaries.sh"))
}

fn emit_progress(app: &AppHandle, step: &str, message: &str, percent: Option<f32>) {
    let _ = app.emit(
        "job-progress",
        serde_json::json!({
            "step": step,
            "message": message,
            "percent": percent,
        }),
    );
}

fn parse_percent(line: &str) -> Option<f32> {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(\d+(?:\.\d+)?)%").unwrap());
    re.captures(line)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse().ok())
}

fn postprocess_status(line: &str) -> Option<&'static str> {
    if line.contains("[ExtractAudio]") {
        Some("Извлечение аудио…")
    } else if line.contains("[Merger]") {
        Some("Склейка потоков…")
    } else if line.contains("[VideoRemuxer]") || line.contains("[Fixup") {
        Some("Фиксация файла…")
    } else if line.contains("[ffmpeg]") || line.contains("Deleting original file") {
        Some("Постобработка…")
    } else {
        None
    }
}

fn handle_ytdlp_progress(
    app: &AppHandle,
    line: &str,
    progress_base: f32,
    progress_span: f32,
    first_progress: &mut bool,
) {
    if let Some(msg) = postprocess_status(line) {
        emit_progress(
            app,
            "postprocess",
            msg,
            Some(progress_base + progress_span),
        );
        return;
    }
    if !(line.contains("[download]") || line.contains('%')) {
        return;
    }
    let Some(pct) = parse_percent(line) else {
        return;
    };
    if !*first_progress {
        *first_progress = true;
    }
    let overall = progress_base + progress_span * (pct / 100.0).min(1.0);
    let message = if pct >= 100.0 {
        "Обработка аудио…".to_string()
    } else {
        format!("Скачивание: {pct:.0}%")
    };
    let step = if pct >= 100.0 { "postprocess" } else { "download" };
    emit_progress(app, step, &message, Some(overall));
}

pub async fn download_video(
    app: &AppHandle,
    state: &AppState,
    url: &str,
    output_dir: &Path,
    label: &str,
    auth: &DownloadAuth,
    quality: &str,
    progress_base: f32,
    progress_span: f32,
) -> Result<PathBuf, String> {
    download_video_inner(
        app, state, url, output_dir, label, auth, quality, progress_base, progress_span, None,
    )
    .await
}

pub async fn download_video_or_cached(
    app: &AppHandle,
    state: &AppState,
    url: &str,
    output_dir: &Path,
    video_id: &str,
    label: &str,
    auth: &DownloadAuth,
    quality: &str,
    progress_base: f32,
    progress_span: f32,
) -> Result<(PathBuf, bool), String> {
    if let Some(existing) = crate::paths::find_existing_download(output_dir, video_id) {
        job_log::write_app(
            app,
            &format!("[{label}] cache hit -> {}", existing.display()),
        );
        emit_progress(
            app,
            "download",
            &format!("Аудио уже в Downloads ({video_id})"),
            Some(progress_base + progress_span),
        );
        return Ok((existing, true));
    }
    let path = download_video_inner(
        app, state, url, output_dir, label, auth, quality, progress_base, progress_span,
        Some(video_id),
    )
    .await?;
    Ok((path, false))
}

async fn download_video_inner(
    app: &AppHandle,
    state: &AppState,
    url: &str,
    output_dir: &Path,
    label: &str,
    auth: &DownloadAuth,
    quality: &str,
    progress_base: f32,
    progress_span: f32,
    video_id: Option<&str>,
) -> Result<PathBuf, String> {
    if state.is_cancelled() {
        return Err("cancelled".into());
    }

    std::fs::create_dir_all(output_dir).map_err(|e| e.to_string())?;
    let output_template = output_dir.join("%(id)s.%(ext)s");
    let format = ytdlp_format(quality);
    let audio_only = quality == "audio";

    let mut args = ytdlp::js_runtime_args();
    args.extend([
        "-f".into(),
        format,
        "--newline".into(),
        "--progress".into(),
        "--no-playlist".into(),
        "-o".into(),
        output_template.to_string_lossy().to_string(),
    ]);

    if audio_only {
        args.extend(["--extract-audio".into(), "--audio-format".into(), "m4a".into()]);
    } else {
        args.extend(["--merge-output-format".into(), "mp4".into()]);
    }

    args.extend(ytdlp::cookie_auth_args(
        auth.use_browser_auth,
        auth.browser.as_deref(),
    ));

    args.push(url.to_string());

    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    job_log::write_app(
        app,
        &format!(
            "[{label}] download queued url={url} quality={quality} browser_auth={}",
            auth.use_browser_auth
        ),
    );
    job_log::write_app(
        app,
        &format!("[{label}] cmd: {}", job_log::format_cmd("yt-dlp", &arg_refs)),
    );

    let mut cmd = sidecar(app, "yt-dlp")?;
    cmd = cmd.args(args);

    let spawn_started = Instant::now();
    let (mut rx, child) = cmd.spawn().map_err(|e| {
        job_log::write_app(app, &format!("[{label}] spawn failed: {e}"));
        e.to_string()
    })?;
    job_log::write_app(
        app,
        &format!(
            "[{label}] spawn ok in {}ms",
            spawn_started.elapsed().as_millis()
        ),
    );
    state.set_child(Some(child));

    emit_progress(
        app,
        "download",
        "Скачивание аудио…",
        Some(progress_base),
    );

    let started = Instant::now();
    let mut first_output = false;
    let mut first_progress = false;
    let mut bytes_started = false;
    let mut stderr_lines: Vec<String> = Vec::new();

    let result = async {
        while let Some(event) = rx.recv().await {
            if state.is_cancelled() {
                return Err("cancelled".into());
            }
            match event {
                CommandEvent::Stdout(line) => {
                    let text = String::from_utf8_lossy(&line);
                    if !first_output {
                        first_output = true;
                        job_log::write_app(
                            app,
                            &format!(
                                "[{label}] first output in {}ms",
                                started.elapsed().as_millis()
                            ),
                        );
                    }
                    for part in text.lines() {
                        if part.trim().is_empty() {
                            continue;
                        }
                        job_log::write(&format!("[{label}] {part}"));
                        ytdlp::log_ytdlp_line(app, "download", started, part, &mut bytes_started);
                        handle_ytdlp_progress(
                            app,
                            part,
                            progress_base,
                            progress_span,
                            &mut first_progress,
                        );
                    }
                }
                CommandEvent::Stderr(line) => {
                    let text = String::from_utf8_lossy(&line);
                    if !first_output {
                        first_output = true;
                        job_log::write_app(
                            app,
                            &format!(
                                "[{label}] first output in {}ms",
                                started.elapsed().as_millis()
                            ),
                        );
                    }
                    for part in text.lines() {
                        if part.trim().is_empty() {
                            continue;
                        }
                        stderr_lines.push(part.to_string());
                        if stderr_lines.len() > 80 {
                            stderr_lines.remove(0);
                        }
                        job_log::write(&format!("[{label}] {part}"));
                        ytdlp::log_ytdlp_line(app, "download", started, part, &mut bytes_started);
                        handle_ytdlp_progress(
                            app,
                            part,
                            progress_base,
                            progress_span,
                            &mut first_progress,
                        );
                    }
                }
                CommandEvent::Terminated(payload) => {
                    if payload.code.unwrap_or(1) != 0 {
                        let tail = job_log::fail_tail(&stderr_lines, 12);
                        job_log::write_app(
                            app,
                            &format!(
                                "[{label}] failed code={:?} after {}ms",
                                payload.code,
                                started.elapsed().as_millis()
                            ),
                        );
                        let msg = if payload.code == Some(1)
                            && stderr_lines.iter().any(|l| youtube_auth::is_auth_error(l))
                        {
                            "нужен вход в YouTube — нажмите «YouTube login»".to_string()
                        } else if payload.code == Some(1) {
                            format!(
                                "download failed (age-restricted? enable browser cookies)\n{tail}"
                            )
                        } else {
                            format!("yt-dlp [{label}] code {:?}\n{tail}", payload.code)
                        };
                        return Err(job_log::append_file_note(&msg));
                    }
                }
                _ => {}
            }
        }

        let path = resolve_downloaded_file(output_dir, video_id)
            .ok_or_else(|| {
                if let Some(id) = video_id {
                    format!("downloaded file not found for video id {id}")
                } else {
                    "downloaded file not found".into()
                }
            })?;
        emit_progress(
            app,
            "download",
            "Скачивание завершено",
            Some(progress_base + progress_span),
        );
        job_log::write_app(
            app,
            &format!(
                "[{label}] done in {}ms -> {}",
                started.elapsed().as_millis(),
                path.display()
            ),
        );
        Ok(path)
    }
    .await;

    state.set_child(None);
    result
}

fn resolve_downloaded_file(dir: &Path, video_id: Option<&str>) -> Option<PathBuf> {
    if let Some(id) = video_id {
        if let Some(path) = crate::paths::find_existing_download(dir, id) {
            return Some(path);
        }
    }
    find_media_file(dir)
}

fn find_media_file(dir: &Path) -> Option<PathBuf> {
    let mut best: Option<(u64, PathBuf)> = None;
    for entry in std::fs::read_dir(dir).ok()? {
        let entry = entry.ok()?;
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if !matches!(
            ext,
            "mp4" | "mkv" | "webm" | "mov" | "m4a" | "mp3" | "opus" | "aac" | "wav"
        ) {
            continue;
        }
        let size = entry.metadata().ok()?.len();
        if best.as_ref().map(|(s, _)| size > *s).unwrap_or(true) {
            best = Some((size, path));
        }
    }
    best.map(|(_, p)| p)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_prefers_video_id_over_largest() {
        let dir = std::env::temp_dir().join("youtube-sampler-resolve-test");
        let _ = std::fs::create_dir_all(&dir);
        std::fs::write(dir.join("target.m4a"), b"x").unwrap();
        std::fs::write(dir.join("other.m4a"), vec![0u8; 9999]).unwrap();
        let p = resolve_downloaded_file(&dir, Some("target")).unwrap();
        assert!(p.to_string_lossy().ends_with("target.m4a"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
