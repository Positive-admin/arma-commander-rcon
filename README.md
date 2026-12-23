# Arma Commander — Панель администрирования серверов Arma (Rust + Tauri 2)

**Arma Commander** — сверхлёгкая многопользовательская клиент-серверная панель администрирования игровых серверов **Arma 2, Arma 3, Arma Reforger и DayZ**, построенная на нативном стеке **Rust + Tauri 2 (WebView2) + React/TypeScript + MariaDB/MySQL**.

## Ключевые преимущества v1.0.0
- **Сверхлёгкие установочники Windows (NSIS) + Android APK:**
  - Клиент администратора Windows (`Arma-Commander-Setup-1.0.0.exe`): **~4,5 МБ**
  - Управляющий Сервер 24/7 Windows (`Arma-Commander-Server-Setup-1.0.0.exe`): **~6,5 МБ**
  - Мобильный клиент для смартфонов Android (`Arma-Commander-Android-1.0.0.apk`): нативная сборка Tauri 2 с мобильным интерфейсом (нижняя навигация, карточки игроков, мобильный чат)
- **Минимальное потребление ОЗУ:** нативный Rust-сервер 24/7 потребляет **~10–15 МБ ОЗУ**, а клиент использует системный WebView2 вместо встроенного Chromium.
- **Системный трей и Служба Windows:** динамический статус в трее (`Онлайн / Служба • Порт 3000 • MySQL OK`), галочка автозапуска Windows (`HKCU\...\Run`) и установка в 1 клик как настоящей **Службы Windows** (работает 24/7 даже до входа пользователя в систему).
- **Полнодуплексный BattlEye UDP RCON + Steam A2S (`arma-rcon-core`):** постоянные UDP-сессии с перехватом живого чата (`0x02`), строгая изоляция серверов на одном IP по `serverId` и режим «Только статус и список игроков» для **Arma Reforger**.
- **Автономная BattlEye модерация (`arma-moderation-core`):** фильтр никнеймов, Whitelist, мат-фильтр с предупреждениями, анти-флуд, VIP-слоты, кик за простой в лобби, чат-команды и синхронизация по WebSocket/SSE.
- **Автообновления без VPN:** встроенный сервер раздачи обновлений `/api/updates/*` (`HTTP 206 Range` + `latest.yml` / `server.yml` + SHA-512) и поддержка GitHub Releases.

## Структура проекта
```text
├── Cargo.toml                 # Общий Rust Cargo Workspace
├── crates/
│   ├── arma-rcon-core/        # BattlEye UDP RCON, Steam A2S, фильтр Arma Reforger
│   └── arma-moderation-core/         # Автономный движок BattlEye модерации
├── server-rs/                 # Нативный 24/7 Сервер (Tokio + Axum + SQLx MariaDB + Windows Service)
├── src-tauri/                 # Нативный Клиент администратора (Tauri 2 + WebView2)
├── src-tauri-server/          # Нативный Управляющий Сервер 24/7 (GUI + Трей + Служба Windows)
├── src/                       # React + TypeScript интерфейс
├── scripts/                   # Проверка приватности, синхронизация CHANGELOG и сборка релиза
└── .github/workflows/         # Автоматические CI-проверки и сборка релизов GitHub Actions
```

## Быстрый старт и настройка БД
- Подробная инструкция по первичной установке MariaDB/MySQL с нуля: [SETUP-GUIDE.md](SETUP-GUIDE.md)
- SQL-схема базы данных: [src/db/init-schema.sql](src/db/init-schema.sql)
- История изменений: [CHANGELOG.md](CHANGELOG.md)

## Локальная сборка на Windows
Требуется: Node.js 22+, Rust (`rustup`), Visual Studio C++ Build Tools.

```powershell
npm.cmd install
powershell -ExecutionPolicy Bypass -File .\build-v2-local.ps1
```
