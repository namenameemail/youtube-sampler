use std::path::Path;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::audio;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SegmentBounds {
    pub start_sec: f64,
    pub end_sec: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct DetectionParams {
    pub mode: String,
    pub silence_db: f32,
    pub silence_min_gap: f32,
    pub min_duration: f32,
    pub max_duration: f32,
    pub sensitivity: f32,
}

impl Default for DetectionParams {
    fn default() -> Self {
        Self {
            mode: "silence".into(),
            silence_db: -35.0,
            silence_min_gap: 0.25,
            min_duration: 0.1,
            max_duration: 3.0,
            sensitivity: 0.5,
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
pub struct TimeRangeMs {
    pub start_ms: u64,
    pub end_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExistingSegmentRef {
    pub start_ms: u64,
    pub end_ms: u64,
}

pub fn filter_overlapping_bounds(
    bounds: Vec<SegmentBounds>,
    existing: &[ExistingSegmentRef],
) -> Vec<SegmentBounds> {
    bounds
        .into_iter()
        .filter(|b| !overlaps_existing(b, existing))
        .collect()
}

fn overlaps_existing(bound: &SegmentBounds, existing: &[ExistingSegmentRef]) -> bool {
    let start_ms = (bound.start_sec * 1000.0).round() as u64;
    let end_ms = (bound.end_sec * 1000.0).round() as u64;
    let new_len = end_ms.saturating_sub(start_ms).max(1);

    for ex in existing {
        let overlap_start = start_ms.max(ex.start_ms);
        let overlap_end = end_ms.min(ex.end_ms);
        if overlap_end <= overlap_start {
            continue;
        }
        let overlap = overlap_end - overlap_start;
        let ex_len = ex.end_ms.saturating_sub(ex.start_ms).max(1);
        let min_len = new_len.min(ex_len);
        if overlap * 100 >= min_len * 50 {
            return true;
        }
    }
    false
}

pub async fn detect_in_ranges(
    app: &tauri::AppHandle,
    state: &crate::state::AppState,
    wav_path: &Path,
    duration: f64,
    params: &DetectionParams,
    ranges: &[TimeRangeMs],
) -> Result<Vec<SegmentBounds>, String> {
    let mut all = Vec::new();
    for range in ranges {
        let start_sec = range.start_ms as f64 / 1000.0;
        let end_sec = (range.end_ms as f64 / 1000.0).min(duration);
        let span = end_sec - start_sec;
        if span <= 0.0 {
            continue;
        }
        let bounds = if params.mode == "silence" {
            detect_silence_ffmpeg_range(app, state, wav_path, start_sec, span, params).await?
        } else {
            detect_from_wav_range(wav_path, start_sec, end_sec, params)?
        };
        all.extend(bounds);
    }
    all.sort_by(|a, b| {
        a.start_sec
            .partial_cmp(&b.start_sec)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    Ok(all)
}

async fn detect_silence_ffmpeg_range(
    app: &tauri::AppHandle,
    state: &crate::state::AppState,
    wav_path: &Path,
    start_sec: f64,
    span_sec: f64,
    params: &DetectionParams,
) -> Result<Vec<SegmentBounds>, String> {
    let input = wav_path.to_string_lossy().to_string();
    let noise = format!("{}dB", params.silence_db);
    let gap = format!("{}", params.silence_min_gap);
    let filter = format!("silencedetect=noise={noise}:d={gap}");
    let ss = format!("{start_sec:.3}");
    let t = format!("{span_sec:.3}");

    let stderr = crate::audio::run_ffmpeg_capture_stderr(
        app,
        state,
        &[
            "-loglevel",
            "error",
            "-ss",
            &ss,
            "-t",
            &t,
            "-i",
            &input,
            "-af",
            &filter,
            "-f",
            "null",
            "-",
        ],
        "silencedetect",
    )
    .await?;

    let silences = parse_silence_regions(&stderr);
    let end_sec = start_sec + span_sec;
    let sounds = invert_silences(silences, span_sec, params.min_duration);
    Ok(sounds
        .into_iter()
        .map(|mut b| {
            b.start_sec += start_sec;
            b.end_sec = (b.end_sec + start_sec).min(end_sec);
            b
        })
        .collect())
}

fn detect_from_wav_range(
    wav_path: &Path,
    start_sec: f64,
    end_sec: f64,
    params: &DetectionParams,
) -> Result<Vec<SegmentBounds>, String> {
    let duration = end_sec - start_sec;
    if duration <= 0.0 {
        return Ok(vec![]);
    }
    match params.mode.as_str() {
        "onset" => detect_onset_range(wav_path, start_sec, end_sec, params),
        _ => detect_silence_pcm_range(wav_path, start_sec, end_sec, params),
    }
}

fn read_wav_samples_range(
    wav_path: &Path,
    start_sec: f64,
    end_sec: f64,
) -> Result<(Vec<i16>, usize), String> {
    let mut reader = hound::WavReader::open(wav_path).map_err(|e| e.to_string())?;
    let sample_rate = reader.spec().sample_rate as usize;
    let start_sample = (start_sec * sample_rate as f64).floor() as u32;
    let end_sample = (end_sec * sample_rate as f64).ceil() as u32;
    reader.seek(start_sample).map_err(|e| e.to_string())?;
    let count = end_sample.saturating_sub(start_sample) as usize;
    let mut samples = Vec::with_capacity(count.min(1024));
    for sample in reader.samples().take(count) {
        samples.push(sample.map_err(|e| e.to_string())?);
    }
    Ok((samples, sample_rate))
}

fn detect_silence_pcm_range(
    wav_path: &Path,
    start_sec: f64,
    end_sec: f64,
    params: &DetectionParams,
) -> Result<Vec<SegmentBounds>, String> {
    let (samples, sample_rate) = read_wav_samples_range(wav_path, start_sec, end_sec)?;
    if samples.is_empty() {
        return Ok(vec![]);
    }
    let duration = end_sec - start_sec;

    let window = (sample_rate as f32 * 0.02) as usize;
    let hop = (sample_rate as f32 * 0.01) as usize;
    let threshold = db_to_linear(params.silence_db);
    let min_silence_frames =
        ((params.silence_min_gap * sample_rate as f32) / hop as f32).ceil() as usize;

    let mut rms_values = Vec::new();
    let mut pos = 0;
    while pos + window <= samples.len() {
        let slice = &samples[pos..pos + window];
        let rms = (slice
            .iter()
            .map(|&s| {
                let v = s as f32 / i16::MAX as f32;
                v * v
            })
            .sum::<f32>()
            / slice.len() as f32)
            .sqrt();
        rms_values.push(rms);
        pos += hop;
    }

    let mut silent = vec![false; rms_values.len()];
    for (i, &rms) in rms_values.iter().enumerate() {
        silent[i] = rms < threshold;
    }

    let mut silences = Vec::new();
    let mut i = 0;
    while i < silent.len() {
        if !silent[i] {
            i += 1;
            continue;
        }
        let start = i;
        while i < silent.len() && silent[i] {
            i += 1;
        }
        let len = i - start;
        if len >= min_silence_frames.max(1) {
            let s = (start * hop) as f64 / sample_rate as f64;
            let e = (i * hop + window) as f64 / sample_rate as f64;
            silences.push((s, e.min(duration)));
        }
    }

    Ok(invert_silences(silences, duration, params.min_duration)
        .into_iter()
        .map(|mut b| {
            b.start_sec += start_sec;
            b.end_sec += start_sec;
            b
        })
        .collect())
}

fn detect_onset_range(
    wav_path: &Path,
    start_sec: f64,
    end_sec: f64,
    params: &DetectionParams,
) -> Result<Vec<SegmentBounds>, String> {
    let (samples, sample_rate) = read_wav_samples_range(wav_path, start_sec, end_sec)?;
    let duration = end_sec - start_sec;
    if samples.is_empty() {
        return Ok(vec![]);
    }

    let window = (sample_rate as f32 * 0.02) as usize;
    let hop = (sample_rate as f32 * 0.01) as usize;

    let mut flux = Vec::new();
    let mut prev_energy = 0.0f32;
    let mut pos = 0;
    while pos + window <= samples.len() {
        let slice = &samples[pos..pos + window];
        let energy: f32 = slice
            .iter()
            .map(|&s| {
                let v = s as f32 / i16::MAX as f32;
                v * v
            })
            .sum();
        flux.push((energy - prev_energy).max(0.0));
        prev_energy = energy;
        pos += hop;
    }

    if flux.is_empty() {
        return Ok(vec![]);
    }

    let mut sorted = flux.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let median = sorted[sorted.len() / 2];
    let mad = sorted
        .iter()
        .map(|v| (v - median).abs())
        .fold(0.0f32, f32::max)
        .max(1e-9);
    let k = 2.0 + (1.0 - params.sensitivity.clamp(0.0, 1.0)) * 6.0;
    let threshold = median + mad * k;

    let mut onsets = Vec::new();
    let min_hop_sec = hop as f64 / sample_rate as f64;
    let mut last_onset = -1.0f64;

    for (i, &f) in flux.iter().enumerate() {
        if f < threshold {
            continue;
        }
        let t = i as f64 * min_hop_sec;
        if t - last_onset >= params.min_duration as f64 * 0.5 {
            onsets.push(t);
            last_onset = t;
        }
    }

    if onsets.is_empty() {
        return Ok(vec![SegmentBounds {
            start_sec,
            end_sec: end_sec.min(start_sec + params.max_duration as f64),
        }]);
    }

    let mut segments = Vec::new();
    for (i, &rel_start) in onsets.iter().enumerate() {
        let seg_start = start_sec + rel_start;
        let rel_end = if i + 1 < onsets.len() {
            onsets[i + 1]
        } else {
            duration
        };
        let seg_end = (start_sec + rel_end).min(start_sec + rel_start + params.max_duration as f64);
        if seg_end - seg_start >= params.min_duration as f64 {
            segments.push(SegmentBounds {
                start_sec: seg_start,
                end_sec: seg_end.min(end_sec),
            });
        }
    }
    Ok(segments)
}

pub fn detect_from_wav(wav_path: &Path, params: &DetectionParams) -> Result<Vec<SegmentBounds>, String> {
    let duration = audio::probe_duration_wav(wav_path)?;
    if duration <= 0.0 {
        return Err("empty audio".into());
    }

    match params.mode.as_str() {
        "onset" => detect_onset(wav_path, duration, params),
        _ => detect_silence_from_pcm(wav_path, duration, params),
    }
}

pub async fn detect_silence_ffmpeg(
    app: &tauri::AppHandle,
    state: &crate::state::AppState,
    wav_path: &Path,
    duration: f64,
    params: &DetectionParams,
) -> Result<Vec<SegmentBounds>, String> {
    let input = wav_path.to_string_lossy().to_string();
    let noise = format!("{}dB", params.silence_db);
    let gap = format!("{}", params.silence_min_gap);
    let filter = format!("silencedetect=noise={noise}:d={gap}");

    let stderr = crate::audio::run_ffmpeg_capture_stderr(
        app,
        state,
        &[
            "-loglevel",
            "error",
            "-i",
            &input,
            "-af",
            &filter,
            "-f",
            "null",
            "-",
        ],
        "silencedetect",
    )
    .await?;

    let silences = parse_silence_regions(&stderr);
    Ok(invert_silences(silences, duration, params.min_duration))
}

fn detect_silence_from_pcm(
    wav_path: &Path,
    duration: f64,
    params: &DetectionParams,
) -> Result<Vec<SegmentBounds>, String> {
    let reader = hound::WavReader::open(wav_path).map_err(|e| e.to_string())?;
    let samples: Result<Vec<i16>, _> = reader.into_samples().collect();
    let samples = samples.map_err(|e| e.to_string())?;

    if samples.is_empty() {
        return Ok(vec![]);
    }

    let sample_rate = 44100usize;
    let window = (sample_rate as f32 * 0.02) as usize; // 20ms
    let hop = (sample_rate as f32 * 0.01) as usize; // 10ms
    let threshold = db_to_linear(params.silence_db);
    let min_silence_frames =
        ((params.silence_min_gap * sample_rate as f32) / hop as f32).ceil() as usize;

    let mut rms_values = Vec::new();
    let mut pos = 0;
    while pos + window <= samples.len() {
        let slice = &samples[pos..pos + window];
        let rms = (slice
            .iter()
            .map(|&s| {
                let v = s as f32 / i16::MAX as f32;
                v * v
            })
            .sum::<f32>()
            / slice.len() as f32)
            .sqrt();
        rms_values.push(rms);
        pos += hop;
    }

    let mut silent = vec![false; rms_values.len()];
    for (i, &rms) in rms_values.iter().enumerate() {
        silent[i] = rms < threshold;
    }

    // Merge short non-silent gaps
    let mut silences = Vec::new();
    let mut i = 0;
    while i < silent.len() {
        if !silent[i] {
            i += 1;
            continue;
        }
        let start = i;
        while i < silent.len() && silent[i] {
            i += 1;
        }
        let len = i - start;
        if len >= min_silence_frames.max(1) {
            let start_sec = (start * hop) as f64 / sample_rate as f64;
            let end_sec = (i * hop + window) as f64 / sample_rate as f64;
            silences.push((start_sec, end_sec.min(duration)));
        }
    }

    Ok(invert_silences(silences, duration, params.min_duration))
}

fn detect_onset(
    wav_path: &Path,
    duration: f64,
    params: &DetectionParams,
) -> Result<Vec<SegmentBounds>, String> {
    let reader = hound::WavReader::open(wav_path).map_err(|e| e.to_string())?;
    let sample_rate = reader.spec().sample_rate as usize;
    let samples: Result<Vec<i16>, _> = reader.into_samples().collect();
    let samples = samples.map_err(|e| e.to_string())?;

    if samples.is_empty() {
        return Ok(vec![]);
    }

    let window = (sample_rate as f32 * 0.02) as usize;
    let hop = (sample_rate as f32 * 0.01) as usize;

    let mut flux = Vec::new();
    let mut prev_energy = 0.0f32;

    let mut pos = 0;
    while pos + window <= samples.len() {
        let slice = &samples[pos..pos + window];
        let energy: f32 = slice
            .iter()
            .map(|&s| {
                let v = s as f32 / i16::MAX as f32;
                v * v
            })
            .sum();
        let diff = (energy - prev_energy).max(0.0);
        flux.push(diff);
        prev_energy = energy;
        pos += hop;
    }

    if flux.is_empty() {
        return Ok(vec![]);
    }

    let mut sorted = flux.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let median = sorted[sorted.len() / 2];
    let mad = sorted
        .iter()
        .map(|v| (v - median).abs())
        .fold(0.0f32, f32::max)
        .max(1e-9);
    let k = 2.0 + (1.0 - params.sensitivity.clamp(0.0, 1.0)) * 6.0;
    let threshold = median + mad * k;

    let mut onsets = Vec::new();
    let min_hop_sec = hop as f64 / sample_rate as f64;
    let mut last_onset = -1.0f64;

    for (i, &f) in flux.iter().enumerate() {
        if f < threshold {
            continue;
        }
        let t = i as f64 * min_hop_sec;
        if t - last_onset >= params.min_duration as f64 * 0.5 {
            onsets.push(t);
            last_onset = t;
        }
    }

    if onsets.is_empty() {
        return Ok(vec![SegmentBounds {
            start_sec: 0.0,
            end_sec: duration.min(params.max_duration as f64),
        }]);
    }

    let mut segments = Vec::new();
    for (i, &start) in onsets.iter().enumerate() {
        let end = if i + 1 < onsets.len() {
            onsets[i + 1]
        } else {
            duration
        };
        let seg_end = end.min(start + params.max_duration as f64);
        let seg_len = seg_end - start;
        if seg_len >= params.min_duration as f64 {
            segments.push(SegmentBounds {
                start_sec: start,
                end_sec: seg_end,
            });
        }
    }

    Ok(segments)
}

fn parse_silence_regions(stderr: &str) -> Vec<(f64, f64)> {
    static START: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    static END: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let start_re = START.get_or_init(|| Regex::new(r"silence_start:\s*([0-9.]+)").unwrap());
    let end_re = END.get_or_init(|| Regex::new(r"silence_end:\s*([0-9.]+)").unwrap());

    let mut regions = Vec::new();
    let mut pending_start: Option<f64> = None;

    for line in stderr.lines() {
        if let Some(cap) = start_re.captures(line) {
            if let Ok(v) = cap[1].parse::<f64>() {
                pending_start = Some(v);
            }
        }
        if let Some(cap) = end_re.captures(line) {
            if let Ok(end) = cap[1].parse::<f64>() {
                if let Some(start) = pending_start.take() {
                    regions.push((start, end));
                }
            }
        }
    }
    regions
}

fn invert_silences(
    silences: Vec<(f64, f64)>,
    duration: f64,
    min_duration: f32,
) -> Vec<SegmentBounds> {
    let mut sounds = Vec::new();
    let mut cursor = 0.0f64;

    for (s, e) in silences {
        if s > cursor {
            let len = s - cursor;
            if len >= min_duration as f64 {
                sounds.push(SegmentBounds {
                    start_sec: cursor,
                    end_sec: s,
                });
            }
        }
        cursor = e.max(cursor);
    }

    if duration > cursor {
        let len = duration - cursor;
        if len >= min_duration as f64 {
            sounds.push(SegmentBounds {
                start_sec: cursor,
                end_sec: duration,
            });
        }
    }

    if sounds.is_empty() && duration >= min_duration as f64 {
        sounds.push(SegmentBounds {
            start_sec: 0.0,
            end_sec: duration,
        });
    }

    sounds
}

fn db_to_linear(db: f32) -> f32 {
    10f32.powf(db / 20.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_test_wav(path: &Path, samples: &[i16]) {
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: 44100,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut writer = hound::WavWriter::create(path, spec).unwrap();
        for &s in samples {
            writer.write_sample(s).unwrap();
        }
        writer.finalize().unwrap();
    }

    #[test]
    fn invert_silences_finds_gaps() {
        let silences = vec![(0.5, 0.8), (1.5, 2.0)];
        let sounds = invert_silences(silences, 3.0, 0.05);
        assert!(sounds.len() >= 2);
        assert!((sounds[0].start_sec - 0.0).abs() < 0.01);
        assert!((sounds[0].end_sec - 0.5).abs() < 0.01);
    }

    #[test]
    fn silence_detection_on_synthetic() {
        let dir = std::env::temp_dir().join("youtube-sampler-test");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("test.wav");

        let sr = 44100usize;
        let mut samples = vec![0i16; sr * 3];
        for s in samples.iter_mut().take(sr / 2) {
            *s = (i16::MAX as f32 * 0.5) as i16; // 0.5s tone
        }
        for s in samples.iter_mut().skip(sr + sr / 2).take(sr / 2) {
            *s = (i16::MAX as f32 * 0.4) as i16;
        }

        write_test_wav(&path, &samples);

        let params = DetectionParams {
            mode: "silence".into(),
            silence_db: -35.0,
            silence_min_gap: 0.2,
            min_duration: 0.1,
            ..Default::default()
        };
        let segs = detect_from_wav(&path, &params).unwrap();
        assert!(segs.len() >= 1, "expected at least one segment, got {}", segs.len());
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn smoke_real_downloaded_wav() {
        let path = std::path::Path::new("/tmp/youtube-sampler-smoke/source.wav");
        if !path.is_file() {
            eprintln!("skip: run smoke download first");
            return;
        }
        let params = DetectionParams {
            mode: "silence".into(),
            silence_db: -35.0,
            silence_min_gap: 0.2,
            min_duration: 0.05,
            ..Default::default()
        };
        let segs = detect_from_wav(path, &params).unwrap();
        assert!(
            !segs.is_empty(),
            "expected segments from real audio, got 0"
        );
        eprintln!("smoke: found {} segments", segs.len());
    }
}
