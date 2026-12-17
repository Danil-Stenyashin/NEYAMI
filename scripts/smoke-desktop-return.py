"""Chromium UI + independent system-browser context + real Electron-main controller.
This uses a test bridge instead of native Electron IPC/window focus. Never talks to SoundCloud.
"""
import argparse
import json
import subprocess
from pathlib import Path
from urllib.parse import urlparse, parse_qs, urlencode
from uuid import uuid4
from playwright.sync_api import sync_playwright, expect

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--chromium')
parser.add_argument('--screenshot')
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
proc = subprocess.Popen(['node', 'scripts/desktop-return-fixture.mjs'], cwd=root,
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
def request(msg):
    proc.stdin.write(json.dumps(msg) + '\n')
    proc.stdin.flush()
    reply = proc.stdout.readline()
    assert reply, 'fixture exited'
    return json.loads(reply)

try:
    addresses = json.loads(proc.stdout.readline())
    player, broker = addresses['player'], addresses['broker']
    with sync_playwright() as pw:
        launch_args = ['--no-sandbox', '--disable-dev-shm-usage']
        with pw.chromium.launch(executable_path=args.chromium, args=launch_args) as chromium:
            app = chromium.new_context(service_workers='block', viewport={'width': 1200, 'height': 820})
            desktop = app.new_page()
            web = chromium.new_context(service_workers='block').new_page()
            errors, auth = [], []
            desktop.on('pageerror', lambda e: errors.append(str(e)))
            desktop.route('**/*', lambda r: r.continue_() if r.request.url.startswith(player + '/') else r.abort())

            sid = ''
            def simulate(_source, method, *params):
                return request({'type': method, 'args': list(params), 'sid': sid})

            desktop.expose_binding('fixtureIpc', simulate)
            desktop.add_init_script("""window.neyamiDesktopSoundCloud = Object.freeze(Object.fromEntries(
              ['status','begin','open','cancel','items','disconnect','reset'].map(name =>
                [name, (...args) => window.fixtureIpc(name, ...args)]
              )));
            """)

            def oauth(r):
                u = urlparse(r.request.url)
                if r.request.url.startswith(broker + '/'):
                    return r.continue_()
                if u.scheme == 'https' and u.netloc == 'secure.soundcloud.com' and u.path == '/authorize':
                    q = parse_qs(u.query)
                    assert q['client_id'] == ['TEST_ONLY'] and q['code_challenge_method'] == ['S256']
                    assert q['redirect_uri'] == [broker + '/api/soundcloud/callback']
                    auth.append(q)
                    return r.fulfill(status=302, headers={'location': q['redirect_uri'][0] + '?' +
                        urlencode({'state': q['state'][0], 'code': 'FIXTURE_ONLY'})})
                return r.abort()
            web.route('**/*', oauth)

            desktop.goto(player + '/#/login')
            desktop.locator('[name=username]').fill('smoke_' + uuid4().hex[:12])
            desktop.locator('[name=password]').fill('synthetic_password')
            desktop.locator('[data-mode=register]').click()
            expect(desktop.locator('.hero h1')).to_be_visible()
            sid = next(c['value'] for c in app.cookies() if c['name'] == 'sid')
            print('Logged into synthetic desktop account', flush=True)
            desktop.locator('[data-nav=sources]').click()
            desktop.locator('#sc-connect').click()
            pairing = desktop.locator('#sc-pairing')
            expect(pairing).to_be_visible()
            code = pairing.inner_text()
            print('Pairing prompt visible', flush=True)
            desktop.locator('#sc-open').click()
            next_url = request({'type': 'test-open'})['opened']
            assert next_url.startswith(broker + '/api/soundcloud/desktop/approve?flow=') and code not in next_url

            web.goto(next_url)
            assert web.context.cookies() and not any(c['name'] == 'sid' for c in web.context.cookies())
            expect(web.locator('[name=pairing]')).to_be_visible()
            print('Independent browser shows pairing form', flush=True)
            web.locator('[name=pairing]').fill(code)
            web.get_by_role('button', name='Подтвердить код').click()
            expect(web.locator('h1')).to_have_text('Код подтверждён')
            web.get_by_role('link', name='Открыть официальный вход SoundCloud').click()
            expect(web.locator('h1')).to_have_text('Подключение подтверждено')
            print('Mock provider callback accepted', flush=True)
            assert 'FIXTURE_ONLY' not in web.url and 'fixture-refresh' not in web.content()

            expect(desktop.locator('#sc-data-likes')).to_contain_text('Тёплый шум')
            expect(desktop.locator('#sc-data-playlists')).to_contain_text('Тихий вечер')
            expect(desktop.locator('#sc-data-likedPlaylists')).to_contain_text('Медленный город')
            assert request({'type': 'test-open'})['focus'] == 1
            if args.screenshot: desktop.screenshot(path=args.screenshot, full_page=False)
            desktop.locator('#sc-disconnect').click()
            expect(desktop.locator('#sc-connect')).to_be_visible()
            expect(desktop.locator('#sc-data-likes')).to_have_count(0)
            assert not errors, errors
            assert len(auth) == 1
            print('PASS: player UI, desktop-main controller, independent browser confirmation/PKCE, return callback, three lists, disconnect; providers mocked')
finally:
    proc.stdin.close()
    try:
        proc.wait(timeout=4)
    except subprocess.TimeoutExpired:
        proc.kill()
