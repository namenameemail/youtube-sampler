use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::paths;
use crate::segment::{DetectionParams, TimeRangeMs};
use crate::AudioSegmentResult;

const VERSION: u32 = 2;
pub const CACHE_VERSION: u32 = VERSION;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnalysisCache {
    pub version: u32,
    pub video_id: String,
    pub url: String,
    pub title: String,
    #[serde(default)]
    pub samples_dir: String,
    #[serde(default)]
    pub samples_output_dir: String,
    #[serde(default)]
    pub analyzed_ranges: Vec<TimeRangeMs>,
    #[serde(default)]
    pub detection: DetectionParams,
    #[serde(default)]
    pub segments: Vec<AudioSegmentResult>,
    #[serde(default)]
    pub source_wav_path: String,
    #[serde(default)]
    pub source_peaks: Vec<f32>,
    #[serde(default)]
    pub duration_ms: u64,
}

pub fn cache_path(video_id: &str) -> PathBuf {
    paths::analysis_cache_path(&paths::downloads_dir(), video_id)
}

pub fn source_wav_path(video_id: &str) -> PathBuf {
    paths::source_wav_path(&paths::downloads_dir(), video_id)
}

pub fn source_wav_stale(audio_path: &Path, wav_path: &Path) -> bool {
    if !wav_path.is_file() {
        return true;
    }
    let audio_mtime = fs::metadata(audio_path).ok().and_then(|m| m.modified().ok());
    let wav_mtime = fs::metadata(wav_path).ok().and_then(|m| m.modified().ok());
    match (audio_mtime, wav_mtime) {
        (Some(a), Some(w)) => a > w,
        _ => false,
    }
}

fn read_cache_file(video_id: &str) -> Option<AnalysisCache> {
    let path = cache_path(video_id);
    let raw = fs::read_to_string(&path).ok()?;
    let cache: AnalysisCache = serde_json::from_str(&raw).ok()?;
    if cache.version != VERSION || cache.video_id != video_id {
        return None;
    }
    Some(cache)
}

pub fn load(video_id: &str) -> Option<AnalysisCache> {
    let mut cache = read_cache_file(video_id)?;
    if cache.source_wav_path.is_empty() {
        cache.source_wav_path = source_wav_path(video_id).to_string_lossy().into_owned();
    }
    if !Path::new(&cache.source_wav_path).is_file() {
        return None;
    }
    cache.segments.retain(|s| Path::new(&s.file_path).is_file());
    Some(cache)
}

pub fn source_ready(cache: &AnalysisCache) -> bool {
    cache.duration_ms > 0
        && !cache.source_peaks.is_empty()
        && Path::new(&cache.source_wav_path).is_file()
}

pub fn has_analysis(cache: &AnalysisCache) -> bool {
    !cache.segments.is_empty()
}

pub fn save(cache: &AnalysisCache) -> Result<(), String> {
    let path = cache_path(&cache.video_id);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("analysis.json.tmp");
    let mut to_save = cache.clone();
    to_save.version = VERSION;
    let json = serde_json::to_string_pretty(&to_save).map_err(|e| e.to_string())?;
    fs::write(&tmp, json).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

pub fn save_merged(update: AnalysisCache) -> Result<(), String> {
    let mut merged = load(&update.video_id).unwrap_or(update.clone());
    if update.title.len() > 0 {
        merged.title = update.title;
    }
    if !update.url.is_empty() {
        merged.url = update.url;
    }
    if !update.source_wav_path.is_empty() {
        merged.source_wav_path = update.source_wav_path;
    }
    if !update.source_peaks.is_empty() {
        merged.source_peaks = update.source_peaks;
    }
    if update.duration_ms > 0 {
        merged.duration_ms = update.duration_ms;
    }
    if !update.samples_dir.is_empty() {
        merged.samples_dir = update.samples_dir;
    }
    if !update.samples_output_dir.is_empty() {
        merged.samples_output_dir = update.samples_output_dir;
    }
    if !update.analyzed_ranges.is_empty() {
        merged.analyzed_ranges = update.analyzed_ranges;
    }
    if !update.segments.is_empty() {
        merged.segments = update.segments;
    }
    merged.detection = update.detection;
    save(&merged)
}

pub fn merge_ranges(ranges: &[TimeRangeMs]) -> Vec<TimeRangeMs> {
    let mut sorted: Vec<TimeRangeMs> = ranges
        .iter()
        .copied()
        .filter(|r| r.end_ms > r.start_ms)
        .collect();
    sorted.sort_by_key(|r| r.start_ms);
    let mut out: Vec<TimeRangeMs> = Vec::new();
    for cur in sorted {
        if let Some(last) = out.last_mut() {
            if cur.start_ms <= last.end_ms.saturating_add(1) {
                last.end_ms = last.end_ms.max(cur.end_ms);
                continue;
            }
        }
        out.push(cur);
    }
    out
}

pub fn merge_analyzed(existing: &[TimeRangeMs], added: &[TimeRangeMs]) -> Vec<TimeRangeMs> {
    let mut combined = existing.to_vec();
    combined.extend_from_slice(added);
    merge_ranges(&combined)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_overlapping_ranges() {
        let merged = merge_ranges(&[
            TimeRangeMs {
                start_ms: 0,
                end_ms: 100,
            },
            TimeRangeMs {
                start_ms: 50,
                end_ms: 200,
            },
        ]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].end_ms, 200);
    }
}
