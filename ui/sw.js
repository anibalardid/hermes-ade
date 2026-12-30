// Only handle the launch document. Never cache workspace data, invitations or API responses.
self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.mode !== 'navigate' || request.method !== 'GET' || request.url !== self.location.origin + '/')
    return
  event.respondWith(
    fetch(request).catch(() => {
      const es = self.navigator.language.startsWith('es')
      return new Response(
        `<!doctype html><html lang="${es ? 'es' : 'en'}"><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1"><title>Hermes ADE</title>
        <style>body{background:#141517;color:#e9e8e5;font:16px/1.5 system-ui;margin:15vh auto;padding:24px;max-width:28rem}a{color:#ffbd66}</style>
        <h1>Hermes ADE</h1><p>${es ? 'Sin conexión. Comprueba que el Mac esté activo y que Tailscale esté conectado.' : 'Offline. Check that your Mac is awake and Tailscale is connected.'}</p>
        <a href="/">${es ? 'Reintentar' : 'Retry'}</a></html>`,
        { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
      )
    }),
  )
})
