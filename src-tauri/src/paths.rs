use std::path::{Path, PathBuf};

pub fn downloads_dir() -> PathBuf {
    if let Ok(home) = std::env::var("HOME") {
        let p = PathBuf::from(&home).join("Downloads");
        if p.is_dir() {
            return p;
        }
    }
    if let Ok(xdg) = std::env::var("XDG_DOWNLOAD_DIR") {
        let p = PathBuf::from(xdg);
        if p.is_dir() {
            return p;
        }
    }
    std::env::var("HOME")
        .map(|h| PathBuf::from(h).join("Downloads"))
        .unwrap_or_else(|_| PathBuf::from("/tmp"))
}

pub fn extract_video_id(url: &str) -> Option<String> {
    use regex::Regex;
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?:[?&]v=|youtu\.be/|/shorts/|/embed/|/live/)([A-Za-z0-9_-]{6,})").unwrap()
    });
    re.captures(url.trim())
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
}

pub fn source_wav_path(downloads_dir: &Path, video_id: &str) -> PathBuf {
    downloads_dir.join(format!("{video_id}.source.wav"))
}

pub fn analysis_cache_path(downloads_dir: &Path, video_id: &str) -> PathBuf {
    downloads_dir.join(format!("{video_id}.analysis.json"))
}

pub fn find_existing_download(dir: &Path, video_id: &str) -> Option<PathBuf> {
    for ext in ["m4a", "mp3", "opus", "aac", "webm", "mkv", "mp4", "wav"] {
        let path = dir.join(format!("{video_id}.{ext}"));
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

pub fn sanitize_dir_name(title: &str) -> String {
    let mut out: String = title
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == ' ' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    out = out.split_whitespace().collect::<Vec<_>>().join(" ");
    out = out.trim_matches('_').trim().to_string();
    if out.is_empty() {
        out = "untitled".into();
    }
    if out.len() > 80 {
        out.truncate(80);
        out = out.trim_end().to_string();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_id_from_watch_url() {
        let id = extract_video_id("https://www.youtube.com/watch?v=jNQXAC9IVRw").unwrap();
        assert_eq!(id, "jNQXAC9IVRw");
    }

    #[test]
    fn extract_id_from_short_url() {
        let id = extract_video_id("https://youtu.be/jNQXAC9IVRw").unwrap();
        assert_eq!(id, "jNQXAC9IVRw");
    }

    #[test]
    fn find_existing_by_id_not_largest_in_dir() {
        let dir = std::env::temp_dir().join("youtube-sampler-id-test");
        let _ = std::fs::create_dir_all(&dir);
        let small = dir.join("abc123.m4a");
        let big = dir.join("other999.m4a");
        std::fs::write(&small, b"small").unwrap();
        std::fs::write(&big, vec![0u8; 1000]).unwrap();
        let found = find_existing_download(&dir, "abc123").unwrap();
        assert_eq!(found.file_name().unwrap(), "abc123.m4a");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
