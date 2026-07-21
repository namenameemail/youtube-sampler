use std::time::Instant;

use crate::job_log;
use crate::youtube_auth;
use crate::ytdlp;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;
use tauri_plugin_shell::process::CommandEvent;
use tauri_plugin_shell::ShellExt;

#[derive(Debug, Clone, Deserialize)]
pub struct ProbeAuthOptions {
    pub use_browser_auth: bool,
    pub browser: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct VideoProbe {
    pub title: String,
    pub heights: Vec<u32>,
}

fn sidecar(app: &AppHandle, name: &str) -> Result<tauri_plugin_shell::process::Command, String> {
    app.shell()
        .sidecar(name)
        .map_err(|_| format!("sidecar {name} not found"))
}

fn extract_heights(json: &Value) -> Vec<u32> {
    let Some(formats) = json.get("formats").and_then(|f| f.as_array()) else {
        return Vec::new();
    };

    let mut heights: Vec<u32> = formats
        .iter()
        .filter(|f| f.get("vcodec").and_then(|v| v.as_str()) != Some("none"))
        .filter_map(|f| f.get("height").and_then(|h| h.as_u64()).map(|h| h as u32))
        .filter(|h| *h > 0)
        .collect();

    heights.sort_by(|a, b| b.cmp(a));
    heights.dedup();
    heights
}

fn has_audio(json: &Value) -> bool {
    let Some(formats) = json.get("formats").and_then(|f| f.as_array()) else {
        return false;
    };
    formats.iter().any(|f| {
        f.get("acodec").and_then(|v| v.as_str()) != Some("none")
    })
}

async fn fetch_json(
    app: &AppHandle,
    url: &str,
    auth: &ProbeAuthOptions,
) -> Result<Value, String> {
    if auth.use_browser_auth && ytdlp::cookies_from_cache(true) {
        match fetch_json_once(app, url, auth, false).await {
            Ok(json) => return Ok(json),
            Err(e) if auth_error_message(&e) => {
                job_log::write_app(app, "[probe] stale cookie cache, retry from browser");
                ytdlp::clear_cookie_cache();
            }
            Err(e) => return Err(e),
        }
    }
    fetch_json_once(app, url, auth, true).await
}

fn auth_error_message(msg: &str) -> bool {
    msg.contains("нужен вход")
        || msg.contains("Sign in to confirm")
        || msg.contains("inappropriate for some users")
}

async fn fetch_json_once(
    app: &AppHandle,
    url: &str,
    auth: &ProbeAuthOptions,
    force_browser: bool,
) -> Result<Value, String> {
    let started = Instant::now();
    ytdlp::emit_stage(app, "probe", "probe_start");
    let from_cache = auth.use_browser_auth && !force_browser && ytdlp::cookies_from_cache(true);
    let mut args = ytdlp::js_runtime_args();
    args.extend([
        "-j".into(),
        "--no-playlist".into(),
        "--no-warnings".into(),
    ]);
    args.extend(if force_browser {
        ytdlp::cookie_auth_args_force_browser(auth.use_browser_auth, auth.browser.as_deref())
    } else {
        ytdlp::cookie_auth_args(auth.use_browser_auth, auth.browser.as_deref())
    });

    args.push(url.to_string());

    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    job_log::write_app(
        app,
        &format!(
            "[probe] start url={url} browser_auth={} cached={} cmd: {}",
            auth.use_browser_auth,
            from_cache,
            job_log::format_cmd("yt-dlp", &arg_refs)
        ),
    );

    let spawn_at = Instant::now();
    let cmd = sidecar(app, "yt-dlp")?.args(arg_refs);
    let (mut rx, _child) = cmd.spawn().map_err(|e| e.to_string())?;
    job_log::write_app(
        app,
        &format!("[probe] spawn ok in {}ms", spawn_at.elapsed().as_millis()),
    );

    let mut stdout = String::new();
    let mut first_output = false;
    let mut bytes_started = false;

    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stdout(line) => {
                let text = String::from_utf8_lossy(&line);
                if !first_output {
                    first_output = true;
                    job_log::write_app(
                        app,
                        &format!(
                            "[probe] first output in {}ms",
                            started.elapsed().as_millis()
                        ),
                    );
                }
                for part in text.lines() {
                    if part.trim().is_empty() {
                        continue;
                    }
                    if part.starts_with('{') {
                        job_log::write_app(
                            app,
                            &format!("[probe] json line ({} bytes)", part.len()),
                        );
                    } else {
                        job_log::write(&format!("[probe] {part}"));
                        ytdlp::log_ytdlp_line(app, "probe", started, part, &mut bytes_started);
                    }
                }
                stdout.push_str(&text);
            }
            CommandEvent::Stderr(line) => {
                let text = String::from_utf8_lossy(&line);
                if !first_output {
                    first_output = true;
                    job_log::write_app(
                        app,
                        &format!(
                            "[probe] first output in {}ms",
                            started.elapsed().as_millis()
                        ),
                    );
                }
                for part in text.lines() {
                    if part.trim().is_empty() {
                        continue;
                    }
                    job_log::write(&format!("[probe] {part}"));
                    if part.contains("ERROR") {
                        let msg = part.trim();
                        if youtube_auth::is_auth_error(msg) {
                            return Err("нужен вход в YouTube — нажмите «YouTube login»".into());
                        }
                        return Err(msg.to_string());
                    }
                    ytdlp::log_ytdlp_line(app, "probe", started, part, &mut bytes_started);
                }
            }
            CommandEvent::Terminated(payload) => {
                if payload.code.unwrap_or(1) != 0 {
                    job_log::write_app(
                        app,
                        &format!(
                            "[probe] failed code={:?} after {}ms",
                            payload.code,
                            started.elapsed().as_millis()
                        ),
                    );
                    return Err(
                        "не удалось проверить видео — войдите в YouTube и попробуйте снова".into(),
                    );
                }
            }
            _ => {}
        }
    }

    ytdlp::emit_stage(app, "probe", "json ready");
    job_log::write_app(
        app,
        &format!(
            "[probe] json ready in {}ms (stdout {} bytes)",
            started.elapsed().as_millis(),
            stdout.len()
        ),
    );

    let json: Value = serde_json::from_str(stdout.trim()).map_err(|e| format!("parse error: {e}"))?;

    if auth.use_browser_auth && !from_cache && ytdlp::cookies_path().is_file() {
        job_log::write_app(app, "[probe] cookies cached from probe");
    }

    Ok(json)
}

