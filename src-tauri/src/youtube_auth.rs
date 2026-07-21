use std::collections::HashSet;
use std::process::Command;
use std::time::Instant;

use serde::Serialize;
use tauri::AppHandle;
use tauri::Emitter;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::process::CommandEvent;
use tauri_plugin_shell::ShellExt;

use crate::job_log;
use crate::state::AppState;
use crate::ytdlp;

const PUBLIC_CHECK_URL: &str = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
const MIN_COOKIES: usize = 25;

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum YoutubeLoginResult {
    Ok { browser: String },
    NeedLogin { browser: String, message: String },
}

fn login_progress(app: &AppHandle, message: &str) {
    let _ = app.emit("youtube-login-progress", message);
    let _ = app.emit(
        "job-stage",
        serde_json::json!({
            "context": "login",
            "message": message,
        }),
    );
}

fn unique_verify_urls(verify_urls: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for url in verify_urls {
        let u = url.trim();
        if u.is_empty() || !seen.insert(u.to_string()) {
            continue;
        }
        out.push(u.to_string());
    }
    out
}

fn abort_child(state: &AppState) {
    if let Ok(mut guard) = state.child.lock() {
        if let Some(child) = guard.take() {
            let _ = child.kill();
        }
    }
}

pub fn is_auth_error(text: &str) -> bool {
    let t = text.to_lowercase();
    t.contains("sign in to confirm your age")
        || t.contains("sign in to confirm you're not a bot")
        || t.contains("use --cookies-from-browser")
        || t.contains("inappropriate for some users")
}

fn extracted_cookie_count(lines: &[String]) -> Option<usize> {
    for line in lines {
        if let Some(rest) = line.strip_prefix("Extracted ") {
            if let Some(n) = rest.split_whitespace().next() {
                if let Ok(v) = n.parse::<usize>() {
                    return Some(v);
                }
            }
        }
    }
    None
}

fn chromium_cookie_store(browser: &str) -> bool {
    matches!(browser, "chrome" | "chromium" | "brave" | "edge")
}

fn cookie_extraction_ok(lines: &[String], browser: &str) -> bool {
    let text = lines.join("\n");
    if text.contains("secretstorage not available") && chromium_cookie_store(browser) {
        return false;
    }
    true
}

fn desktop_to_ytdlp_browser(desktop: &str) -> Option<&'static str> {
    let name = desktop.trim().to_lowercase();
    let name = name.trim_end_matches(".desktop");
    if name.contains("google-chrome") || name == "chrome" {
        Some("chrome")
    } else if name.contains("chromium") {
        Some("chromium")
    } else if name.contains("firefox") {
        Some("firefox")
    } else if name.contains("brave") {
        Some("brave")
    } else if name.contains("microsoft-edge") || name.contains("msedge") || name.ends_with("edge") {
        Some("edge")
    } else if name.contains("vivaldi") {
        Some("vivaldi")
    } else if name.contains("opera") {
        Some("opera")
    } else {
        None
    }
}

pub fn detect_default_browser() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        for (bin, args) in [
            ("xdg-settings", &["get", "default-web-browser"][..]),
            ("xdg-mime", &["query", "default", "x-scheme-handler/https"][..]),
        ] {
            let Ok(out) = Command::new(bin).args(args).output() else {
                continue;
            };
            if !out.status.success() {
                continue;
            }
            let desktop = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if desktop.is_empty() {
                continue;
            }
            if let Some(browser) = desktop_to_ytdlp_browser(&desktop) {
                return Some(browser.to_string());
            }
        }
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        return Some("chrome".to_string());
    }
    None
}

fn browser_for_auth() -> String {
    detect_default_browser().unwrap_or_else(|| "chrome".to_string())
}

fn login_succeeded(
    lines: &[String],
    code: Option<i32>,
    require_cookies: bool,
    browser: &str,
) -> bool {
    let text = lines.join("\n");
    if is_auth_error(&text) {
        return false;
    }
    if text.contains("No video formats found")
        || text.contains("Requested format is not available")
    {
        return false;
    }
    if !cookie_extraction_ok(lines, browser) {
        return false;
    }
    if text.to_lowercase().contains("login with oauth is no longer supported") {
        return false;
    }
    if lines
        .iter()
        .any(|l| l.trim_start().starts_with('{') && l.contains("\"id\""))
    {
        return true;
    }
    if require_cookies {
        if let Some(n) = extracted_cookie_count(lines) {
            if n < MIN_COOKIES {
                return false;
            }
        }
    }
    if code == Some(0) {
        return true;
    }
    lines.iter().any(|l| l.contains("[info]"))
}

