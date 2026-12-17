"""Real Chromium with mocked OAuth provider; run only against soundcloud-fixture.mjs."""
import argparse
from urllib.parse import urlparse, parse_qs, urlencode
from playwright.sync_api import sync_playwright, expect
import uuid

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('--chromium')
p.add_argument('--base', default='http://127.0.0.1:43111')
p.add_argument('--screenshot')
args = p.parse_args()
root = urlparse(args.base)
assert root.scheme == 'http' and root.hostname == '127.0.0.1'
with sync_playwright() as pw:
    with pw.chromium.launch(executable_path=args.chromium, args=['--no-sandbox', '--disable-dev-shm-usage']) as browser:
        page = browser.new_page(viewport={'width': 1200, 'height': 820}, service_workers='block')
        errors, hits = [], []
        page.on('pageerror', lambda e: errors.append(str(e)))
        def handle(r):
            u = urlparse(r.request.url)
            if u.netloc == root.netloc:
                return r.continue_()
            if u.scheme == 'https' and u.netloc == 'secure.soundcloud.com' and u.path == '/authorize':
                q = parse_qs(u.query)
                assert q['client_id'] == ['TEST_ONLY'] and q['code_challenge_method'] == ['S256']
                assert q['redirect_uri'] == [args.base + '/api/soundcloud/callback']
                hits.append(q)
                return r.fulfill(status=302, headers={'location': q['redirect_uri'][0] + '?' +
                    urlencode({'state': q['state'][0], 'code': 'FIXTURE_ONLY'})})
            return r.abort()
        page.route('**/*', handle)
        page.goto(args.base + '/#/login')
        page.locator('[name=username]').fill('smoke_' + uuid.uuid4().hex[:12])
        page.locator('[name=password]').fill('synthetic_password')
        page.locator('[data-mode=register]').click()
        expect(page.locator('.hero h1')).to_be_visible()
        page.locator('[data-nav=sources]').click()
        expect(page.locator('#sc-connect')).to_be_enabled()
        page.locator('#sc-connect').click()
        expect(page.locator('#sc-data-likes li')).to_have_count(1)
        expect(page.locator('#sc-data-likes li a').first).to_have_attribute('href', 'https://soundcloud.com/example-fixture/warm')
        expect(page.locator('#sc-data-playlists')).to_contain_text('Тихий вечер')
        expect(page.locator('#sc-data-likedPlaylists')).to_contain_text('Медленный город')
        page.locator('[name=term]').fill('ночь')
        page.locator('[name=term]').press('Enter')
        expect(page.locator('#sc-results')).to_contain_text('Поиск ночь')
        page.locator('#sc-results button.icon-btn').click()
        expect(page.locator('.cloud-player iframe')).to_have_count(1)
        assert 'example-fixture%2Ffound' in page.locator('.cloud-player iframe').get_attribute('src')
        page.locator('#sc-more-likes').click()
        expect(page.locator('#sc-data-likes li')).to_have_count(2)
        expect(page.locator('#sc-more-likes')).to_be_hidden()
        page.locator('#sc-reload').click()
        expect(page.locator('#sc-data-likes li')).to_have_count(1)
        if args.screenshot: page.screenshot(path=args.screenshot, full_page=False)
        page.locator('#sc-disconnect').click()
        expect(page.locator('#sc-connect')).to_be_enabled()
        expect(page.locator('#sc-data-likes')).to_have_count(0)
        assert not errors, errors
        assert len(hits) == 1, hits
        print('PASS: mock authorization and callback, lists auto-load, pagination, refresh, disconnect; no traffic to SoundCloud')
