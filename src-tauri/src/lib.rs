mod analysis_cache;
mod audio;
mod download;
mod formats;
mod job_log;
mod paths;
mod playback;
mod segment;
mod settings;
mod state;
mod ytdlp;
mod youtube_auth;

use std::fs;
use std::path::{Path, PathBuf};

use download::DownloadAuth;
use formats::ProbeAuthOptions;
use segment::{DetectionParams, ExistingSegmentRef, SegmentBounds, TimeRangeMs};
use serde::{Deserialize, Serialize};
use state::{job_dir, AppState};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_shell::ShellExt;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioSegmentResult {
    pub index: u32,
    pub start_ms: u64,
    pub end_ms: u64,
    pub duration_ms: u64,
    pub peaks: Vec<f32>,
    pub file_path: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DownloadRequest {
    pub url: String,
    pub download: DownloadAuth,
}

#[derive(Debug, Clone, Serialize)]
pub struct DownloadResult {
    pub title: String,
    pub video_id: String,
    pub source_path: String,
    pub source_peaks: Vec<f32>,
    pub duration_ms: u64,
    pub download_cached: bool,
    #[serde(default)]
    pub segments: Vec<AudioSegmentResult>,
    #[serde(default)]
    pub analyzed_ranges: Vec<TimeRangeMs>,
    #[serde(default)]
    pub samples_output_dir: String,
    pub analysis_cached: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AnalyzeRequest {
    pub url: String,
    pub title: String,
    pub source_path: String,
    pub samples_dir: String,
    pub detection: DetectionParams,
    #[serde(default)]
    pub analyze_ranges: Vec<TimeRangeMs>,
    #[serde(default)]
    pub existing_segments: Vec<AudioSegmentResult>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProcessRequest {
    pub url: String,
    pub samples_dir: String,
    pub download: DownloadAuth,
    pub detection: DetectionParams,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProcessResult {
    pub title: String,
    pub video_id: String,
    pub source_path: String,
    pub source_peaks: Vec<f32>,
    pub duration_ms: u64,
    pub samples_output_dir: String,
    pub segments: Vec<AudioSegmentResult>,
    pub download_cached: bool,
    #[serde(default)]
    pub analyzed_ranges: Vec<TimeRangeMs>,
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

#[tauri::command]
async fn probe_video(
    app: AppHandle,
    url: String,
    auth: ProbeAuthOptions,
) -> Result<formats::VideoProbe, String> {
    formats::probe_url(&app, &url, &auth).await
}

fn allow_asset_dir(app: &AppHandle, path: &Path) {
    if !path.exists() {
        return;
    }
    let target = if path.is_dir() {
        path.to_path_buf()
    } else {
        path.parent().unwrap_or(path).to_path_buf()
    };
    let _ = app.asset_protocol_scope().allow_directory(&target, true);
}

#[tauri::command]
async fn playback_preload(state: State<'_, AppState>, path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    validate_wav_read_path(&p)?;
    let playback = state.playback.clone();
    tokio::task::spawn_blocking(move || playback.preload(&p))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn playback_start(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    start_ms: u64,
) -> Result<(), String> {
    let p = PathBuf::from(&path);
    validate_wav_read_path(&p)?;
    state.playback.start(&app, &p, start_ms)
}

#[tauri::command]
fn playback_stop(state: State<'_, AppState>) -> Result<(), String> {
    state.playback.stop();
    Ok(())
}

#[tauri::command]
async fn pick_samples_folder(app: AppHandle) -> Result<Option<String>, String> {
    let folder = app.dialog().file().blocking_pick_folder();
    if let Some(ref path) = folder {
        allow_asset_dir(&app, Path::new(&path.to_string()));
        let mut s = settings::load_settings();
        s.samples_dir = Some(path.to_string());
        settings::save_settings(&s)?;
    }
    Ok(folder.map(|p| p.to_string()))
}

#[tauri::command]
fn get_settings() -> settings::AppSettings {
    settings::load_settings()
}

#[tauri::command]
fn get_downloads_dir() -> String {
    paths::downloads_dir().to_string_lossy().into_owned()
}

#[tauri::command]
fn clear_youtube_session() {
    ytdlp::clear_cookie_cache();
}

#[tauri::command]
async fn start_youtube_login(
    app: AppHandle,
    state: State<'_, AppState>,
    verify_urls: Vec<String>,
) -> Result<youtube_auth::YoutubeLoginResult, String> {
    youtube_auth::start_login(app, &state, verify_urls).await
}

#[tauri::command]
fn ping() -> String {
    job_log::write("[ping] ok");
    "ok".to_string()
}

#[tauri::command]
fn download_youtube_audio(
    app: AppHandle,
    url: String,
    download: DownloadAuth,
) -> Result<(), String> {
    job_log::write(&format!("[download] queued url={url}"));
    job_log::write_app(&app, &format!("[download] queued url={url}"));
    emit_progress(&app, "download", "Запуск…", Some(0.0));

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        run_download_job(&app, state.inner(), &url, &download).await;
    });

    Ok(())
}

async fn run_download_job(app: &AppHandle, state: &AppState, url: &str, download: &DownloadAuth) {
    state.reset_cancel();
    let job_id = Uuid::new_v4();
    job_log::section(&format!("download {job_id}"));
    if let Ok(mut guard) = state.active_job.lock() {
        *guard = Some(job_id);
    }

    let dir = job_dir(job_id);
    if dir.exists() {
        let _ = fs::remove_dir_all(&dir);
    }
    if fs::create_dir_all(&dir).is_err() {
        let _ = app.emit("download-error", "не удалось создать рабочую папку");
        if let Ok(mut guard) = state.active_job.lock() {
            *guard = None;
        }
        return;
    }

    let result = download_inner(app, state, url, download, &dir).await;
    match &result {
        Ok(r) => {
            job_log::write_app(app, "[download] emitting download-done");
            let _ = app.emit("download-done", r);
        }
        Err(err) => {
            job_log::write_app(app, &format!("[download] failed: {err}"));
            let _ = app.emit("download-error", err.clone());
        }
    }

    if let Ok(mut guard) = state.active_job.lock() {
        *guard = None;
    }
}

#[tauri::command]
async fn analyze_youtube_audio(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    title: String,
    source_path: String,
    samples_dir: String,
    detection: DetectionParams,
    analyze_ranges: Option<Vec<TimeRangeMs>>,
    existing_segments: Option<Vec<AudioSegmentResult>>,
) -> Result<ProcessResult, String> {
    job_log::write_app(
        &app,
        &format!("[analyze] start url={url} source={source_path}"),
    );
    state.reset_cancel();
    let job_id = Uuid::new_v4();
    job_log::section(&format!("analyze {job_id}"));
    *state.active_job.lock().map_err(|e| e.to_string())? = Some(job_id);

    let request = AnalyzeRequest {
        url,
        title,
        source_path,
        samples_dir,
        detection,
        analyze_ranges: analyze_ranges.unwrap_or_default(),
        existing_segments: existing_segments.unwrap_or_default(),
    };
    let result = analyze_inner(&app, &state, &request).await;
    if let Err(ref err) = result {
        job_log::write_app(&app, &format!("[analyze] failed: {err}"));
    }
    *state.active_job.lock().map_err(|e| e.to_string())? = None;
    result
}

async fn download_inner(
    app: &AppHandle,
    state: &AppState,
    url: &str,
    auth: &DownloadAuth,
    _dir: &PathBuf,
) -> Result<DownloadResult, String> {
    let video_id = paths::extract_video_id(url)
        .ok_or_else(|| "не удалось определить ID видео из ссылки".to_string())?;

    ytdlp::emit_stage(app, "download", "download_start");
    emit_progress(app, "download", "Скачивание…", Some(5.0));

    let downloads_dir = paths::downloads_dir();
    fs::create_dir_all(&downloads_dir).map_err(|e| e.to_string())?;
    allow_asset_dir(app, &downloads_dir);

    let (audio_path, download_cached) = download::download_video_or_cached(
        app,
        state,
        url,
        &downloads_dir,
        &video_id,
        "audio",
        auth,
        "audio",
        5.0,
        85.0,
    )
    .await?;

    job_log::write_app(
        app,
        &format!("[download] audio={}", audio_path.display()),
    );

    let wav_path = analysis_cache::source_wav_path(&video_id);
    let wav_stale = analysis_cache::source_wav_stale(&audio_path, &wav_path);

    let mut title = video_id.clone();
    let mut source_peaks: Vec<f32> = Vec::new();
    let mut duration_ms: u64 = 0;
    let mut segments: Vec<AudioSegmentResult> = Vec::new();
    let mut analyzed_ranges: Vec<TimeRangeMs> = Vec::new();
    let mut samples_output_dir = String::new();
    let mut analysis_cached = false;
    let mut source_cached = false;

    if !wav_stale {
        if let Some(cache) = analysis_cache::load(&video_id) {
            if analysis_cache::source_ready(&cache) {
                job_log::write_app(app, "[download] source cache hit");
                title = cache.title.clone();
                source_peaks = cache.source_peaks.clone();
                duration_ms = cache.duration_ms;
                source_cached = true;

                if analysis_cache::has_analysis(&cache) {
                    job_log::write_app(app, "[download] analysis cache hit");
                    segments = cache.segments.clone();
                    analyzed_ranges = cache.analyzed_ranges.clone();
                    samples_output_dir = cache.samples_output_dir.clone();
                    analysis_cached = true;
                    if !samples_output_dir.is_empty() {
                        allow_asset_dir(app, Path::new(&samples_output_dir));
                    }
                }
            }
        }
    }

    if !source_cached {
        emit_progress(app, "convert", "Конвертация в WAV…", Some(88.0));
        ytdlp::emit_stage(app, "download", "convert");
        audio::normalize_to_wav(app, state, &audio_path, &wav_path).await?;

        emit_progress(app, "peaks", "Построение вейвформы…", Some(94.0));
        let wav_for_peaks = wav_path.clone();
        source_peaks =
            tokio::task::spawn_blocking(move || {
                audio::compute_peaks_minmax(&wav_for_peaks, audio::OVERVIEW_PEAK_BUCKETS)
            })
            .await
            .map_err(|e| e.to_string())??;

        let duration = audio::probe_duration_wav(&wav_path)?;
        duration_ms = (duration * 1000.0).round() as u64;

        let probe_auth = ProbeAuthOptions {
            use_browser_auth: auth.use_browser_auth,
            browser: auth.browser.clone(),
        };
        emit_progress(app, "title", "Получение названия…", Some(97.0));
        if let Ok(Ok(name)) = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            formats::fetch_title(app, url, &probe_auth),
        )
        .await
        {
            title = name;
        }

        let existing = analysis_cache::load(&video_id);
        analysis_cache::save_merged(analysis_cache::AnalysisCache {
            version: analysis_cache::CACHE_VERSION,
            video_id: video_id.clone(),
            url: url.to_string(),
            title: title.clone(),
            samples_dir: existing
                .as_ref()
                .map(|c| c.samples_dir.clone())
                .unwrap_or_default(),
            samples_output_dir: existing
                .as_ref()
                .map(|c| c.samples_output_dir.clone())
                .unwrap_or_default(),
            analyzed_ranges: existing
                .as_ref()
                .map(|c| c.analyzed_ranges.clone())
                .unwrap_or_default(),
            detection: existing
                .as_ref()
                .map(|c| c.detection.clone())
                .unwrap_or_default(),
            segments: existing
                .as_ref()
                .map(|c| c.segments.clone())
                .unwrap_or_default(),
            source_wav_path: wav_path.to_string_lossy().into_owned(),
            source_peaks: source_peaks.clone(),
            duration_ms,
        })?;
    } else if title == video_id {
        let probe_auth = ProbeAuthOptions {
            use_browser_auth: auth.use_browser_auth,
            browser: auth.browser.clone(),
        };
        if let Ok(Ok(name)) = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            formats::fetch_title(app, url, &probe_auth),
        )
        .await
        {
            title = name;
        }
    }

    job_log::write_app(
        app,
        &format!("[download] video_id={video_id} title={title} source_cached={source_cached}"),
    );

    let source_path = wav_path.to_string_lossy().into_owned();
    let result = DownloadResult {
        title: title.clone(),
        video_id: video_id.clone(),
        source_path: source_path.clone(),
        source_peaks: source_peaks.clone(),
        duration_ms,
        download_cached,
        segments: segments.clone(),
        analyzed_ranges: analyzed_ranges.clone(),
        samples_output_dir: samples_output_dir.clone(),
        analysis_cached,
    };

    let _ = app.emit(
        "source-waveform",
        serde_json::json!({
            "title": title,
            "source_path": source_path,
            "peaks": source_peaks,
            "duration_ms": duration_ms,
            "segments": segments,
            "analyzed_ranges": analyzed_ranges,
            "samples_output_dir": samples_output_dir,
            "download_cached": download_cached,
            "analysis_cached": analysis_cached,
            "source_cached": source_cached,
        }),
    );

    ytdlp::emit_stage(app, "download", "done");
    emit_progress(app, "done", "Готово", Some(100.0));
    job_log::write_app(app, "[download] complete");

    Ok(result)
}

fn persist_analysis_cache(
    request: &AnalyzeRequest,
    video_id: &str,
    title: &str,
    samples_output_dir: &Path,
    segments: &[AudioSegmentResult],
    analyzed_ranges: &[TimeRangeMs],
    source_path: &Path,
    source_peaks: &[f32],
    duration_ms: u64,
) -> Result<(), String> {
    analysis_cache::save_merged(analysis_cache::AnalysisCache {
        version: analysis_cache::CACHE_VERSION,
        video_id: video_id.to_string(),
        url: request.url.clone(),
        title: title.to_string(),
        samples_dir: request.samples_dir.clone(),
        samples_output_dir: samples_output_dir.to_string_lossy().into_owned(),
        analyzed_ranges: analyzed_ranges.to_vec(),
        detection: request.detection.clone(),
        segments: segments.to_vec(),
        source_wav_path: source_path.to_string_lossy().into_owned(),
        source_peaks: source_peaks.to_vec(),
        duration_ms,
    })
}

async fn analyze_inner(
    app: &AppHandle,
    state: &AppState,
    request: &AnalyzeRequest,
) -> Result<ProcessResult, String> {
    let samples_base = Path::new(&request.samples_dir);
    if !samples_base.is_dir() {
        return Err("папка для сэмплов не найдена".into());
    }

    let wav_path = PathBuf::from(&request.source_path);
    if !wav_path.is_file() {
        return Err("исходный WAV не найден — сначала скачайте аудио".into());
    }

    let video_id = paths::extract_video_id(&request.url)
        .ok_or_else(|| "не удалось определить ID видео из ссылки".to_string())?;

    ytdlp::emit_stage(app, "process", "process_start");

    let title = request.title.clone();
    let folder_name = paths::sanitize_dir_name(&title);
    let samples_output_dir = samples_base.join(&folder_name);
    fs::create_dir_all(&samples_output_dir).map_err(|e| e.to_string())?;
    allow_asset_dir(app, &samples_output_dir);

    let duration_ms = if let Some(cache) = analysis_cache::load(&video_id) {
        if analysis_cache::source_ready(&cache) {
            cache.duration_ms
        } else {
            let duration = audio::probe_duration_wav(&wav_path)?;
            (duration * 1000.0).round() as u64
        }
    } else {
        let duration = audio::probe_duration_wav(&wav_path)?;
        (duration * 1000.0).round() as u64
    };

    let source_peaks = if let Some(cache) = analysis_cache::load(&video_id) {
        if analysis_cache::source_ready(&cache) {
            cache.source_peaks
        } else {
            emit_progress(app, "peaks", "Построение вейвформы…", Some(5.0));
            let wav_for_peaks = wav_path.clone();
            tokio::task::spawn_blocking(move || {
                audio::compute_peaks_minmax(&wav_for_peaks, audio::OVERVIEW_PEAK_BUCKETS)
            })
            .await
            .map_err(|e| e.to_string())??
        }
    } else {
        emit_progress(app, "peaks", "Построение вейвформы…", Some(5.0));
        let wav_for_peaks = wav_path.clone();
        tokio::task::spawn_blocking(move || {
            audio::compute_peaks_minmax(&wav_for_peaks, audio::OVERVIEW_PEAK_BUCKETS)
        })
        .await
        .map_err(|e| e.to_string())??
    };

    emit_progress(app, "detect", "Поиск сэмплов…", Some(15.0));
    let analyze_ranges = if request.analyze_ranges.is_empty() {
        vec![TimeRangeMs {
            start_ms: 0,
            end_ms: duration_ms,
        }]
    } else {
        request.analyze_ranges.clone()
    };

    let existing_refs: Vec<ExistingSegmentRef> = request
        .existing_segments
        .iter()
        .map(|s| ExistingSegmentRef {
            start_ms: s.start_ms,
            end_ms: s.end_ms,
        })
        .collect();

    let bounds = segment::detect_in_ranges(
        app,
        state,
        &wav_path,
        duration_ms as f64 / 1000.0,
        &request.detection,
        &analyze_ranges,
    )
    .await?;
    let bounds = segment::filter_overlapping_bounds(bounds, &existing_refs);

    let prior_ranges = analysis_cache::load(&video_id)
        .map(|c| c.analyzed_ranges)
        .unwrap_or_default();
    let analyzed_ranges =
        analysis_cache::merge_analyzed(&prior_ranges, &analyze_ranges);

    if bounds.is_empty() {
        if request.existing_segments.is_empty() {
            return Err("сэмплы не найдены — попробуйте другой режим или параметры".into());
        }
        persist_analysis_cache(
            request,
            &video_id,
            &title,
            &samples_output_dir,
            &request.existing_segments,
            &analyzed_ranges,
            &wav_path,
            &source_peaks,
            duration_ms,
        )?;
        ytdlp::emit_stage(app, "process", "done");
        emit_progress(app, "done", "Готово", Some(100.0));
        return Ok(ProcessResult {
            title,
            video_id,
            source_path: wav_path.to_string_lossy().into_owned(),
            source_peaks,
            duration_ms,
            samples_output_dir: samples_output_dir.to_string_lossy().into_owned(),
            segments: request.existing_segments.clone(),
            download_cached: false,
            analyzed_ranges,
        });
    }

    emit_progress(
        app,
        "split",
        &format!("Найдено {} новых сэмплов, нарезка…", bounds.len()),
        Some(20.0),
    );
    job_log::write_app(app, &format!("[detect] found {} new segments", bounds.len()));

    let mut segments = request.existing_segments.clone();
    let base_index = segments.len();
    let total = bounds.len();

    for (i, bound) in bounds.iter().enumerate() {
        if state.is_cancelled() {
            return Err("cancelled".into());
        }

        let pct = 20.0 + 75.0 * (i as f32 / total as f32);
        emit_progress(
            app,
            "split",
            &format!("Нарезка сэмпла {}/{}…", i + 1, total),
            Some(pct),
        );

        let seg = process_segment(
            app,
            state,
            &wav_path,
            &samples_output_dir,
            base_index + i,
            total,
            bound,
        )
        .await?;
        segments.push(seg);
    }

    ytdlp::emit_stage(app, "process", "done");
    emit_progress(app, "done", "Подготовка результатов…", Some(98.0));
    emit_progress(app, "done", "Готово", Some(100.0));

    persist_analysis_cache(
        request,
        &video_id,
        &title,
        &samples_output_dir,
        &segments,
        &analyzed_ranges,
        &wav_path,
        &source_peaks,
        duration_ms,
    )?;

    Ok(ProcessResult {
        title,
        video_id,
        source_path: wav_path.to_string_lossy().into_owned(),
        source_peaks,
        duration_ms,
        samples_output_dir: samples_output_dir.to_string_lossy().into_owned(),
        segments,
        download_cached: false,
        analyzed_ranges,
    })
}

#[tauri::command]
async fn process_youtube_audio(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ProcessRequest,
) -> Result<ProcessResult, String> {
    state.reset_cancel();
    let job_id = Uuid::new_v4();
    job_log::section(&format!("process {job_id}"));
    job_log::write_app(
        &app,
        &format!(
            "url={} mode={} samples_dir={}",
            request.url, request.detection.mode, request.samples_dir
        ),
    );
    *state.active_job.lock().map_err(|e| e.to_string())? = Some(job_id);

    let dir = job_dir(job_id);
    if dir.exists() {
        let _ = fs::remove_dir_all(&dir);
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    let result = {
        let dl = download_inner(&app, &state, &request.url, &request.download, &dir).await?;
        let analyze = AnalyzeRequest {
            url: request.url.clone(),
            title: dl.title.clone(),
            source_path: dl.source_path.clone(),
            samples_dir: request.samples_dir.clone(),
            detection: request.detection.clone(),
            analyze_ranges: vec![],
            existing_segments: vec![],
        };
        analyze_inner(&app, &state, &analyze).await
    };
    *state.active_job.lock().map_err(|e| e.to_string())? = None;
    result
}

async fn process_segment(
    app: &AppHandle,
    state: &AppState,
    wav_path: &Path,
    segments_dir: &Path,
    index: usize,
    total: usize,
    bound: &SegmentBounds,
) -> Result<AudioSegmentResult, String> {
    let out_path = segments_dir.join(format!("segment_{index:03}.wav"));
    audio::split_segment(
        app,
        state,
        wav_path,
        bound.start_sec,
        bound.end_sec,
        &out_path,
    )
    .await?;

    let pct = 20.0 + 75.0 * ((index + 1) as f32 / total as f32);
    emit_progress(
        app,
        "peaks",
        &format!("Вейвформа сэмпла {}/{}…", index + 1, total),
        Some(pct),
    );
    let peaks_path = out_path.clone();
    let peaks = tokio::task::spawn_blocking(move || audio::compute_peaks(&peaks_path, 128))
        .await
        .map_err(|e| e.to_string())??;
    let start_ms = (bound.start_sec * 1000.0).round() as u64;
    let end_ms = (bound.end_sec * 1000.0).round() as u64;

    Ok(AudioSegmentResult {
        index: index as u32,
        start_ms,
        end_ms,
        duration_ms: end_ms.saturating_sub(start_ms),
        peaks,
        file_path: out_path.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
fn cancel_job(state: State<'_, AppState>) -> Result<(), String> {
    state.request_cancel();
    state.playback.stop();
    Ok(())
}

fn validate_wav_read_path(path: &Path) -> Result<(), String> {
    if !path.is_file() {
        return Err("file not found".into());
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");
    if ext != "wav" {
        return Err("only wav segments allowed".into());
    }
    let canonical = path.canonicalize().map_err(|e| e.to_string())?;

    let temp_root = std::env::temp_dir().join("youtube-sampler");
    let temp_root = temp_root.canonicalize().unwrap_or(temp_root);
    if canonical.starts_with(&temp_root) {
        return Ok(());
    }

    if let Some(samples_dir) = &settings::load_settings().samples_dir {
        let base = PathBuf::from(samples_dir);
        let base = base.canonicalize().unwrap_or(base);
        if canonical.starts_with(&base) {
            return Ok(());
        }
    }

    let downloads = paths::downloads_dir();
    let downloads = downloads.canonicalize().unwrap_or(downloads);
    if canonical.starts_with(&downloads) {
        return Ok(());
    }

    Err("path not allowed".into())
}

#[tauri::command]
fn get_sampler_log_path() -> String {
    job_log::log_path_display()
}

#[tauri::command]
fn get_sampler_log_tail(lines: Option<usize>) -> Result<String, String> {
    Ok(job_log::tail_lines(lines.unwrap_or(120)))
}

#[tauri::command]
async fn check_sidecars(app: AppHandle) -> Result<serde_json::Value, String> {
    let ytdlp = app.shell().sidecar("yt-dlp").map_err(|e| e.to_string())?;
    let ffmpeg = app.shell().sidecar("ffmpeg").map_err(|e| e.to_string())?;

    Ok(serde_json::json!({
        "ytdlp": ytdlp.args(["--version"]).spawn().is_ok(),
        "ffmpeg": ffmpeg.args(["-version"]).spawn().is_ok(),
    }))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    job_log::init();
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::new())
        .setup(|app| {
            let temp = std::env::temp_dir().join("youtube-sampler");
            allow_asset_dir(app.handle(), &temp);
            allow_asset_dir(app.handle(), &paths::downloads_dir());
            if let Some(samples_dir) = settings::load_settings().samples_dir {
                allow_asset_dir(app.handle(), Path::new(&samples_dir));
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ping,
            probe_video,
            pick_samples_folder,
            get_settings,
            get_downloads_dir,
            clear_youtube_session,
            start_youtube_login,
            download_youtube_audio,
            analyze_youtube_audio,
            process_youtube_audio,
            playback_preload,
            playback_start,
            playback_stop,
            cancel_job,
            check_sidecars,
            get_sampler_log_path,
            get_sampler_log_tail,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
