# 01. Каркас Electron + Vite + React

Зависит от: нет.

## Сделать

- `renderer/` — Vite + React, точка входа окна.
- `electron/main/` — создание окна без рамки, загрузка Vite в dev и `dist` в prod.
- Зависимости: `electron`, `vite`, `react`, `react-dom`.
- Скрипт `npm run dev`: Vite и Electron вместе.
- Пустое окно открывается, React рисует заголовок приложения.

## Не делать

Перенос UI, IPC-команд, нативного аддона, удаление Tauri.

## Готово

`npm run dev` открывает окно Electron с React-страницей.
