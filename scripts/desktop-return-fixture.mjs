/** Test-only terminal bridge for the exact controller used by Electron main. No access to SoundCloud. */
import nodeFs from 'node:fs';
import nodeOs from 'node:os';
import nodePath from 'node:path';
import { createInterface } from 'node:readline';
import { createApp } from '../src/server.js';
import { createSoundCloud, CALLBACK } from '../src/soundcloud.js';
import { desktopSoundCloud } from '../desktop/soundcloud-controller.mjs';

const portBroker = Number(process.env.BROKER_PORT) || 43111;
const portPlayer = Number(process.env.PLAYER_PORT) || 43112;
const broker = 'http://127.0.0.1:' + portBroker;
const player = 'http://127.0.0.1:' + portPlayer;
const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'neyami-return-test-'));
let sid = '', opened = null, focus = 0;
const profile = (title, slug, playlist = false) => ({
  title, user: { username: 'test-fixture' },
  permalink_url: 'https://soundcloud.com/test-fixture/' + (playlist ? 'sets/' : '') + slug,
});
const soundCloud = createSoundCloud({
  id: 'TEST_ONLY', secret: 'TEST_ONLY', redirect: broker + CALLBACK,
}, {
  fetcher: async (target, options) => {
    const u = new URL(target);
    if (u.origin === 'https://secure.soundcloud.com' && u.pathname === '/oauth/token') {
      if (options.body.get('code') !== 'FIXTURE_ONLY' || !options.body.get('code_verifier')) throw new Error('Bad fixture request');
      return Response.json({ access_token: 'fixture', refresh_token: 'fixture-refresh', expires_in: 3600 });
    }
    if (u.origin !== 'https://api.soundcloud.com' || options.headers.Authorization !== 'OAuth fixture') throw new Error('Unexpected request');
    switch (u.pathname) {
      case '/me/likes/tracks':
        return Response.json({ collection: [profile('Тёплый шум', 'warm')] });
      case '/me/playlists':
        return Response.json({ collection: [profile('Тихий вечер', 'chill', true)] });
      case '/me/likes/playlists':
        return Response.json({ collection: [profile('Медленный город', 'city', true)] });
      case '/disconnect': return new Response(null, { status: 204 });
      default: return new Response(null, { status: 404 });
    }
  },
});
const local = createApp({ dataDir: nodePath.join(dir, 'player') });
const remote = createApp({ dataDir: nodePath.join(dir, 'broker'), soundCloud, desktopBrokerEnabled: true });
const listen = (server, port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
await Promise.all([listen(local, portPlayer), listen(remote, portBroker)]);
const desktop = desktopSoundCloud({
  brokerOrigin: broker, allowDev: true,
  getPrincipal: async () => {
    if (!/^[A-Za-z0-9_-]{43}$/.test(sid)) return null;
    const r = await fetch(player + '/api/me', { headers: { Cookie: 'sid=' + sid } });
    const data = await r.json();
    return data.user ? { id: data.user.id, sid } : null;
  },
  openBrowser: async (url) => { opened = url; },
  onLinked: () => { focus += 1; },
});
console.log(JSON.stringify({ broker, player }));
const methods = ['status', 'begin', 'open', 'cancel', 'items', 'disconnect', 'reset'];
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  try {
    const x = JSON.parse(line);
    if (x.type === 'test-open') console.log(JSON.stringify({ opened, focus }));
    else if (methods.includes(x.type)) {
      sid = x.sid;
      console.log(JSON.stringify(await desktop[x.type](...(x.args ?? []))));
    } else console.log(JSON.stringify({ error: 'unknown command' }));
  } catch { console.log(JSON.stringify({ error: 'fixture command failed' })); }
}
desktop.close();
await Promise.all([local, remote].map((server) => new Promise((r) => { server.closeAllConnections(); server.close(r); })));
nodeFs.rmSync(dir, { recursive: true, force: true });
