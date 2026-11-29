# 09. Анализ диапазона

Зависит от: 06, 07.

## Сделать

- IPC `analyze_youtube_audio`: url, title, sourcePath, samplesDir, detection, analyzeRanges (`startMs`/`endMs`), existingSegments;
- режим тишины: ffmpeg `silencedetect` на диапазон, разбор stderr в Node;
- режим ударов: функция аддона по PCM диапазона, порт onset из `src-tauri/src/segment.rs`;
- уже покрытые куски выделения не анализируются повторно (`subtractRanges`);
- отмена анализа через `cancel_job`, прогресс в `job-progress`.

Нарезку файлов и карточки — задача 10. Здесь результат — список границ сегментов.

## Готово

«Анализировать» по жёлтому выделению находит интервалы в обоих режимах. Повтор того же куска не запускает детекцию. Отмена останавливает джоб.
