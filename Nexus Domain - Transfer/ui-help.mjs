// The Help page views: the connection card, the host-only connection logs and
// the host-only list of half-sent files. Shared page state and helpers arrive
// through one object so this module stays a plain page-view file.

export function createHelp({ $, S, el, api, fmtClock, whenText, dialog, toast }) {
  function renderHelp() {
    $('help-live').textContent = S.liveText || 'Connecting to live updates...'
    $('help-address').textContent = S.server.address || 'not detected'
    $('help-code').textContent = S.code || '----'
    const versionLine = $('help-version')
    if (versionLine) {
      const running = S.server.version || ''
      const installed = S.server.installedVersion || ''
      const waiting = installed && running && installed !== running
      versionLine.textContent = waiting
        ? `This page is running version ${running}. Newer program files (${installed}) are waiting on the main computer - restart its black window to load them.`
        : running ? `Program version ${running}.` : ''
    }
    const qrWrap = $('help-qr-wrap')
    const qrImg = $('help-qr')
    const qrTarget = S.server.address ? `${S.server.address}${S.code ? `?code=${encodeURIComponent(S.code)}` : ''}` : ''
    if (qrWrap && qrImg) {
      if (qrTarget) { qrImg.src = `/api/qr?text=${encodeURIComponent(qrTarget)}`; qrWrap.classList.remove('hidden') }
      else qrWrap.classList.add('hidden')
    }
    const nameAddress = S.server.nameAddress || ''
    $('help-name-wrap').classList.toggle('hidden', !nameAddress)
    if (nameAddress) $('help-name').textContent = nameAddress
    const others = (S.server.addresses || []).slice(1)
    const alt = $('help-alt')
    alt.classList.toggle('hidden', others.length === 0)
    if (!others.length) { alt.textContent = ''; return }
    const list = others.length === 1 ? others[0] : `${others.slice(0, -1).join(', ')} or ${others[others.length - 1]}`
    alt.textContent = `This computer also answers on ${list}. One machine can carry several numbers, so if a computer refuses the first address, type ${others.length === 1 ? 'this one' : 'one of these'} instead.`
  }

  async function loadHostLogs() {
    if (S.hostLogsBusy) return
    S.hostLogsBusy = true
    const button = $('host-log-refresh')
    if (button) button.disabled = true
    $('host-log-note').textContent = 'Reading the log...'
    try {
      S.hostLogs = await api(`/api/host/logs?view=${encodeURIComponent($('host-log-view').value)}`)
      renderHostLogs()
    } catch (error) {
      S.hostLogs = null
      $('host-log-note').textContent = error.message || 'Could not read the log'
      $('host-log-table').innerHTML = ''
      $('host-peers').innerHTML = ''
    }
    if (button) button.disabled = false
    S.hostLogsBusy = false
  }

  function logDetail(entry) {
    if (entry.event === 'request') return `${entry.method} ${entry.route}`
    if (entry.event === 'response') return `${entry.method} ${entry.route} · ${entry.status} · ${entry.ms} ms`
    if (entry.event === 'request-aborted') return `${entry.method} ${entry.route} · stopped early${entry.status ? ` · ${entry.status}` : ''}`
    if (entry.event === 'tcp-open') return 'connection arrived'
    if (entry.event === 'tcp-close') return `connection closed · ${entry.ms} ms${entry.hadError ? ' · with error' : ''}`
    if (entry.error) return `${entry.error}${entry.hint ? ` · ${entry.hint}` : ''}`
    if (entry.event === 'server-start' || entry.event === 'server-stop') return `port ${entry.port}`
    return ''
  }

  function renderHostLogs() {
    const data = S.hostLogs
    if (!data) return
    const peers = $('host-peers')
    peers.innerHTML = ''
    if (!data.peers.length) {
      peers.append(el('p', { class: 'muted', text: 'No other computer appears in the log yet. Only this computer has reached the app.' }))
    } else {
      for (const peer of data.peers.slice(0, 12)) {
        peers.append(el('div', { class: 'peer-row' }, [
          el('span', { class: 'peer-ip', text: peer.ip }),
          el('span', { text: `${peer.requests} request${peer.requests === 1 ? '' : 's'} · ${peer.problems} problem${peer.problems === 1 ? '' : 's'} · last ${fmtClock(peer.last)}` }),
        ]))
      }
      if (data.peers.length > 12) peers.append(el('p', { class: 'small', text: `${data.peers.length - 12} more addresses in the log` }))
    }
    $('host-log-note').textContent = `${data.total} entries in the files · ${data.matching} match · showing the newest ${data.entries.length}. Times are this computer's clock.`
    const table = $('host-log-table')
    table.innerHTML = ''
    table.append(el('thead', {}, [el('tr', {}, ['When', 'From', 'Event', 'Detail'].map((text) => el('th', { text })))]))
    const body = el('tbody')
    for (const entry of data.entries) {
      const ip = String(entry.ip || '').replace(/^::ffff:/, '')
      const self = (data.self || []).includes(ip) || ip.startsWith('127.')
      body.append(el('tr', { class: isLogProblem(entry) ? 'bad' : '', title: entry.at }, [
        el('td', { text: fmtClock(entry.at) }),
        el('td', { text: ip ? `${ip}${self ? ' (this computer)' : ''}` : '-' }),
        el('td', { text: entry.event }),
        el('td', { text: logDetail(entry) }),
      ]))
    }
    table.append(body)
  }

  function isLogProblem(entry) {
    return ['tcp-error', 'client-error', 'request-aborted', 'server-error'].includes(entry.event)
      || (entry.event === 'tcp-close' && entry.hadError)
      || (entry.event === 'response' && entry.status >= 400)
  }

  async function clearHostLogs() {
    const answer = await dialog({
      title: 'Clear connection logs?',
      message: 'This removes both log files on this computer and starts a new one with the next event. Your files and sharing are not touched.',
      buttons: [{ label: 'Clear logs', primary: true, value: 'yes' }, { label: 'Cancel', value: '' }],
    })
    if (!answer) return
    try {
      await api('/api/host/logs/clear', { method: 'POST', body: {} })
      toast('Connection logs cleared')
      S.hostLogs = null
      await loadHostLogs()
    } catch (error) {
      toast(error.message || 'The logs could not be cleared')
    }
  }

  function renderHostUploads() {
    const box = $('host-uploads-list')
    if (!box) return
    box.replaceChildren()
    const rows = (S.hostUploads && S.hostUploads.rows) || []
    if (!rows.length) {
      box.append(el('p', { class: 'muted small', text: 'No half-sent files are waiting on this computer.' }))
      return
    }
    for (const row of rows) {
      const line = el('div', { class: 'listrow small' })
      line.append(el('span', { text: row.key.split('/').pop() || row.key }))
      line.append(el('span', { class: 'muted', text: `${row.label} / ${row.room} - ${row.received} of ${row.size} bytes - started ${whenText(row.startedAt)}` }))
      line.append(el('button', {
        class: 'danger tiny',
        text: 'Cancel',
        onclick: async () => {
          try {
            await api('/api/host/uploads/cancel', { method: 'POST', body: { id: row.id } })
            toast('Half-sent file removed')
            await loadHostUploads()
          } catch (error) {
            toast(error.message || 'That half-sent file could not be removed')
          }
        },
      }))
      box.append(line)
    }
  }

  async function loadHostUploads() {
    const box = $('host-uploads-list')
    if (!box) return
    try {
      S.hostUploads = await api('/api/host/uploads')
      renderHostUploads()
    } catch (error) {
      S.hostUploads = null
      box.replaceChildren(el('p', { class: 'muted small', text: error.message || 'The half-sent list could not be read.' }))
    }
  }

  const refreshButton = $('host-log-refresh')
  if (refreshButton) refreshButton.addEventListener('click', loadHostLogs)
  const viewSelect = $('host-log-view')
  if (viewSelect) viewSelect.addEventListener('change', loadHostLogs)
  const clearButton = $('host-log-clear')
  if (clearButton) clearButton.addEventListener('click', clearHostLogs)
  const uploadsButton = $('host-uploads-refresh')
  if (uploadsButton) uploadsButton.addEventListener('click', loadHostUploads)

  return { renderHelp, loadHostLogs, renderHostLogs, clearHostLogs, loadHostUploads, renderHostUploads }
}
