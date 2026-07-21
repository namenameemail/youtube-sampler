use std::path::{Path, PathBuf};

use tauri::AppHandle;
use tauri_plugin_shell::process::CommandEvent;
use tauri_plugin_shell::ShellExt;

use crate::job_log;
use crate::state::AppState;

pub async fn run_ffmpeg(
    app: &AppHandle,
    state: &AppState,
    args: &[&str],
    ctx: &str,
    log_start_to_ui: bool,
) -> Result<(), String> {
    let cmd_line = job_log::format_cmd("ffmpeg", args);
    let start_msg = format!("[{ctx}] start: {cmd_line}");
    if log_start_to_ui {
        job_log::write_app(app, &start_msg);
    } else {
        job_log::write(&start_msg);
    }

    let cmd = app
        .shell()
        .sidecar("ffmpeg")
        .map_err(|_| "ffmpeg sidecar not found, run scripts/fetch-binaries.sh".to_string())?
        .args(args);

    let (mut rx, child) = cmd.spawn().map_err(|e| e.to_string())?;
    state.set_child(Some(child));

    let mut stderr_lines: Vec<String> = Vec::new();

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
                        stderr_lines.push(part.to_string());
                        if stderr_lines.len() > 120 {
                            stderr_lines.remove(0);
                        }
                        job_log::write(&format!("[{ctx}] {part}"));
                    }
                }
                CommandEvent::Terminated(payload) => {
                    if payload.code.unwrap_or(1) != 0 {
                        let tail = job_log::fail_tail(&stderr_lines, 12);
                        return Err(format!("ffmpeg [{ctx}] failed: {tail}"));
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

pub async fn run_ffmpeg_capture_stderr(
    app: &AppHandle,
    state: &AppState,
    args: &[&str],
    ctx: &str,
) -> Result<String, String> {
    let cmd_line = job_log::format_cmd("ffmpeg", args);
    job_log::write(&format!("[{ctx}] start: {cmd_line}"));

    let cmd = app
        .shell()
        .sidecar("ffmpeg")
        .map_err(|_| "ffmpeg sidecar not found".to_string())?
        .args(args);

    let (mut rx, child) = cmd.spawn().map_err(|e| e.to_string())?;
    state.set_child(Some(child));

    let mut stderr = String::new();
    let result = async {
        while let Some(event) = rx.recv().await {
            if state.is_cancelled() {
                return Err("cancelled".into());
            }
            match event {
                CommandEvent::Stderr(line) | CommandEvent::Stdout(line) => {
                    stderr.push_str(&String::from_utf8_lossy(&line));
                }
                CommandEvent::Terminated(payload) => {
                    if payload.code.unwrap_or(1) != 0 && !stderr.contains("silence_start") {
                        let tail = job_log::fail_tail(
                            &stderr.lines().map(String::from).collect::<Vec<_>>(),
                            12,
                        );
                        return Err(format!("ffmpeg [{ctx}] failed: {tail}"));
                    }
                }
                _ => {}
            }
        }
        Ok(stderr)
    }
    .await;

    state.set_child(None);
    result
}

pub async fn normalize_to_wav(
    app: &AppHandle,
    state: &AppState,
    input: &Path,
    output: &Path,
) -> Result<PathBuf, String> {
    let input_s = input.to_string_lossy().to_string();
    let output_s = output.to_string_lossy().to_string();
    run_ffmpeg(
        app,
        state,
        &[
            "-y",
            "-loglevel",
            "error",
            "-i",
            &input_s,
            "-ac",
            "1",
            "-ar",
            "44100",
            "-sample_fmt",
            "s16",
            &output_s,
        ],
        "normalize",
        true,
    )
    .await?;
    Ok(output.to_path_buf())
}

pub async fn split_segment(
    app: &AppHandle,
    state: &AppState,
    input: &Path,
    start_sec: f64,
    end_sec: f64,
    output: &Path,
) -> Result<PathBuf, String> {
    let input_s = input.to_string_lossy().to_string();
    let output_s = output.to_string_lossy().to_string();
    let start = format!("{start_sec:.6}");
    let seg_duration = (end_sec - start_sec).max(0.0);
    let duration = format!("{seg_duration:.6}");
    run_ffmpeg(
        app,
        state,
        &[
            "-y",
            "-loglevel",
            "error",
            "-ss",
            &start,
            "-i",
            &input_s,
            "-t",
            &duration,
            "-ac",
            "1",
            "-ar",
            "44100",
            "-sample_fmt",
            "s16",
            &output_s,
        ],
        "split",
        false,
    )
    .await?;
    Ok(output.to_path_buf())
}

pub const OVERVIEW_PEAK_BUCKETS: usize = 8192;

pub fn compute_peaks(wav_path: &Path, buckets: usize) -> Result<Vec<f32>, String> {
    let duration_ms = (probe_duration_wav(wav_path)? * 1000.0).round() as u64;
    compute_peaks_max_range(wav_path, 0, duration_ms.max(1), buckets)
}

pub fn compute_peaks_minmax(wav_path: &Path, buckets: usize) -> Result<Vec<f32>, String> {
    let duration_ms = (probe_duration_wav(wav_path)? * 1000.0).round() as u64;
    compute_peaks_minmax_range(wav_path, 0, duration_ms.max(1), buckets)
}

fn compute_peaks_max_range(
    wav_path: &Path,
    start_ms: u64,
    end_ms: u64,
    buckets: usize,
) -> Result<Vec<f32>, String> {
    let mut reader = hound::WavReader::open(wav_path).map_err(|e| e.to_string())?;
    let sample_rate = reader.spec().sample_rate as f64;
    if sample_rate <= 0.0 {
        return Err("invalid sample rate".into());
    }

    let frame_count = reader.len();
    let duration_ms = (frame_count as f64 / sample_rate * 1000.0).round() as u64;
    let start_ms = start_ms.min(duration_ms);
    let end_ms = end_ms.max(start_ms.saturating_add(1)).min(duration_ms);

    let bucket_count = buckets.clamp(1, 8192);
    let start_sample = (start_ms as f64 / 1000.0 * sample_rate).floor() as u32;
    let end_sample = (end_ms as f64 / 1000.0 * sample_rate).ceil() as u32;
    let total_samples = end_sample.saturating_sub(start_sample) as usize;

    if total_samples == 0 {
        return Ok(vec![0.0; bucket_count]);
    }

    reader.seek(start_sample).map_err(|e| e.to_string())?;

    let max_i16 = i16::MAX as f32;
    let samples_per_bucket = total_samples as f64 / bucket_count as f64;
    let mut peaks = vec![0.0f32; bucket_count];

    for (i, sample) in reader.samples::<i16>().take(total_samples).enumerate() {
        let s = sample.map_err(|e| e.to_string())?;
        let v = (s as f32 / max_i16).abs();
        let bucket = ((i as f64 / samples_per_bucket).floor() as usize).min(bucket_count - 1);
        if v > peaks[bucket] {
            peaks[bucket] = v;
        }
    }

    Ok(peaks)
}

fn compute_peaks_minmax_range(
    wav_path: &Path,
    start_ms: u64,
    end_ms: u64,
    buckets: usize,
) -> Result<Vec<f32>, String> {
    let mut reader = hound::WavReader::open(wav_path).map_err(|e| e.to_string())?;
    let sample_rate = reader.spec().sample_rate as f64;
    if sample_rate <= 0.0 {
        return Err("invalid sample rate".into());
    }

    let frame_count = reader.len();
    let duration_ms = (frame_count as f64 / sample_rate * 1000.0).round() as u64;
    let start_ms = start_ms.min(duration_ms);
    let end_ms = end_ms.max(start_ms.saturating_add(1)).min(duration_ms);

    let bucket_count = buckets.clamp(1, 8192);
    let start_sample = (start_ms as f64 / 1000.0 * sample_rate).floor() as u32;
    let end_sample = (end_ms as f64 / 1000.0 * sample_rate).ceil() as u32;
    let total_samples = end_sample.saturating_sub(start_sample) as usize;

    if total_samples == 0 {
        return Ok(vec![0.0; bucket_count * 2]);
    }

    reader.seek(start_sample).map_err(|e| e.to_string())?;

    let max_i16 = i16::MAX as f32;
    let samples_per_bucket = total_samples as f64 / bucket_count as f64;
    let mut mins = vec![f32::MAX; bucket_count];
    let mut maxs = vec![f32::MIN; bucket_count];

    for (i, sample) in reader.samples::<i16>().take(total_samples).enumerate() {
        let s = sample.map_err(|e| e.to_string())?;
        let v = s as f32 / max_i16;
        let bucket = ((i as f64 / samples_per_bucket).floor() as usize).min(bucket_count - 1);
        mins[bucket] = mins[bucket].min(v);
        maxs[bucket] = maxs[bucket].max(v);
    }

    let mut out = Vec::with_capacity(bucket_count * 2);
    for i in 0..bucket_count {
        let min = if mins[i] == f32::MAX { 0.0 } else { mins[i] };
        let max = if maxs[i] == f32::MIN { 0.0 } else { maxs[i] };
        out.push(min);
        out.push(max);
    }
    Ok(out)
}

pub fn probe_duration_wav(wav_path: &Path) -> Result<f64, String> {
    let reader = hound::WavReader::open(wav_path).map_err(|e| e.to_string())?;
    let spec = reader.spec();
    let frames = reader.len();
    if spec.sample_rate == 0 {
        return Err("invalid sample rate".into());
    }
    Ok(frames as f64 / spec.sample_rate as f64)
}