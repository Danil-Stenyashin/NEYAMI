# Проверка NEYAMI

`npm test` запускает тесты Node. Для браузерных сценариев нужен Python с пакетом Playwright и Chromium. Передайте путь к Edge или Chrome параметром `--chromium` либо установите Chromium командой `python -m playwright install chromium`.

Для локального тестового каталога выполните в PowerShell в чистой копии проекта без ключей:

```powershell
$env:DATA_DIR = "$PWD\dist\test-library"
$env:PORT = "43109"
npm run seed
npm start
```

Пока тестовый сервер работает, в другом терминале запустите `python scripts/smoke-browser.py` и `python scripts/smoke-offline.py`. Для проверки входа запустите `node scripts/soundcloud-fixture.mjs` и в отдельном терминале `python scripts/smoke-soundcloud.py`. Остановите fixture перед запуском `python scripts/smoke-desktop-return.py`, поскольку оба используют порт 43111.

В тестах OAuth провайдер подменён. Сценарий Windows вызывает настоящий контроллер и два контекста браузера с тестовым транспортом вместо Electron IPC. Проверка не требует аккаунта SoundCloud. Запуск установленной программы и чистый первый экран проверяет Windows workflow.
