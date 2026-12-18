import test from 'node:test';
import assert from 'node:assert/strict';
import { createDownloader, trackLink } from '../src/ytdlp.js';

test('yt-dlp (запасной путь): только публичная ссылка на трек, ограниченный размер', async () => {
  let count = 0;
  const loader = createDownloader('yt-dlp', async (exe, args, opts) => {
    count++;
    assert.equal(opts.shell, false);
    assert.ok(args.includes('--ignore-config'));
    assert.equal(args.at(-1), 'https://soundcloud.com/artist/song');
    assert.equal(opts.maxBuffer, 100 * 1024 * 1024);
    return { stdout: Buffer.from('sample') };
  });
  for (const bad of ['https://localhost/a/b', 'file:///local', 'https://soundcloud.com/x/sets/z', 'https://soundcloud.com/a/b?secret_token=x', '--help']) {
    await assert.rejects(loader.download(bad), { status: 400 });
  }
  assert.equal((await loader.download('https://soundcloud.com/artist/song')).toString(), 'sample');
  assert.equal(count, 1);
  assert.equal(trackLink('https://soundcloud.com/search/sounds'), null);
});

test('yt-dlp: понятная ошибка, если программа не установлена', async () => {
  const loader = createDownloader('yt-dlp', async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); });
  await assert.rejects(loader.download('https://soundcloud.com/artist/song'), { status: 503 });
});
