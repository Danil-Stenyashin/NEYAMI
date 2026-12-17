// Точка запуска NEYAMI: `npm start`, а на Windows — двойной щелчок по NEYAMI.cmd.
//   --open   открыть NEYAMI в системном браузере (NEYAMI_BROWSER=edge для окна Edge)
//   PORT, DATA_DIR — порт и папка с данными
import { readConfig } from './config.js';
import { createDownloader } from './ytdlp.js';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createSoundCloud, readSoundCloudEnv } from './soundcloud.js';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Для NEYAMI нужен Node.js 22.13 или новее (сейчас ${process.versions.node}). Скачайте LTS: https://nodejs.org`);
  process.exit(1);
}
const { createApp } = await import('./server.js'); // после проверки: node:sqlite есть не везде

const config = readConfig(new URL('../.env', import.meta.url));
const soundCloud = createSoundCloud(readSoundCloudEnv(config));
const localOAuth = soundCloud.origin?.startsWith('http:') ? new URL(soundCloud.origin) : null;
const port = Number(config.PORT || localOAuth?.port) || 3000;
const local = localOAuth && Number(localOAuth.port) === port ? localOAuth.origin : 'http://localhost:' + port;
const lan = config.NEYAMI_LAN === '1' && !soundCloud.configured;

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


const server = createApp({ dataDir: config.DATA_DIR, soundCloud, downloader: createDownloader(config.NEYAMI_YTDLP_PATH || undefined),
  desktopBrokerEnabled: config.NEYAMI_SOUNDCLOUD_DESKTOP_BROKER === '1' });
server.on('error', (err) => {
  if (err.code !== 'EADDRINUSE') throw err;
  console.error('Порт занят. Закройте второй сервер или измените PORT в .env.');
  process.exit(1);
});
server.listen(port, lan ? undefined : (localOAuth?.hostname === '[::1]' ? '::1' : '127.0.0.1'), () => {
  console.log('NEYAMI запущен', local);
  if (soundCloud.configured) console.log('Адрес для входа в SoundCloud', soundCloud.origin);
  else if (config.SOUNDCLOUD_CLIENT_ID || config.SOUNDCLOUD_REDIRECT_URI) console.warn('Проверьте три параметра SoundCloud в .env');
  if (lan) for (const ip of lanAddresses()) console.log('Wi-Fi http://' + ip + ':' + port);
  console.log('Не закрывайте это окно, пока слушаете музыку. Для остановки нажмите Ctrl+C');
  if (process.argv.includes('--open')) openApp(local + '/#/wave');
});
