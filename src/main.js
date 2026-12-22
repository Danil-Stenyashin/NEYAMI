// Точка запуска NEYAMI: `npm start`, а на Windows — двойной щелчок по NEYAMI.cmd.
//   --open   открыть NEYAMI в системном браузере (NEYAMI_BROWSER=edge для окна Edge)
//   PORT, DATA_DIR — порт и папка с данными
import { readConfig } from './config.js';
import { createDownloader } from './ytdlp.js';
import os from 'node:os';
import { spawn } from 'node:child_process';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Для NEYAMI нужен Node.js 22.13 или новее (сейчас ${process.versions.node}). Скачайте LTS: https://nodejs.org`);
  process.exit(1);
}
const { createApp } = await import('./server.js'); // после проверки: node:sqlite есть не везде

const config = readConfig(new URL('../.env', import.meta.url));
const port = Number(config.PORT) || 3000;
const local = 'http://localhost:' + port;
const lan = config.NEYAMI_LAN === '1';

function lanAddresses() {
  const out = [];
  let interfaces;
  try { interfaces = os.networkInterfaces(); } catch { return out; }
  for (const list of Object.values(interfaces)) {
    for (const a of list ?? []) if ((a.family === 'IPv4' || a.family === 4) && !a.internal) out.push(a.address);
  }
  return out;
}

function openApp(url) {
  const opts = { detached: true, stdio: 'ignore' };
  try {
    if (process.platform === 'win32') {
      // Edge есть в любой Windows 10/11; --app открывает отдельное окно без адресной строки
      const cmd = config.NEYAMI_BROWSER !== 'edge' ? `start "" "${url}"` : `start "" msedge --app=${url}`;
      spawn('cmd', ['/c', cmd], { ...opts, windowsVerbatimArguments: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], opts).unref();
    } else {
      spawn('xdg-open', [url], opts).on('error', () => {}).unref();
    }
  } catch {
    console.log(`Откройте в браузере: ${url}`);
  }
}


const server = createApp({ dataDir: config.DATA_DIR, downloader: createDownloader(config.NEYAMI_YTDLP_PATH || undefined),
  cacheMb: Number(config.NEYAMI_CACHE_MB) || undefined,
  // Вход без пароля — только когда NEYAMI открывают на своём компьютере (--open) или явно включили.
  // На сервере за прокси все запросы приходят с 127.0.0.1, и отличить хозяина от чужого нельзя.
  localAccess: config.NEYAMI_LOCAL_LOGIN === '1' || (process.argv.includes('--open') && config.NEYAMI_LOCAL_LOGIN !== '0'),
  registration: config.NEYAMI_REGISTRATION !== '0' });
server.on('error', (err) => {
  if (err.code !== 'EADDRINUSE') throw err;
  console.error('Порт занят. Закройте второй сервер или измените PORT в .env.');
  process.exit(1);
});
server.listen(port, lan ? undefined : '127.0.0.1', () => {
  console.log('NEYAMI запущен', local);
  if (lan) for (const ip of lanAddresses()) console.log('Wi-Fi http://' + ip + ':' + port);
  console.log('Не закрывайте это окно, пока слушаете музыку. Для остановки нажмите Ctrl+C');
  if (process.argv.includes('--open')) openApp(local + '/#/wave');
});
