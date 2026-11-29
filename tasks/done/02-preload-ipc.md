# 02. Preload и IPC

Зависит от: 01.

## Сделать

- `electron/preload.js`: `contextBridge` отдаёт `window.sampler.invoke(channel, payload)` и `window.sampler.on(event, cb)`.
- Main обрабатывает `ping` и отвечает `"ok"`.
- Канал событий с main в renderer (проверка на тестовом событии).
- `contextIsolation: true`, `nodeIntegration: false`.

Имена будущих событий, которые preload должен уметь прокидывать без отдельной обвязки на каждое:

`job-progress`, `job-stage`, `job-log`, `download-done`, `download-error`, `playback-tick`, `playback-ended`, `source-waveform`.

## Источник

Команды в `src-tauri/src/lib.rs` (`invoke_handler`). Вызовы `window.__TAURI__` в `src/main.js` позже заменяются на `window.sampler`.

## Готово

Renderer вызывает `invoke("ping")` и получает `"ok"`. Подписка на событие из main срабатывает в React.
