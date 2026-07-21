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

pub fn compute_peaks(wav_path: &Path, buckets: usize) -> Result<Vec<f32>, String> {
    let reader = hound::WavReader::open(wav_path).map_err(|e| e.to_string())?;
    let spec = reader.spec();
    let samples: Result<Vec<i16>, _> = reader.into_samples().collect();
    let samples = samples.map_err(|e| e.to_string())?;

    if samples.is_empty() {
        return Ok(vec![0.0; buckets.max(1)]);
    }

    let bucket_count = buckets.max(1);
    let chunk = (samples.len() as f64 / bucket_count as f64).ceil() as usize;
    let max_i16 = i16::MAX as f32;

    let mut peaks = Vec::with_capacity(bucket_count);
    for i in 0..bucket_count {
        let start = i * chunk;
        if start >= samples.len() {
            peaks.push(0.0);
            continue;
        }
        let end = ((i + 1) * chunk).min(samples.len());
        let mut peak = 0.0f32;
        for &s in &samples[start..end] {
            let v = (s as f32 / max_i16).abs();
            if v > peak {
                peak = v;
            }
        }
        peaks.push(peak);
    }
    let _ = spec;
    Ok(peaks)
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