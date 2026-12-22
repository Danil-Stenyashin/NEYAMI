"""Run against a disposable loopback instance with a test library."""
import argparse
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright, expect

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--base', default='http://127.0.0.1:43109')
parser.add_argument('--chromium')
parser.add_argument('--screenshot')
args = parser.parse_args()
assert urlparse(args.base).hostname in {'localhost', '127.0.0.1'}
with sync_playwright() as pw:
    with pw.chromium.launch(executable_path=args.chromium) as browser:
        page = browser.new_page(viewport={'width': 1220, 'height': 780})
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(args.base + '/#/wave')
        expect(page.locator('#view h1')).to_be_visible()  # на своём компьютере вход без пароля
        page.evaluate('navigator.serviceWorker.ready.then(() => true)')
        if args.screenshot:
            page.screenshot(path=args.screenshot)
        page.set_viewport_size({'width': 375, 'height': 812})
        page.emulate_media(color_scheme='dark')
        for route in ['wave', 'sources', 'login', 'new']:
            page.goto(args.base + '/#/' + route)
            expect(page.locator('h1')).to_be_visible()
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), route
            if args.screenshot and route == 'wave':
                page.screenshot(path=args.screenshot + '.mobile.png')
        save = page.locator('[data-act=save]').first
        page.locator('[data-act=more]').first.click()  # на телефоне сохранение лежит в меню «…»
        page.get_by_role('menuitem', name='Сохранить на устройстве').click()
        expect(save).to_have_attribute('title', 'Убрать с устройства')
        page.goto(args.base + '/#/saved')
        expect(page.locator('.track')).to_have_count(1)
        page.context.set_offline(True)
        page.reload()
        expect(page.locator('.track')).to_have_count(1)
        page.locator('[data-act=play]').click()
        expect(page.locator('#p-toggle')).to_have_attribute('title', 'Пауза')
        page.evaluate("document.querySelector('audio').currentTime = 8")
        page.wait_for_timeout(800)
        assert page.evaluate("document.querySelector('audio').currentTime > 8.1")
        page.locator('[data-act=save]').click()
        expect(page.locator('.track')).to_have_count(0)
        assert not errors, errors
        print('PASS: responsive layout, offline reload, playback, seek and removal')
