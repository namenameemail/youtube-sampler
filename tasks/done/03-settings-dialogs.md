# 03. Настройки и диалоги папок

Зависит от: 02.

## Сделать

Node в main:

- чтение и запись `~/.config/youtube-sampler/settings.json`;
- поля `downloads_dir`, `samples_dir`;
- если есть только `samples_dir`, проставить `~/Downloads` и сохранить;
- IPC: `get_settings`, `save_app_settings`, `get_downloads_dir`;
- `dialog.showOpenDialog` для `pick_downloads_folder` и `pick_samples_folder` — возвращают путь, сами не пишут файл.

Формат JSON совпадает с текущим `src-tauri/src/settings.rs`, чтобы старые настройки открывались.

## Готово

Сохранение двух папок переживает перезапуск. Выбор папки возвращает путь в renderer.
