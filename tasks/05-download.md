# 05. Скачивание через yt-dlp

Зависит от: 04.

## Сделать

Node, `child_process`, бинарники из `scripts/fetch-binaries.sh`:

- `download_youtube_audio`: Enter на URL, шаг download, прогресс `job-progress` / `job-stage` / `job-log`;
- `cancel_job` возвращает на шаг URL;
- ошибка — `download-error` и возврат на URL;
- YouTube login: cookies браузера, как `src-tauri/src/youtube_auth.rs`;
- `check_sidecars` для yt-dlp и ffmpeg;
- лог: путь и хвост файла.

Кэш `{id}.source.wav` и анализ — в задаче 06. На этом шаге достаточно скачанного аудио и события об окончании загрузки.

## Источник

`src-tauri/src/download.rs`, `ytdlp.rs`, `youtube_auth.rs`, `formats.rs`.

## Готово

Ссылка качается, прогресс виден, отмена и ошибка возвращают на URL. Login для age-restricted работает как сейчас.
