# YouTube Sampler

Десктопное приложение (Tauri 2 + Rust): скачать аудио с YouTube, автоматически нарезать на сэмплы, посмотреть вейвформы и сохранить WAV.

## Что умеет

- Скачивание аудио по ссылке (yt-dlp + ffmpeg, sidecar-бинарники внутри проекта)
- Общая вейвформа файла с разметкой найденных сэмплов
- Два режима детекции: **по тишине** и **по ударам**
- Порог тишины отображается на вейвформе
- Воспроизведение удержанием мыши (overview и карточки сэмплов)
- Экспорт сэмплов в выбранную папку

## Требования

- **Node.js** 18+
- **Rust** (stable)
- **Linux / macOS** — скрипт `npm run setup` ставит системные зависимости Tauri, Rust (через rustup), npm-пакеты и sidecars

Sidecars (скачиваются автоматически):

- `yt-dlp`
- `ffmpeg`

## Установка

```bash
cd youtube-sampler
npm run setup
```

Скрипт `scripts/setup-deps.sh`:

- на **Linux** — apt-пакеты для Tauri, rustup, `npm install`, sidecars для текущей платформы;
- на **macOS** — Homebrew-утилиты, проверка Xcode CLT, rustup, npm, sidecars.

Sidecars можно обновить отдельно:

```bash
npm run fetch-binaries
```

## Запуск (разработка)

```bash
npm run tauri dev
```

UI открывается только внутри Tauri — не через обычный браузер.

## Сборка

```bash
npm run setup   # если ещё не делали
npm run build
```

`npm run build` скачивает sidecars и собирает релиз через `tauri build`.

Артефакты: `src-tauri/target/release/bundle/`.

Сборка **unsigned** (без code signing).

### Gatekeeper / SmartScreen

**macOS:** ПКМ → Открыть, или:

```bash
xattr -cr "/path/to/YouTube Sampler.app"
```

**Windows:** «Подробнее» → «Выполнить в любом случае».

## Использование

1. Вставь ссылку на YouTube-видео.
2. Для age-restricted: **YouTube login** (cookies из Chrome).
3. Нажми **Скачать** — аудио сохранится в `~/Downloads`, появится overview-вейвформа.
4. Выбери папку для сэмплов.
5. Настрой режим детекции и параметры.
6. Нажми **Анализировать** — WAV-сэмплы сохранятся в подпапку с названием видео.

### Управление вейвформой

| Действие | Где |
|----------|-----|
| Удержание мыши | Воспроизведение с точки (overview) или сэмпла (карточка / рамка на overview) |
| Отпускание | Остановка |
| Слайдер «Порог тишины» | Красная полоса на overview показывает уровень порога |

### Режимы детекции

**По тишине**

- Порог тишины (dB) — уровень, ниже которого считается пауза
- Мин. пауза — длительность тишины для разделения сэмплов
- Мин. длина сэмпла

**По ударам**

- Чувствительность, мин./макс. длина сэмпла

## Куда сохраняется

| Что | Путь |
|-----|------|
| Скачанное аудио | `~/Downloads/{video_id}.{ext}` |
| Сэмплы | `{выбранная_папка}/{название_видео}/sample_001.wav`, … |
| Настройки | `~/.config/youtube-sampler/settings.json` |
| Временные job-файлы | `$TMPDIR/youtube-sampler/{job_id}/` |
| Лог | `$TMPDIR/youtube-sampler/sampler.log` |

На Linux обычно: `/tmp/youtube-sampler/sampler.log`.

Лог также доступен в UI: блок **Лог** внизу окна.

## Runtime-зависимости собранного приложения

- **Node.js** в PATH — yt-dlp решает JS-challenge YouTube (18+)
- **Chrome**, залогиненный в YouTube — для cookies на age-restricted видео (кнопка YouTube login)

## Структура проекта

```
youtube-sampler/
├── src/                 # UI (HTML, CSS, JS)
├── src-tauri/           # Rust-бэкенд, Tauri config
│   ├── src/
│   │   ├── download.rs  # yt-dlp
│   │   ├── audio.rs     # WAV, peaks
│   │   ├── segment.rs   # детекция сэмплов
│   │   └── lib.rs       # Tauri commands
│   └── binaries/        # yt-dlp, ffmpeg (не в git)
└── scripts/
    ├── setup-deps.sh
    └── fetch-binaries.sh
```

## Частые проблемы

**Sidecar not found**

```bash
npm run fetch-binaries
```

**Ошибка на Linux при сборке Tauri**

Переустанови системные зависимости:

```bash
npm run setup
```

Или вручную: [Tauri prerequisites](https://tauri.app/start/prerequisites/).

**Сэмплы не найдены**

Смени режим, ослабь порог тишины или уменьши мин. паузу.

**Скачивание / анализ зависли**

Открой лог в приложении или `$TMPDIR/youtube-sampler/sampler.log`. Кнопка **Отмена** прерывает текущую задачу.
