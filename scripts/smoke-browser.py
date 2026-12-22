"""Opt-in UI test on an isolated install populated by npm run seed. No external traffic."""
import argparse
import time
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright, expect

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--base', default='http://127.0.0.1:43109')
parser.add_argument('--chromium')
parser.add_argument('--screenshot')
args = parser.parse_args()
origin = urlparse(args.base)
assert origin.scheme == 'http' and origin.hostname in {'localhost', '127.0.0.1'}, 'Use a disposable local seed store'

with sync_playwright() as pw:
    launch_args = ['--no-sandbox', '--disable-dev-shm-usage']
    with pw.chromium.launch(executable_path=args.chromium, args=launch_args) as browser:
        page = browser.new_page(viewport={'width': 1200, 'height': 820}, service_workers='block')
        errors, events, queries = [], [], []
        page.route('**/*', lambda r: r.continue_() if urlparse(r.request.url).netloc == origin.netloc else r.abort())
        page.on('pageerror', lambda e: errors.append(str(e)))
        def log(request):
            if request.url.endswith('/api/events'):
                events.append(request.post_data_json)
            if '/api/wave/mix?' in request.url:
                queries.append(request.url)
        page.on('request', log)
        page.goto(args.base + '/#/login')
        page.locator('[name=username]').fill('smoke_' + __import__('uuid').uuid4().hex[:12])
        page.locator('[name=password]').fill('synthetic_password')
        page.locator('[data-mode=register]').click()
        expect(page.locator('#wave-start')).to_be_visible()
        page.goto(args.base + '/#/new')
        rows = page.locator('.track')
        first, second = rows.nth(0), rows.nth(1)
        title2 = second.locator('.title').inner_text().strip()
        for row in [first, second]:
            row.locator('[data-act=like]').click()
            expect(row.locator('[data-act=like]')).to_have_class('icon-btn active')
        page.goto(args.base + '/#/likes')
        expect(page.locator('#likes-mix')).to_be_visible()
        page.locator('#likes-mix').click()
        expect(page.locator('#p-title')).to_have_text(title2)
        expect(page.locator('#p-heat')).to_have_attribute('title', 'Форма звука; отмечен лучший момент')
        assert page.locator('#p-heat').evaluate("(canvas) => canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data.some(x => x > 0)")

        def wait_until(expression, timeout=8000):
            end = time.monotonic() + timeout / 1000
            while time.monotonic() < end:
                if page.evaluate(expression):
                    return
                page.wait_for_timeout(80)
            raise AssertionError((expression, page.evaluate(active), errors))

        def move_to_tail(seconds=3.5):
            wait_until("[...document.querySelectorAll('audio')].some(a => !a.paused && isFinite(a.duration) && a.currentTime > .1)")
            page.locator('#p-seek').evaluate("""(el, remaining) => {
              const a = [...document.querySelectorAll('audio')].find(a => !a.paused);
              el.value = Math.floor((a.duration - remaining) / a.duration * 1000);
              el.dispatchEvent(new Event('input'));
              el.dispatchEvent(new Event('change'));
            }""", seconds)

        active = """[...document.querySelectorAll('audio')].map(a=>({
          uri: a.getAttribute('src'), paused: a.paused, gain: a.volume, time: a.currentTime, duration: a.duration
        }))"""
        def wait_overlap():
            wait_until(f"({active}).every(a => a.uri && !a.paused && a.gain > .03 && a.gain < .98)", timeout=6000)

        expect(page.locator('#p-transition')).to_be_enabled()
        page.locator('#p-transition').select_option('smooth')
        expected = page.locator('#queue .track .title').first.inner_text().strip()
        move_to_tail()
        wait_overlap()
        before = page.evaluate(active)
        page.wait_for_timeout(320)
        after = page.evaluate(active)
        assert all(y['time'] > x['time'] + .15 for x, y in zip(before, after)), (before, after)
        assert all(0 < x['gain'] < 1 and not x['paused'] for x in after), after
        expect(page.locator('#p-title')).to_have_text(expected, timeout=6000)
        running = [a for a in page.evaluate(active) if not a['paused']]
        assert len(running) == 1 and running[0]['time'] > 1 and running[0]['gain'] == 1, running
        # сведение в конце трека засчитывается как «дослушал», пропуском оно не считается
        assert not any(e.get('type') == 'skip' for e in events), events
        assert any(e.get('type') == 'complete' for e in events), events
        assert queries, 'No mix API call'

        # A pause during the mix stops both; the selected track remains the same.
        move_to_tail()
        wait_overlap()
        page.locator('#p-toggle').click()
        wait_until(f"({active}).every(a => a.paused)")
        expect(page.locator('#p-title')).to_have_text(expected)
        assert any(a['uri'] and a['gain'] == 1 for a in page.evaluate(active))

        page.locator('#p-transition').select_option('cut')
        page.locator('#p-toggle').click()
        next_title = page.locator('#queue .track .title').first.inner_text().strip()
        expect(page.locator('#p-title')).to_have_text(next_title, timeout=6500)
        assert sum(not a['paused'] for a in page.evaluate(active)) == 1

        # Fourteen manual advances exhaust the first eight and require a refill.
        titles = {title2, expected, next_title}
        for _ in range(10):
            prior = page.locator('#p-title').inner_text()
            page.locator('#p-next').click()
            expect(page.locator('#p-title')).not_to_have_text(prior)
            title = page.locator('#p-title').inner_text()
            assert title and title not in titles, (title, titles)
            titles.add(title)
        assert len(queries) >= 2, queries

        if args.screenshot:
            page.screenshot(path=args.screenshot, full_page=False)
        assert not errors, errors
        print(f'PASS: login, two likes, real WAV waveform, two simultaneously advancing audio decks, transition + pause + fallback, {len(titles)} distinct tracks, {len(queries)} mix requests')
