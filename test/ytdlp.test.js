import test from 'node:test';
import assert from 'node:assert/strict';
import { createDownloader } from '../src/ytdlp.js';

test('yt-dlp: literal arguments and canonical public SoundCloud links', async () => {
  const song = { title: 'a', webpage_url: 'https://soundcloud.com/artist/song' };
  const loader = createDownloader('yt-dlp', async (exe, args, opts) => {
    assert.equal(opts.shell, false);
    assert.ok(args.includes('--ignore-config'));
    assert.equal(args.at(-1), 'scsearch12:hello & goodbye');
    return { stdout: Buffer.from([song, song, { ...song, webpage_url: 'https://example.com/song' }].map(x => JSON.stringify(x)).join('\n')) };
  });
  assert.deepEqual(await loader.search('hello & goodbye'), [{ title: 'a', artist: 'artist', link: song.webpage_url }]);
  await assert.rejects(loader.search('x'.repeat(151)), { status: 400 });
});

test('yt-dlp: no arbitrary URLs or playlists, bounded audio', async () => {
  let count = 0;
  const loader = createDownloader('yt-dlp', async (exe, args, opts) => {
    count++;
    assert.equal(args.at(-1), 'https://soundcloud.com/artist/song');
    assert.equal(opts.maxBuffer, 100 * 1024 * 1024);
    return { stdout: Buffer.from('sample') };
  });
  for (const bad of ['https://localhost/a/b', 'file:///local', 'https://soundcloud.com/x/sets/z', 'https://soundcloud.com/a/b?secret_token=x', '--help']) {
    await assert.rejects(loader.download(bad), { status: 400 });
  }
  assert.equal((await loader.download('https://soundcloud.com/artist/song')).toString(), 'sample');
  assert.equal(count, 1);
});

test('public library: pagination, playlist links and profile validation', async () => {
  const d = createDownloader('yt-dlp', async (_, args) => {
    assert.equal(args.at(-1), 'https://soundcloud.com/test-profile/likes');
    assert.equal(args[args.indexOf('--playlist-start') + 1], '31');
    assert.equal(args[args.indexOf('--playlist-end') + 1], '61');
    const rows = Array.from({length: 31}, (_, i) => JSON.stringify({ title: 'set ' + i,
      webpage_url: 'https://soundcloud.com/artist/sets/s-' + i }));
    return { stdout: Buffer.from(rows.join('\n')) };
  });
  const result = await d.library('https://soundcloud.com/test-profile?utm_source=x', 'likes', 30);
  assert.equal(result.items.length, 30);
  assert.equal(result.next, 60);
  for (const bad of ['https://example.com/a', 'https://soundcloud.com/foo/bar', 'you', 'file:///test']) {
    await assert.rejects(d.library(bad, 'sets', 0), { status: 400 });
  }
  await assert.rejects(d.library('foo', 'private', 0), { status: 400 });
});
