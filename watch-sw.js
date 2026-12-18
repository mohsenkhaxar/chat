// Lets the viewer's <video> read a file that only the phone can download: answers
// its range requests with pieces that the page fetches over WebRTC.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('message', e => e.waitUntil(self.clients.claim())); // after a forced reload

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || !url.pathname.includes('/phone-file/')) return;
  e.respondWith((async () => {
    const page = await self.clients.get(e.clientId) ?? (await self.clients.matchAll())[0];
    if (!page) return new Response(null, { status: 503 });
    const [, start, end] = /bytes=(\d+)-(\d*)/.exec(e.request.headers.get('range') ?? 'bytes=0-');
    const { port1, port2 } = new MessageChannel();
    const reply = new Promise(done => { port1.onmessage = m => done(m.data); });
    page.postMessage({ file: url.pathname, start: +start }, [port2]);
    const { data, total, type, error } = await reply;
    if (error) return new Response(error, { status: 502 });
    const bytes = end ? data.slice(0, +end - +start + 1) : data;
    return new Response(bytes, {
      status: 206, // a shorter range than asked for: the browser asks again
      headers: {
        'Content-Type': type,
        'Content-Length': bytes.byteLength,
        'Content-Range': `bytes ${start}-${+start + bytes.byteLength - 1}/${total}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      },
    });
  })());
});
