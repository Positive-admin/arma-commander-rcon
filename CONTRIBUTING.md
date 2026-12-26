# Руководство для контрибьюторов

Спасибо за интерес к развитию **Arma Commander** (Rust + Tauri 2 + React/TypeScript)!

## Правила перед отправкой коммита / Pull Request

1. **Никаких персональных данных и секретов в коде:**
   - Не добавляйте реальные IP-адреса, домены, пароли, логины, токены VK/Telegram/Discord, реальные SteamID64 или названия рабочих БД.
   - Используйте только нейтральные заглушки (`127.0.0.1`, `198.51.100.*`, `203.0.113.*`, `example.com`, `arma_commander`, `YOUR_*`).
   - Перед коммитом обязательно выполните:
     ```bash
     npm run privacy:check
     ```

2. **Синхронизация версий и истории изменений:**
   - Все изменения версий ведутся в [`src/data/changelog.json`](./src/data/changelog.json), а номер версии указывается в `package.json`, `Cargo.toml`, `src-tauri/tauri.conf.json`, `src-tauri-server/tauri.conf.json` и `src/App.tsx`.
   - После изменения версии выполните:
     ```bash
     npm run changelog:sync
     node scripts/sync-version-changelog.cjs --check
     ```

3. **Полная проверка типов, сборки фронтенда и Rust-тестов:**
   ```bash
   node --check scripts/patch-android-native.cjs
   npx tsc --noEmit
   npm run build
   cargo test -p arma-rcon-core -p arma-moderation-core -p arma-commander-server
   cargo check -p arma-commander-client -p arma-commander-server-gui
   ```

4. **Изменения нативного Android-слоя (`src-tauri/android-native/*.kt`):**
   - Используйте только стандартные API Android SDK (совместимые с `compileSdk 34` и `35+`), без добавления тяжёлых сторонних Gradle-зависимостей.
   - При добавлении новых `@JavascriptInterface` классов или Android-компонентов не забывайте обновлять правила ProGuard/R8 в [`scripts/patch-android-native.cjs`](./scripts/patch-android-native.cjs).

5. **Формат коммитов (Conventional Commits):**
   - `feat: ...` — новая функциональность
   - `fix: ...` — исправление ошибки
   - `perf: ...` — оптимизация производительности
   - `sec: ...` — усиление безопасности
   - `docs: ...` — документация
   - `chore: ...` — обслуживание, CI и релизы