fn to_probe(json: &Value) -> Result<VideoProbe, String> {
    let title = json
        .get("title")
        .and_then(|t| t.as_str())
        .unwrap_or("video")
        .to_string();
    let heights = extract_heights(json);
    if heights.is_empty() && !has_audio(json) {
        return Err("no formats found".into());
    }
    Ok(VideoProbe { title, heights })
}

pub async fn probe_url(
    app: &AppHandle,
    url: &str,
    auth: &ProbeAuthOptions,
) -> Result<VideoProbe, String> {
    let started = Instant::now();
    let probe = to_probe(&fetch_json(app, url, auth).await?)?;
    ytdlp::emit_stage(app, "probe", "done");
    job_log::write_app(
        app,
        &format!(
            "[probe] ok in {}ms title={} heights={:?}",
            started.elapsed().as_millis(),
            probe.title,
            probe.heights
        ),
    );
    Ok(probe)
}

pub async fn fetch_title(
    app: &AppHandle,
    url: &str,
    auth: &ProbeAuthOptions,
) -> Result<String, String> {
    let started = Instant::now();
    let mut args = ytdlp::js_runtime_args();
    args.extend([
        "--print".into(),
        "title".into(),
        "--no-playlist".into(),
        "--no-warnings".into(),
    ]);
    args.extend(ytdlp::cookie_auth_args(
        auth.use_browser_auth,
        auth.browser.as_deref(),
    ));
    args.push(url.to_string());

    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    job_log::write_app(
        app,
        &format!(
            "[title] start url={url} cmd: {}",
            job_log::format_cmd("yt-dlp", &arg_refs)
        ),
    );

    let cmd = sidecar(app, "yt-dlp")?.args(arg_refs);
    let (mut rx, _child) = cmd.spawn().map_err(|e| {
        job_log::write_app(app, &format!("[title] spawn failed: {e}"));
        format!("sidecar yt-dlp not found — запустите: npm run setup")
    })?;

    let mut title = String::new();
    let mut stderr_lines: Vec<String> = Vec::new();

    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stdout(line) => {
                title.push_str(&String::from_utf8_lossy(&line));
            }
            CommandEvent::Stderr(line) => {
                let part = String::from_utf8_lossy(&line).trim().to_string();
                if part.is_empty() {
                    continue;
                }
                stderr_lines.push(part.clone());
                if stderr_lines.len() > 40 {
                    stderr_lines.remove(0);
                }
                job_log::write(&format!("[title] {part}"));
                if part.contains("ERROR") {
                    if youtube_auth::is_auth_error(&part) {
                        return Err("нужен вход в YouTube — нажмите «YouTube login»".into());
                    }
                    return Err(part);
                }
            }
            CommandEvent::Terminated(payload) => {
                if payload.code.unwrap_or(1) != 0 {
                    let tail = job_log::fail_tail(&stderr_lines, 8);
                    job_log::write_app(
                        app,
                        &format!("[title] failed code={:?}", payload.code),
                    );
                    return Err(format!("не удалось получить название видео\n{tail}"));
                }
            }
            _ => {}
        }
    }

    let title = title.trim().to_string();
    if title.is_empty() {
        return Err("пустое название видео".into());
    }
    job_log::write_app(
        app,
        &format!(
            "[title] ok in {}ms: {title}",
            started.elapsed().as_millis()
        ),
    );
    Ok(title)
}

pub fn ytdlp_format(quality: &str) -> String {
    match quality {
        "audio" => "bestaudio/best".into(),
        "worst" => "worstvideo+worstaudio/worst".into(),
        "best" => "bestvideo+bestaudio/best".into(),
        h if h.parse::<u32>().is_ok() => {
            format!("bestvideo[height<={h}]+bestaudio/best[height<={h}]/best")
        }
        _ => "bestvideo+bestaudio/best".into(),
    }
}
