import { toCanvas } from 'qrcode'
import {
  $,
  api,
  esc,
  L,
  format,
  icon,
  form,
  confirmAction,
  copyField,
  wireCopy,
  safe,
  icons,
  installHelp,
} from './core.js'

export const deviceFields = () => `
  <div class="network-heading"><strong>Tailscale</strong>
    <button type="button" id="detect">${icon('refresh-cw')}${L('Refresh', 'Actualizar')}</button></div>
  <details id="networkHelp">
    <summary>${L('Connect a browser, phone or tablet', 'Conectar un navegador, teléfono o tableta')}</summary>
    <ol>
      <li>${L('Sign in to the same Tailscale network on both devices. Keep the Mac awake.', 'Inicia sesión en la misma red de Tailscale en ambos dispositivos. Mantén el Mac activo.')}</li>
      <li>${L('Enable private web access on the Mac. Open the private URL in your browser or install the web app first.', 'Activa el acceso web privado en el Mac. Abre la URL privada en el navegador o instala primero la aplicación web.')}</li>
      <li>${L('Choose Pair device and scan the QR code or paste the link into the app within two minutes.', 'Elige Vincular dispositivo y escanea el QR o pega el enlace en la app antes de dos minutos.')}</li>
    </ol>
    <p>${L('A paired device can control every project and terminal, including SSH. Revoke access here if you lose the device.', 'Un dispositivo vinculado puede controlar todos los proyectos y terminales, incluidos los de SSH. Si lo pierdes, revoca el acceso aquí.')}</p>
  </details>
  <div id="network" aria-live="polite"></div>
  ${installHelp()}
  <div id="connections"></div>`