pub async fn run_with_browser(
    app: &AppHandle,
    state: &AppState,
    browser: &str,
    extra_args: &[&str],
    ctx: &str,
    require_cookies: bool,
    force_browser: bool,
) -> Result<(), String> {
    let started = Instant::now();
    let mut bytes_started = false;
    let mut args = ytdlp::js_runtime_args();
    args.extend(if force_browser {
        ytdlp::cookie_auth_args_force_browser(true, Some(browser))
    } else {
        ytdlp::cookie_auth_args(true, Some(browser))
    });
    for a in extra_args {
        args.push((*a).to_string());
    }

    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    job_log::write_app(
        app,
        &format!("[{ctx}] cmd: {}", job_log::format_cmd("yt-dlp", &arg_refs)),
    );

    let cmd = app
        .shell()
        .sidecar("yt-dlp")
        .map_err(|_| "yt-dlp sidecar not found".to_string())?
        .args(args);

    let (mut rx, child) = cmd.spawn().map_err(|e| e.to_string())?;
    state.set_child(Some(child));

    let mut lines: Vec<String> = Vec::new();
    let mut exit_code = None;
    let result = async {
        while let Some(event) = rx.recv().await {
            if state.is_cancelled() {
                return Err("cancelled".into());
            }
            match event {
                CommandEvent::Stderr(line) | CommandEvent::Stdout(line) => {
                    let text = String::from_utf8_lossy(&line);
                    for part in text.lines() {
                        if part.trim().is_empty() {
                            continue;
                        }
                        lines.push(part.to_string());
                        if lines.len() > 60 {
                            lines.remove(0);
                        }
                        job_log::write(&format!("[{ctx}] {part}"));
                        if ctx == "youtube_login_check" {
                            ytdlp::log_ytdlp_line(app, "login", started, part, &mut bytes_started);
                            if part.starts_with("Extracted ") {
                                if let Some(n) = extracted_cookie_count(&lines) {
                                    if require_cookies && n < MIN_COOKIES {
                                        abort_child(state);
                                        return Err(format!(
                                            "cookies={n} — войдите в YouTube в Chrome"
                                        ));
                                    }
                                }
                            }
                        }
                    }
                }
                CommandEvent::Terminated(payload) => {
                    exit_code = payload.code;
                    if !login_succeeded(&lines, exit_code, require_cookies, browser) {
                        let tail = job_log::fail_tail(&lines, 10);
                        if lines.join("\n").contains("secretstorage not available") {
                            return Err(format!(
                                "{tail}\n\nДля Chrome на Linux: sudo apt install python3-secretstorage"
                            ));
                        }
                        return Err(tail);
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }
    .await;

    state.set_child(None);
    result
}

async fn verify_url(
    app: &AppHandle,
    state: &AppState,
    browser: &str,
    url: &str,
) -> Result<(), String> {
    let probe_args = ["-j", "--no-playlist", "--no-warnings", url];
    if ytdlp::cookies_from_cache(true) {
        if run_with_browser(
            app,
            state,
            browser,
            &probe_args,
            "youtube_login_check",
            true,
            false,
        )
        .await
        .is_ok()
        {
            return Ok(());
        }
        ytdlp::clear_cookie_cache();
        job_log::write_app(app, "[youtube_login] stale cookie cache, retry from browser");
    }
    run_with_browser(
        app,
        state,
        browser,
        &probe_args,
        "youtube_login_check",
        true,
        true,
    )
    .await
    .map_err(|e| format!("{url}: {e}"))
}

async fn verify_browser(
    app: &AppHandle,
    state: &AppState,
    browser: &str,
    verify_urls: &[String],
) -> Result<(), String> {
    let unique = unique_verify_urls(verify_urls);
    let urls: Vec<&str> = if unique.is_empty() {
        vec![PUBLIC_CHECK_URL]
    } else {
        unique.iter().map(String::as_str).collect()
    };

    for url in urls {
        verify_url(app, state, browser, url).await?;
    }
    Ok(())
}

pub async fn start_login(
    app: AppHandle,
    state: &AppState,
    verify_urls: Vec<String>,
) -> Result<YoutubeLoginResult, String> {
    state.reset_cancel();
    job_log::section("youtube login");

    let browser = browser_for_auth();
    job_log::write_app(&app, &format!("[youtube_login] browser={browser}"));
    login_progress(&app, "Проверка сессии Chrome…");

    if verify_browser(&app, state, &browser, &verify_urls)
        .await
        .is_ok()
    {
        job_log::write_app(&app, &format!("[youtube_login] ok browser={browser}"));
        return Ok(YoutubeLoginResult::Ok { browser });
    }

    if ytdlp::js_runtime_args().is_empty() {
        return Err(format!(
            "Нужен Node.js для проверки YouTube.\n\
             Установите Node.js (https://nodejs.org) и перезапустите приложение.\n\n\
             Лог: {}",
            job_log::log_path_display()
        ));
    }

    app.opener()
        .open_url(
            "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F",
            None::<&str>,
        )
        .map_err(|e| e.to_string())?;

    Ok(YoutubeLoginResult::NeedLogin {
        browser: browser.clone(),
        message: format!(
            "Войдите в YouTube в Chrome ({browser}) и нажмите «Войти в YouTube» снова"
        ),
    })
}
