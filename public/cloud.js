// Ссылки SoundCloud, которые NEYAMI умеет открыть: трек, плейлист, профиль или короткая ссылка из приложения.
const HOSTS = ['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com', 'on.soundcloud.com'];
const RESERVED = /^(you|discover|settings|search|upload|pages|stream|charts|feed|messages|notifications|people|tags|signin|logout)$/i;

export function scLink(input) {
  try {
    const u = new URL(String(input).trim().replace(/^(?!https?:\/\/)((?:www\.|m\.|on\.)?soundcloud\.com\/)/i, 'https://$1'));
    if (u.protocol !== 'https:' || !HOSTS.includes(u.hostname) || u.username || u.password) return null;
    const parts = u.pathname.split('/').filter(Boolean);
    if (!parts.length || parts.length > 3 || !parts.every((p) => /^[\w.-]{1,120}$/.test(p))) return null;
    if (u.hostname === 'on.soundcloud.com') return parts.length === 1 ? 'https://on.soundcloud.com/' + parts[0] : null;
    if (RESERVED.test(parts[0])) return null;
    const secret = u.searchParams.get('secret_token');
    return 'https://soundcloud.com/' + parts.join('/') + (secret && /^s-[\w-]+$/.test(secret) ? '?secret_token=' + secret : '');
  } catch { return null; }
}
