/** Disposable single-process API test fixture. It never contacts SoundCloud. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { createSoundCloud, CALLBACK } from '../src/soundcloud.js';

const port = Number(process.env.PORT) || 43111;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neyami-sc-ui-'));
const profile = (title, slug, playlist = false) => ({
  title, user: { username: 'example-fixture' },
  permalink_url: 'https://soundcloud.com/example-fixture/' + (playlist ? 'sets/' : '') + slug,
});
const soundCloud = createSoundCloud({
  id: 'TEST_ONLY', secret: 'TEST_ONLY', redirect: 'http://127.0.0.1:' + port + CALLBACK,
}, {
  fetcher: async (target, options) => {
    const u = new URL(target);
    if (u.origin === 'https://secure.soundcloud.com' && u.pathname === '/oauth/token') {
      if (options.body.get('code') !== 'FIXTURE_ONLY' || !options.body.get('code_verifier')) throw new Error('Bad fixture request');
      return Response.json({ access_token: 'fixture', refresh_token: 'fixture-refresh', expires_in: 3600 });
    }
    if (u.origin !== 'https://api.soundcloud.com' || options.headers.Authorization !== 'OAuth fixture') throw new Error('Unexpected request');
    switch (u.pathname) {
      case '/tracks':
        return Response.json({ collection: [profile('Поиск ' + u.searchParams.get('q'), 'found')] });
      case '/me/likes/tracks':
        return Response.json(u.searchParams.has('cursor')
          ? { collection: [profile('Ночная волна', 'night')] }
          : { collection: [profile('Тёплый шум', 'warm')],
              next_href: 'https://api.soundcloud.com/me/likes/tracks?cursor=fixture' });
      case '/me/playlists':
        return Response.json({ collection: [profile('Тихий вечер', 'chill', true)] });
      case '/me/likes/playlists':
        return Response.json({ collection: [profile('Медленный город', 'city', true)] });
      case '/disconnect':
        return new Response(null, { status: 204 });
      default:
        return Response.json({}, { status: 404 });
    }
  },
});
const server = createApp({ dataDir: dir, soundCloud });
const stop = () => {
  server.closeAllConnections();
  server.close(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
};
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
server.listen(port, '127.0.0.1', () => console.log('Mock only: http://127.0.0.1:' + port));
