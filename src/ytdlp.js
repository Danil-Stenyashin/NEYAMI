import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { permalink } from '../public/cloud.js';
import { SoundCloudError } from './soundcloud.js';

const run = promisify(execFile);
const common = ['--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--no-playlist',
  '--no-warnings', '--quiet', '--encoding', 'utf-8', '--socket-timeout', '12', '--retries', '1'];
const fail = (status, msg) => new SoundCloudError(status, msg);
export function profileName(value) {
  const match = typeof value === 'string' && /^(?:https:\/\/(?:(?:www|m)\.)?soundcloud\.com\/)?([a-z0-9_-]{1,100})(?:\/(?:likes|sets)?)?(?:\?[^#]*)?$/i.exec(value.trim());
  if (!match || /^(you|discover|settings|search|upload|pages|stream|charts)$/i.test(match[1])) throw fail(400, 'Укажите ссылку на профиль SoundCloud');
  return match[1].toLowerCase();
}

export function createDownloader(executable = 'yt-dlp', execute = run) {
  let active = 0;
  async function invoke(args, audio, signal) {
    if (active >= 3) throw fail(429, 'Дождитесь завершения предыдущих запросов');
    active++;
    try {
      const { stdout } = await execute(executable, [...common, ...args], {
        shell: false, windowsHide: true, timeout: audio ? 150000 : 30000,
        maxBuffer: audio ? 100 * 1024 * 1024 : 4 * 1024 * 1024, encoding: 'buffer', signal,
      });
      return stdout;
    } catch (e) {
      if (e.code === 'ENOENT') throw fail(503, 'Установите yt-dlp и перезапустите NEYAMI.');
      if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw fail(413, 'Превышен размер загрузки');
      throw fail(502, 'SoundCloud не ответил или запись недоступна. Проверьте сеть и обновите yt-dlp.');
    } finally { active--; }
  }
  async function search(q, signal) {
    if (typeof q !== 'string' || !q.trim() || q.length > 150 || /[\x00-\x1f]/.test(q)) throw fail(400, 'Введите запрос до 150 символов');
    const data = await invoke(['--flat-playlist', '--simulate', '-j', '--', 'scsearch12:' + q.trim()], false, signal);
    return decode(data).slice(0, 12);
  }
  async function library(profile, section, offset, signal) {
    const slug = profileName(profile);
    if (!['likes', 'sets'].includes(section) || !Number.isInteger(offset) || offset < 0 || offset > 10000) throw fail(400, 'Неверная страница');
    const data = await invoke(['--flat-playlist', '--simulate', '-j', '--playlist-start', String(offset + 1),
      '--playlist-end', String(offset + 31), '--', 'https://soundcloud.com/' + slug + '/' + section], false, signal);
    const lines = data.toString('utf8').trim().split('\n');
    return { items: decode(lines.slice(0, 30).join('\n')), next: lines.length > 30 ? offset + 30 : null };
  }
  function decode(data) {
    const results = new Map();
    for (const line of data.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      const item = JSON.parse(line);
      const link = permalink(item.webpage_url || item.url);
      if (link && item.title) results.set(link, { link, title: String(item.title).slice(0, 180),
        artist: String(item.uploader || item.artist || link.split('/')[3]).slice(0, 120) });
    }
    return [...results.values()];
  }
  async function download(link, signal) {
    if (!link || permalink(link) !== link || link.includes('/sets/')) throw fail(400, 'Нужна публичная ссылка на один трек');
    const bytes = await invoke(['--max-filesize', '100M', '--hls-prefer-native', '--fixup', 'never',
      '-f', 'bestaudio[ext=m4a]/bestaudio[ext=mp3]/bestaudio[ext=opus]', '-o', '-', '--', link], true, signal);
    if (!bytes.length) throw fail(422, 'Аудиофайл недоступен');
    return bytes;
  }
  return { search, download, library };
}
