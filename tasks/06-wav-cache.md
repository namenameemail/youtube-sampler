# 06. WAV и кэш рядом с загрузкой

Зависит от: 05.

## Сделать

- ffmpeg: нормализация скачанного файла в `{videoId}.source.wav` в папке загрузок из settings;
- повторный запуск той же ссылки не качает и не конвертирует заново, если wav уже есть;
- `download-done` отдаёт `title`, `video_id`, `source_path`, `duration_ms`, `download_cached`;
- заготовка `{videoId}.analysis.json` в том же формате, что `src-tauri/src/analysis_cache.rs` (поля можно дописать в задаче 10).

Peaks в это событие пока не класть: их считает аддон в задаче 07.

## Источник

`src-tauri/src/audio.rs` (`normalize_to_wav`), `paths.rs`, `analysis_cache.rs`.

## Готово

После загрузки в папке загрузок лежит `{id}.source.wav`. Второй заход по той же ссылке берёт его с диска.