function invite(url) {
  confirmAction(
    L('Pair device', 'Vincular dispositivo'),
    L(
      'This grants access to all projects and terminals, including SSH. Only pair a device you trust.',
      'Concede acceso a todos los proyectos y terminales, incluidos los de SSH. Vincula solo un dispositivo de confianza.',
    ),
    async (_, el) => {
      const expires = Date.now() + 120000
      const link = url + '/#' + (await api('invite'))
      if (!el.isConnected) return
      const dialog = form(
        L('Scan to pair', 'Escanea para vincular'),
        `<p>${L('On a phone connected to this tailnet, scan the QR code or open the link once.', 'Con el teléfono conectado a esta red, escanea el QR o abre el enlace una sola vez.')}</p>
        <canvas aria-label="QR"></canvas>${copyField(L('Single-use link', 'Enlace de un solo uso'), link)}
        <small id="expires"></small>`,
        undefined,
        undefined,
        el.parentForm,
      )
      wireCopy(dialog)
      const canvas = $('canvas', dialog)
      const tick = () => {
        if (!dialog.isConnected || !dialog.closest('dialog[open]')) return
        const seconds = Math.ceil((expires - Date.now()) / 1000)
        if (seconds <= 0) {
          canvas.remove()
          $('label', dialog).remove()
          $('#expires', dialog).textContent = L(
            'Link expired. Create a new one.',
            'Enlace caducado. Crea uno nuevo.',
          )
          return
        }
        $('#expires', dialog).textContent =
          `${L('Expires in', 'Caduca en')} ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
        setTimeout(tick, 1000)
      }
      tick()
      await toCanvas(canvas, link, { width: 248, margin: 4 })
    },
    L('Create link', 'Crear enlace'),
  )
}

export function updateDevices(el, state, refresh) {
  const list = $('#connections', el)
  const devices = state.devices
  list.innerHTML =
    `<h3>${L('Paired devices', 'Dispositivos vinculados')} (${devices.length})</h3>` +
    (devices
      .map(
        (d) => `<div class="device-row">${icon('monitor-smartphone')}<span>${esc(d.name)}
    <small>${L('Paired', 'Vinculado')}: ${format(d.created)}</small></span>
    <button type="button" class="removed">${L('Revoke', 'Revocar')}</button></div>`,
      )
      .join('') || `<p>${L('No devices paired yet.', 'Todavía no hay dispositivos vinculados.')}</p>`)
  list.querySelectorAll('button').forEach((b, i) => {
    const device = devices[i]
    b.onclick = () =>
      confirmAction(
        L('Revoke access?', '¿Revocar acceso?'),
        device.name,
        async () => {
          await api('revoke', { id: device.id })
          await refresh()
        },
        L('Revoke', 'Revocar'),
      )
  })
  icons()
}

export function setupDevices(el, getState, refresh) {
  const detect = $('#detect', el)
  const panel = $('#network', el)
  const change = (url, setupPort) =>
    confirmAction(
      url
        ? L('Enable private web access?', '¿Activar el acceso web privado?')
        : L('Disable web access?', '¿Desactivar el acceso web?'),
      url
        ? `${url} · ${setupPort ? L(`Configure Tailscale Serve on port ${setupPort}. `, `Se configurará Tailscale Serve en el puerto ${setupPort}. `) : ''}${L('Paired devices on your tailnet can control all projects and terminals, including SSH.', 'Los dispositivos vinculados de tu red Tailscale podrán controlar todos los proyectos y terminales, incluidos los de SSH.')}`
        : L(
            'This revokes all devices and invitations. Tailscale Serve stays configured.',
            'Se revocarán todos los dispositivos y enlaces. Se mantendrá la configuración de Tailscale Serve.',
          ),
      async () => {
        await api('mobileAccess', { url, confirmed: true, setupServe: !!setupPort })
        await refresh()
        await load()
      },
      url ? L('Enable', 'Activar') : L('Disable', 'Desactivar'),
    )
  async function load() {
    detect.disabled = true
    panel.textContent = L('Checking this Mac…', 'Comprobando este Mac…')
    try {
      const { mobile, webApp } = getState()
      const info = await api(!webApp && window.adeVersion ? 'webStatus' : 'tailnet')
      const url = mobile || info.url
      const connected = info.state === 'Running'
      const ready = connected && info.serve === 'ready' && info.url === url
      const setupPort = connected && info.serve === 'off' && (new URL(info.url).port || '443')
      const active = mobile && ready && webApp
      const connection = connected
        ? L('Connected', 'Conectado')
        : info.state === 'missing'
          ? L('CLI not found', 'CLI no encontrada')
          : info.state === 'unknown'
            ? L('Unavailable', 'No disponible')
            : L('Disconnected', 'Desconectado')
      const serve = {
        ready: L('Private HTTPS', 'HTTPS privado'),
        off: L('Not configured', 'Sin configurar'),
        public: L('Public Funnel detected', 'Funnel público detectado'),
        other: L('Different route', 'Otra ruta'),
        unknown: L('Unverified', 'Sin verificar'),
      }[info.serve]
      const rows = [
        [L('Connection', 'Conexión'), connection, connected],
        ['Tailnet', info.network],
        [L('This Mac', 'Este Mac'), info.machine],
        ['IP', info.ips?.join(' · ')],
        ['Tailscale Serve', serve, ready],
      ]
      let hint = ''
      if (info.serve === 'public')
        hint = L(
          'Disable Funnel before pairing. This address is public.',
          'Desactiva Funnel antes de vincular. La dirección es pública.',
        )
      else if (!webApp)
        hint = L(
          'A previous service is running. Finish your sessions before choosing Service → Restart Background Service to enable the web app.',
          'Sigue activo el servicio anterior. Termina tus sesiones antes de elegir Servicio → Reiniciar servicio en segundo plano para usar la app web.',
        )
      else if (!connected)
        hint = L(
          'Open Tailscale on this Mac, sign in and refresh.',
          'Abre Tailscale en este Mac, inicia sesión y actualiza.',
        )
      else if (mobile && info.url !== mobile)
        hint = L(
          'The configured address differs from this Mac’s DNS name.',
          'La dirección configurada no coincide con el DNS de este Mac.',
        )
      else if (info.serve === 'off')
        hint = L(
          'Enable access to configure private HTTPS with Tailscale Serve. MagicDNS and HTTPS must be enabled on your tailnet.',
          'Al activar el acceso se configurará HTTPS privado con Tailscale Serve. Tu red debe tener MagicDNS y HTTPS habilitados.',
        )
      else if (!ready)
        hint = L(
          'Check Serve. Use a dedicated HTTPS address pointing to the local service.',
          'Revisa Serve. Usa una dirección HTTPS exclusiva para el servicio local.',
        )
      panel.innerHTML = `${url ? copyField(active ? L('Private web URL', 'URL web privada') : L('Web URL · inactive', 'URL web · inactiva'), url) : ''}
        <div class="access"><strong>${L('Web access', 'Acceso web')} · ${active ? L('On', 'Activo') : mobile ? L('Unavailable', 'No disponible') : L('Off', 'Desactivado')}</strong>
        ${info.managed ? '<small>ADE_TAILNET_URL</small>' : `<button type="button" id="access" ${!mobile && (!webApp || (!ready && !setupPort)) ? 'disabled' : ''}>${mobile ? L('Disable', 'Desactivar') : L('Enable', 'Activar')}</button>`}
        <button type="button" id="pairDevice" class="primary" ${active ? '' : 'disabled'}>${icon('monitor-smartphone')}${L('Pair device', 'Vincular dispositivo')}</button></div>
        ${hint ? `<p>${hint}</p>` : ''}
        <dl>${rows.map(([label, value, ok]) => `<div><dt>${label}</dt><dd class="${ok ? 'added' : ''}">${esc(value || '—')}</dd></div>`).join('')}</dl>
        ${webApp && setupPort ? copyField(L('Manual setup in Terminal', 'Configuración manual en Terminal'), `${info.cli} serve --bg --https=${setupPort} ${info.origin}`) : ''}`
      if (!info.managed)
        $('#access', el).onclick = () => change(mobile ? null : info.url, !mobile && setupPort)
      $('#pairDevice', el).onclick = () => invite(mobile)
      wireCopy(panel)
      icons()
    } catch (e) {
      panel.textContent = e.message
    } finally {
      detect.disabled = false
    }
  }
  detect.onclick = safe(load)
  updateDevices(el, getState(), refresh)
  return load
}
