# 07. C++ аддон: peaks

Зависит от: 02.

Можно делать параллельно с 03–06.

## Сделать

`electron/native/`, node-addon-api:

- `computePeaks(wavPath, buckets) -> Float32Array` пар min/max, как `compute_peaks_minmax` в `src-tauri/src/audio.rs`;
- число бакетов: от 8192 до 65536, около 48 на секунду длительности;
- вызов из Node, наружу — IPC `compute_source_peaks`.

React аддон не импортирует.

Детекцию onset и плеер сюда не класть.

## Готово

IPC по пути к wav и числу бакетов возвращает массив min/max. Повтор с большим `buckets` даёт более длинный массив.
