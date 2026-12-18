// Проверка связи с настоящим SoundCloud: node scripts/check-soundcloud.mjs [запрос]
// Ничего не сохраняет в данные NEYAMI. Код выхода 0 — всё работает.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createScApi } from '../src/scapi.js';

const query = process.argv[2] || 'lofi';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neyami-sc-check-'));
const api = createScApi({ dataDir: dir });

async function step(name, run) {
  const started = Date.now();
  try {
    const note = await run();
    console.log(`✓ ${name} · ${Date.now() - started} мс${note ? ' · ' + note : ''}`);
    return true;
  } catch (error) {
    console.log(`✗ ${name} · ${error.message}`);
    return false;
  }
}

let track = null;
const results = [
  await step('ключ SoundCloud', async () => (await api.refreshId()).slice(0, 4) + '…'),
  await step(`поиск «${query}»`, async () => {
    const page = await api.search(query, { limit: 20 });
    track = page.items.find((t) => !t.blocked && !t.preview) ?? null;
    if (!track) throw new Error('нет треков, доступных целиком');
    return `${page.items.length} треков, первый целиком: ${track.artist} — ${track.title}`;
  }),
];
if (track) {
  results.push(
    await step('ссылка на трек', async () => {
      const found = await api.resolve(track.link);
      return `${found.kind}: ${found.tracks[0]?.title}`;
    }),
    await step('похожие треки', async () => `${(await api.related(track.sc_id)).length} шт.`),
    await step('звук', async () => {
      const audio = await api.audio(track.sc_id);
      return `${(audio.data.length / 1048576).toFixed(1)} МБ, ${audio.mime}`;
    }),
  );
}
fs.rmSync(dir, { recursive: true, force: true });
process.exitCode = results.every(Boolean) ? 0 : 1;
