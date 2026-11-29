# Задачи: Electron + React + Node

Порядок выполнения. Rust и Tauri не трогать, пока не закрыта `13-retire-tauri`.

| # | Файл | Зависит от |
|---|------|------------|
| 01 | [01-scaffold.md](done/01-scaffold.md) | — |
| 02 | [02-preload-ipc.md](done/02-preload-ipc.md) | 01 |
| 03 | [03-settings-dialogs.md](done/03-settings-dialogs.md) | 02 |
| 04 | [04-wizard-ui.md](done/04-wizard-ui.md) | 03 |
| 05 | [05-download.md](done/05-download.md) | 04 |
| 06 | [06-wav-cache.md](done/06-wav-cache.md) | 05 |
| 07 | [07-native-peaks.md](done/07-native-peaks.md) | 02 |
| 08 | [08-wavesurfer.md](done/08-wavesurfer.md) | 06, 07 |
| 09 | [09-analyze.md](done/09-analyze.md) | 06, 07 |
| 10 | [10-samples.md](done/10-samples.md) | 09 |
| 11 | [11-playback.md](done/11-playback.md) | 07 |
| 12 | [12-hold-playback-ui.md](done/12-hold-playback-ui.md) | 08, 10, 11 |
| 13 | [13-retire-tauri.md](13-retire-tauri.md) | 12 |

07 можно делать параллельно с 03–06. 11 — параллельно с 08–10, после 07.
