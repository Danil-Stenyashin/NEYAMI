// Запасной путь для звука: если SoundCloud поменял формат потока, а на компьютере установлен yt-dlp,
// NEYAMI попробует скачать трек им. Без yt-dlp всё работает через встроенный клиент SoundCloud.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ScError } from './scapi.js';

const run = promisify(execFile);
const common = ['--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--no-playlist',
  '--no-warnings', '--quiet', '--encoding', 'utf-8', '--socket-timeout', '12', '--retries', '1'];
const fail = (status, msg) => new ScError(status, msg);

/** Только публичная ссылка на один трек: https://soundcloud.com/артист/трек */
export function trackLink(input) {
  try {
    const u = new URL(input);
    if (u.origin !== 'https://soundcloud.com' || u.username || u.password || u.search || u.hash) return null;
    return /^\/[\w-]+\/[\w-]+$/.test(u.pathname) && !/^\/(search|discover|you|settings|upload|pages)\//i.test(u.pathname) ? u.href : null;
  } catch { return null; }
}

export function createDownloader(executable = 'yt-dlp', execute = run) {
  let active = 0;
  async function download(link, signal) {
    if (!trackLink(link)) throw fail(400, 'Нужна публичная ссылка на один трек');
    if (active >= 2) throw fail(429, 'Дождитесь завершения предыдущих загрузок');
    active++;
    try {
      const { stdout } = await execute(executable, [...common, '--max-filesize', '100M', '--hls-prefer-native', '--fixup', 'never',
        '-f', 'bestaudio[ext=m4a]/bestaudio[ext=mp3]/bestaudio[ext=opus]', '-o', '-', '--', link], {
        shell: false, windowsHide: true, timeout: 150000, maxBuffer: 100 * 1024 * 1024, encoding: 'buffer', signal,
      });
      if (!stdout.length) throw fail(422, 'Аудиофайл недоступен');
      return stdout;
    } catch (e) {
      if (e instanceof ScError) throw e;
      if (e.code === 'ENOENT') throw fail(503, 'yt-dlp не установлен');
      if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw fail(413, 'Превышен размер загрузки');
      throw fail(502, 'yt-dlp не смог скачать запись');
    } finally { active--; }
  }
  return { download };
}
