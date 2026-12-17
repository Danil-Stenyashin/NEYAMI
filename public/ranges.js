// Single range requests from <audio>, including Safari's two-byte probes.
export async function partial(response, range) {
  if (!range) return response;
  const blob = await response.blob();
  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = m?.[1] ? Number(m[1]) : Math.max(0, blob.size - Number(m?.[2]));
  const end = m?.[2] && m[1] ? Math.min(blob.size - 1, Number(m[2])) : blob.size - 1;
  if (!m || !Number.isSafeInteger(start) || start > end) {
    return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + blob.size } });
  }
  return new Response(blob.slice(start, end + 1), { status: 206, headers: {
    'Content-Type': blob.type, 'Content-Length': String(end - start + 1),
    'Accept-Ranges': 'bytes', 'Content-Range': 'bytes ' + start + '-' + end + '/' + blob.size,
  } });
}
