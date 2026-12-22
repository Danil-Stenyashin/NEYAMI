# Проверка NEYAMI

`npm test` запускает тесты Node. Сеть и настоящий SoundCloud не нужны: `test/fake-soundcloud.js` подменяет его API, ключ `client_id`, MP3 и поток HLS с AAC. Тесты проверяют поиск, ссылки, перенос лайков, похожие треки в волне, кеш с вытеснением, перемотку, склейку AAC в M4A, переходы, свои плейлисты, историю, страницы артистов и сохранение очереди между запусками.

## Настоящий SoundCloud

```sh
node scripts/check-soundcloud.mjs          # или свой запрос: node scripts/check-soundcloud.mjs "deep house"
```

Скрипт получает ключ SoundCloud, ищет треки, открывает ссылку, берёт похожие и скачивает звук одного трека. Данные NEYAMI он не трогает. Если какой-то шаг не прошёл, SoundCloud мог изменить сайт или его адреса закрыты сетью.

## Браузер

Для браузерных сценариев нужен Python с пакетом Playwright и Chromium. Передайте путь к Edge или Chrome параметром `--chromium` либо установите Chromium командой `python -m playwright install chromium`.

Тестовый каталог из синтетических WAV создаётся отдельно от рабочих данных. В PowerShell:

```powershell
$env:DATA_DIR = "$PWD\dist\test-library"
$env:PORT = "43109"
npm run seed
npm start
```

Пока сервер работает, в другом терминале запустите `python scripts/smoke-browser.py` (вход, лайки, форма звука, DJ-сведение двух дек, пауза) и `python scripts/smoke-offline.py` (вёрстка, офлайн, перемотка, удаление сохранённого).

## Windows

Workflow «Windows-приложение» собирает установщик, ставит его на чистую Windows, запускает приложение и проверяет первый экран: окно открылось, каталог пуст, есть раздел SoundCloud. Снимок окна сохраняется в артефактах сборки.
