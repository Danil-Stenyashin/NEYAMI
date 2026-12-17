// One public permalink at a time, in SoundCloud's own cross-origin player.
export function permalink(input) {
  try {
    const u = new URL(input);
    if (!['https://soundcloud.com', 'https://m.soundcloud.com', 'https://www.soundcloud.com'].includes(u.origin)
      || u.username || u.password || u.searchParams.has('secret_token')
      || !/^\/[\w-]+\/(?:sets\/)?[\w-]+\/?$/.test(u.pathname)
      || /^\/(search|discover|you|settings|upload|pages)\//i.test(u.pathname)) return null;
    return 'https://soundcloud.com' + u.pathname;
  } catch { return null; }
}

export const localSearch = ['localhost', '127.0.0.1', '[::1]'].includes(globalThis.location?.hostname);

export function mountCloud(root, { connected, search, beforeOpen, importTrack }) {
  root.innerHTML = `
    <form class="cloud-search row">
      <input type="text" name="term" placeholder="Трек, артист или ссылка SoundCloud" required maxlength="500" aria-label="Поиск или ссылка SoundCloud" autocomplete="off">
      <button class="primary">Открыть</button>
    </form>
    <p class="muted hint">${connected || localSearch ? 'Поиск по каталогу SoundCloud' : 'Вставьте публичную ссылку на трек или плейлист. Поиск по названию откроется на SoundCloud.'}</p>
    <div class="cloud-player"></div>
    <div id="sc-results"></div>`;
  const form = root.querySelector('form');
  const player = root.querySelector('.cloud-player');
  const hint = root.querySelector('.hint');
  const open = (input, title) => {
    const link = permalink(input);
    if (!link || !root.isConnected) return;
    beforeOpen();
    const frame = document.createElement('iframe');
    const params = new URLSearchParams({ url: link, color: '#c96442', auto_play: 'false', show_comments: 'false' });
    frame.src = 'https://w.soundcloud.com/player/?' + params;
    frame.allow = 'autoplay; encrypted-media';
    frame.title = 'SoundCloud';
    frame.height = link.includes('/sets/') ? '380' : '166';
    frame.referrerPolicy = 'no-referrer';
    const a = document.createElement('a');
    a.href = link;
    a.textContent = 'Открыть на SoundCloud ↗';
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    const close = document.createElement('button');
    close.className = 'ghost';
    close.textContent = 'Закрыть';
    close.onclick = () => player.replaceChildren();
    player.replaceChildren(frame, a, close);
    if (localSearch && !link.includes('/sets/')) {
      const save = document.createElement('button');
      save.textContent = 'Добавить в NEYAMI';
      save.onclick = () => importTrack(link, title || link.split('/').pop().replaceAll('-', ' '), save);
      player.append(save);
    }
    player.scrollIntoView({ block: 'nearest' });
  };
  form.onsubmit = e => {
    e.preventDefault();
    const q = form.elements.term.value.trim();
    if (permalink(q)) return open(q);
    if (/^(https?:|[\w.]*soundcloud\.com)/i.test(q)) {
      hint.textContent = 'Скопируйте полный публичный адрес из браузера, например https://soundcloud.com/artist/track';
    } else if (q && (connected || localSearch)) search(q);
    else if (q) window.open('https://soundcloud.com/search/sounds?q=' + encodeURIComponent(q), '_blank', 'noopener,noreferrer');
  };
  return open;
}
