import { el, colorFor, initialsFor, fmtBytes, fmtWhen, fmtClock, extOf, categoryOf, short } from './ui-utils.mjs'
import { createHelp } from './ui-help.mjs'

const LS = { user: 'nd_user', pc: 'nd_pc', code: 'nd_code', room: 'nd_room', seen: 'nd_seen', notify: 'nd_notify', domain: 'nd_domain', dmSeen: 'nd_dm_seen', welcomeSeen: 'nd_welcome_seen' }
const CATS = ['All', 'Documents', 'Spreadsheets', 'Presentations', 'Notes', 'Other']

// Which program a file normally opens in. Used for the "Open in ..." button and
// for telling people what to press; the browser cannot start the program itself.
const EDITOR_FOR = {
  doc: 'Word', docx: 'Word', odt: 'Writer', rtf: 'Word', pages: 'Pages', wpd: 'WordPerfect',
  xls: 'Excel', xlsx: 'Excel', ods: 'Calc', csv: 'Excel', tsv: 'Excel', numbers: 'Numbers',
  ppt: 'PowerPoint', pptx: 'PowerPoint', odp: 'Impress', key: 'Keynote',
  pdf: 'your PDF reader',
  png: 'the photo viewer', jpg: 'the photo viewer', jpeg: 'the photo viewer',
  gif: 'the photo viewer', webp: 'the photo viewer',
}

const savedRoom = localStorage.getItem(LS.room)
const S = {
  // '' means no room is open on this computer - the room picker shows instead.
  slug: savedRoom === null ? 'Shared' : savedRoom,
  files: [], activity: [], editing: [], rooms: [], users: [], computers: [], messages: [],
  server: {}, code: '', who: { name: localStorage.getItem(LS.user) || '', pc: localStorage.getItem(LS.pc) || '' },
  filter: 'All', query: '', stream: null, note: null, saveTimer: 0, lastPing: 0, remoteBar: null,
  view: 'files', unread: 0, missed: 0, missedId: 0, msgMode: 'chat', alerts: [], audio: null,
  domain: null, threads: [], dmWith: '', dmMessages: [], dmUnread: 0,
  attention: 0, updates: null, streamEpoch: 0, reconnectTimer: 0, presenceRequest: null,
  presenceTimer: 0, refreshTimer: 0, hostLogs: null, hostLogsBusy: false,
  linkState: 'off', syncPulse: 0, prevRoom: null, prevRevs: null, flashKeys: new Set(), flashTimer: 0,
}

const $ = (id) => document.getElementById(id)

function avatar(name) {
  const known = S.users.find((user) => user.name === name)
  return el('span', { class: 'av', text: known ? known.initials : initialsFor(name), style: `background:${known?.color || colorFor(name)}` })
}

async function api(route, { method = 'GET', body } = {}, retried = false) {
  const payload = body === undefined ? undefined : { room: S.slug, ...body }
  const joiner = route.includes('?') ? '&' : '?'
  let res
  try {
    // Identity travels in the session cookie this browser got at join time;
    // the server reads only that, never a name this page claims in a header.
    res = await fetch(`${route}${joiner}room=${encodeURIComponent(S.slug)}`, {
      method,
      headers: {
        'x-nexus-code': localStorage.getItem(LS.code) || '',
        ...(payload ? { 'Content-Type': 'application/json' } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
      credentials: 'same-origin',
      signal: AbortSignal.timeout(15000),
    })
  } catch (error) {
    // A stalled host must surface as a message, not an endless spinner.
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new Error('The host did not answer in time. Check that its black window is open and this computer is on the same Wi-Fi, then try again.')
    }
    throw new Error('Could not reach the host. Check that its black window is open and this computer is on the same Wi-Fi.')
  }
  if (res.status === 401) {
    // Recovery first: an expired session is re-joined silently with the name
    // and code this browser already holds, and the call tried once more.
    if (!retried && localStorage.getItem(LS.user) && localStorage.getItem(LS.code)) {
      await announcePresence()
      return api(route, { method, body }, true)
    }
    localStorage.removeItem(LS.user)
    localStorage.removeItem(LS.code)
    showGate('The domain needs the code again.')
    throw new Error('Code needed')
  }
  if (res.status === 403) {
    const info = await res.json().catch(() => ({}))
    throw new Error(info.error || `Problem (${res.status})`)
  }
  if (!res.ok) {
    const info = await res.json().catch(() => ({}))
    if (res.status === 409) return { conflictResponse: true, ...info }
    throw new Error(info.error || `Problem (${res.status})`)
  }
  return res.json()
}

function toast(message) {
  const box = $('toast')
  box.textContent = message
  box.classList.remove('hidden')
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => box.classList.add('hidden'), 3800)
}

/* ---------------- in-page dialog ---------------- */

const cancel = { label: 'Cancel', value: null, class: 'ghost' }

function dialog({ title, message = '', steps = [], input = null, buttons = [] }) {
  return new Promise((resolve) => {
    const box = $('modal')
    const field = $('modal-input')
    const restore = document.activeElement
    $('modal-title').textContent = title
    $('modal-message').textContent = message
    const list = $('modal-steps')
    list.innerHTML = ''
    list.classList.toggle('hidden', steps.length === 0)
    for (const step of steps) list.append(el('li', { text: step }))
    field.classList.toggle('hidden', !input)
    field.value = input ? String(input.value ?? '') : ''
    field.placeholder = input?.placeholder || ''
    field.setAttribute('aria-label', input?.placeholder || title)

    const actions = $('modal-actions')
    actions.innerHTML = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      document.removeEventListener('keydown', onKey, true)
      box.classList.add('hidden')
      // Focus goes back where it came from, so the keyboard user is not dumped
      // at the top of the page after answering.
      if (restore && restore.isConnected && restore !== document.body) restore.focus()
      resolve(value)
    }
    // Escape cancels from anywhere in the dialog, not only from inside the
    // optional text field - the field's own handler takes over when it has focus.
    const onKey = (event) => {
      if (event.key !== 'Escape' || box.classList.contains('hidden')) return
      if (event.target === field) return
      event.preventDefault()
      finish(null)
    }
    document.addEventListener('keydown', onKey, true)
    let firstPrimary = null
    for (const button of buttons) {
      const node = el('button', {
        class: button.class || (button.primary ? 'primary' : 'ghost'),
        text: button.label,
        onclick: () => finish(button.value === undefined ? (input ? field.value : true) : button.value),
      })
      if (button.primary && !firstPrimary) firstPrimary = node
      actions.append(node)
    }
    field.onkeydown = (event) => {
      if (event.key === 'Enter' && firstPrimary) {
        event.preventDefault()
        firstPrimary.click()
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        finish(null)
      }
    }
    box.onclick = (event) => { if (event.target === box) finish(null) }
    box.classList.remove('hidden')
    if (input) field.focus()
    else (firstPrimary || actions.querySelector('button'))?.focus()
  })
}

window.addEventListener('error', (event) => toast(`Something went wrong: ${event.message || 'unknown'}`))

/* ---------------- welcome / join ---------------- */

function defaultPcName() {
  let pc = localStorage.getItem(LS.pc)
  if (!pc) {
    const seq = Number(localStorage.getItem('nd_pcSeq') || 0) + 1
    localStorage.setItem('nd_pcSeq', String(seq))
    pc = `Computer ${seq}`
    localStorage.setItem(LS.pc, pc)
  }
  S.who.pc = pc
  return pc
}

function showGate(hint) {
  defaultPcName()
  $('gate').classList.remove('hidden')
  $('app').classList.add('hidden')
  setNavDrawer(false)
  stopStream()
  clearInterval(S.presenceTimer)
  clearInterval(S.refreshTimer)
  setDot('off', 'access code needed')
  $('gate-name').value = localStorage.getItem(LS.user) || ''
  $('gate-code').value = localStorage.getItem(LS.code) || ''
  $('gate-pc').value = S.who.pc
  // The first visit opens with the two-ways-to-use-it welcome; after that the
  // gate goes straight to the form, with the name and code already filled in.
  const firstTime = !localStorage.getItem(LS.welcomeSeen)
  $('welcome').classList.toggle('hidden', !firstTime)
  $('gate-form').classList.toggle('hidden', firstTime)
  if (hint) $('gate-error').textContent = hint
}

$('welcome-go').addEventListener('click', () => {
  localStorage.setItem(LS.welcomeSeen, '1')
  $('welcome').classList.add('hidden')
  $('gate-form').classList.remove('hidden')
  $('gate-name').focus()
})

/* ---------------- sidebar drawer on small screens ---------------- */

function setNavDrawer(open) {
  $('app').classList.toggle('nav-open', open)
  $('btn-menu').setAttribute('aria-expanded', String(open))
  $('nav-backdrop').classList.toggle('hidden', !open)
}

$('btn-menu').addEventListener('click', () => {
  setNavDrawer(!$('app').classList.contains('nav-open'))
})
$('nav-backdrop').addEventListener('click', () => setNavDrawer(false))
// Tapping anything inside the drawer both acts on it and closes it - on a
// phone the sidebar covers the page, so leaving it open would hide the result.
$('side').addEventListener('click', (event) => {
  if ($('app').classList.contains('nav-open') && event.target.closest('button, a, li')) setNavDrawer(false)
})

// One Escape order, innermost open layer first: dialog, conflict choice, note
// editor, file drawer, then the phone sidebar. Layers that own their own
// Escape handling mark the event, so this never runs for them twice.
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.defaultPrevented) return
  if (!$('modal').classList.contains('hidden')) return
  if (!$('conflict').classList.contains('hidden')) {
    $('conflict-cancel').click()
    return
  }
  if (!$('editor').classList.contains('hidden')) {
    closeNote()
    return
  }
  if (!$('drawer').classList.contains('hidden')) {
    $('drawer-close').click()
    return
  }
  if ($('app').classList.contains('nav-open')) {
    setNavDrawer(false)
    $('btn-menu').focus()
  }
})

$('gate-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  const name = $('gate-name').value.trim()
  const code = $('gate-code').value.trim()
  const pc = $('gate-pc').value.trim() || S.who.pc
  if (!name) {
    $('gate-error').textContent = 'Please give your name - everyone sees it on files you change.'
    return
  }
  const res = await fetch('/api/join', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, name, pc, remember: true }),
    credentials: 'same-origin',
    signal: AbortSignal.timeout(8000),
  }).catch(() => null)
  if (!res || !res.ok) {
    const info = await res?.json().catch(() => ({}))
    $('gate-error').textContent = info?.error || 'Could not reach the main computer'
    return
  }
  localStorage.setItem(LS.user, name)
  localStorage.setItem(LS.code, code)
  localStorage.setItem(LS.pc, pc)
  S.who = { name, pc }
  $('gate-error').textContent = ''
  $('gate').classList.add('hidden')
  await start()
})

function setDot(cls, text) {
  S.linkState = cls
  S.liveText = text
  $('status').textContent = ''
  $('status').append(el('i', { class: `dot ${cls}` }), el('em', { text }))
  $('help-live').textContent = text
}

// The OneDrive-like confidence cue. When a change from another computer lands,
// the badge briefly reads "Updating..." and then settles back to "Up to date".
// It never claims to be updating while the line is down or still reconnecting.
function pulseUpdating() {
  if (S.linkState !== 'on') return
  setDot('on', 'Updating...')
  $('status').querySelector('.dot')?.classList.add('spin')
  clearTimeout(S.syncPulse)
  S.syncPulse = setTimeout(() => { if (S.linkState === 'on') setDot('on', 'Up to date') }, 1800)
}

// A line from somebody else while this tab is in another view or another
// window: the title counts it, and a short tone says so if the sound is on.
function buzz() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext
    if (!Ctx) return
    if (!buzz.ctx) buzz.ctx = new Ctx()
    const ctx = buzz.ctx
    if (ctx.state === 'suspended') ctx.resume()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.value = 880
    gain.gain.setValueAtTime(0.0001, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + 0.01)
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.18)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.2)
  } catch {}
}

function syncTitle() {
  const base = 'Nexus Domain - shared files over your own network'
  document.title = S.attention ? `(${S.attention}) ${base}` : base
}

function nudgeAttention() {
  if (!document.hidden && S.view === 'messages') return
  S.attention = (S.attention || 0) + 1
  syncTitle()
  if (beepMode() === 'all') buzz()
}

function clearAttention() {
  if (!S.attention) return
  S.attention = 0
  syncTitle()
}

function whenText(iso) {
  const d = new Date(iso)
  if (isNaN(d)) return 'never'
  const now = new Date()
  const days = Math.floor((now - d) / 86400000)
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  if (days <= 0) return `today at ${time}`
  if (days === 1) return `yesterday at ${time}`
  return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })} at ${time}`
}

function renderBackupNote() {
  const note = $('backup-note')
  if (!note) return
  const last = S.server && S.server.lastBackup
  note.textContent = last
    ? `Last backup: ${whenText(last)}. Press the button to make a fresh one.`
    : 'Last backup: never. Press the button to make one - your browser saves it as a zip.'
}

/* ---------------- rendering ---------------- */

// The code this computer typed decides which domain it lands in, and a room
// called "Shared" in one domain is not the same room as "Shared" in another. So
// when the domain behind this page changes, the open room is dropped rather
// than carried across. On a computer's first visit the room simply stays.
function noteDomain(data) {
  S.domain = data.domain || null
  S.threads = data.dms || []
  const name = S.domain?.name || ''
  const known = localStorage.getItem(LS.domain)
  const changed = known !== null && known !== name
  localStorage.setItem(LS.domain, name)
  if (changed) {
    S.slug = ''
    S.dmWith = ''
    S.dmMessages = []
    localStorage.setItem(LS.room, '')
  }
  return changed
}

// Notice files another computer changed since this page last looked, so the card
// can pulse and the badge can say "Updating...". The first load and a switch into
// a different room are not "changes" - otherwise opening a room flashes every card.
function markRemoteChanges(room) {
  const incoming = room.files || []
  const changed = new Set()
  if (S.prevRoom === room.slug && S.prevRevs) {
    for (const file of incoming) {
      if (S.prevRevs[file.key] !== file.rev && file.updatedBy !== S.who.name) changed.add(file.key)
    }
  }
  S.prevRoom = room.slug
  S.prevRevs = Object.fromEntries(incoming.map((file) => [file.key, file.rev]))
  if (!changed.size) return
  for (const key of changed) S.flashKeys.add(key)
  pulseUpdating()
  clearTimeout(S.flashTimer)
  S.flashTimer = setTimeout(() => {
    S.flashKeys.clear()
    for (const node of document.querySelectorAll('#files .file.flash')) node.classList.remove('flash')
    for (const tag of document.querySelectorAll('#files .tag.just')) tag.remove()
  }, 2600)
}

function syncSearchVisibility() {
  const isHost = Boolean(S.server?.isHost)
  const bar = document.querySelector('.search-bar')
  if (bar) bar.classList.toggle('hidden', !isHost)
  const box = document.getElementById('search-results')
  if (box && !isHost) { box.innerHTML = ''; box.classList.add('hidden') }
}

async function refresh() {
  if (!S.slug) return refreshClosed()
  const data = await api('/api/state')
  if (noteDomain(data)) return refreshClosed()
  markRemoteChanges(data.room)
  S.rooms = data.rooms
  S.users = data.users
  S.computers = data.computers
  S.code = data.code
  S.server = data.server
  syncSearchVisibility()
  S.slug = data.room.slug
  S.files = data.room.files
  S.activity = data.room.activity
  S.editing = data.room.editing
  const prevCount = (S.messages || []).length
  S.messages = data.room.messages || []
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted' && S.messages.length > prevCount) {
    const last = S.messages[S.messages.length - 1]
    const text = last ? (last.text || (last.file ? `Sent a file: ${last.file.name}` : '')) : ''
    try { new Notification('Nexus Domain', { body: text || 'New message', tag: 'nexus-message' }) } catch {}
  }
  localStorage.setItem(LS.room, S.slug)

  $('app').classList.remove('hidden')
  $('app').classList.remove('closed')
  $('who-name').textContent = `${S.who.name} · ${S.who.pc}`
  renderDomainBar()
  renderRoomHead()
  renderRooms()
  syncUnread()
  renderNav()
  renderFiles()
  renderPeople()
  renderComputers()
  renderActivity()
  renderMessages()
  renderHelp()
}

// The room picker: this computer has every room closed.
async function refreshClosed() {
  const data = await api('/api/rooms')
  noteDomain(data)
  S.rooms = data.rooms
  S.users = data.users
  S.computers = data.computers
  S.code = data.code
  S.server = data.server
  syncSearchVisibility()
  S.files = []
  S.activity = []
  S.editing = []
  S.messages = []
  S.prevRoom = null
  S.prevRevs = null
  S.flashKeys.clear()
  S.unread = 0
  S.missed = 0
  localStorage.setItem(LS.room, '')

  $('app').classList.remove('hidden')
  $('app').classList.add('closed')
  $('who-name').textContent = `${S.who.name} · ${S.who.pc}`
  renderDomainBar()
  renderRoomHead()
  renderRooms()
  renderPeople()
  renderComputers()
  renderActivity()
  renderPicks()
  showView('rooms')
}

async function joinRoom(slug) {
  if (!slug || slug === S.slug) return
  if (!(await closeNote())) return
  S.slug = slug
  S.filter = 'All'
  S.query = ''
  S.msgMode = 'chat'
  S.missed = 0
  localStorage.setItem(LS.room, slug)
  showView('files')
  await refresh()
}

async function closeRoom() {
  const room = currentRoom()
  const answer = await dialog({
    title: `Close "${room.name}" on this computer?`,
    message: 'The room shuts on your screen and you can open another one. Nothing happens to the files, the history, or anyone else who has it open - and it is still in the Rooms list, ready to reopen.',
    buttons: [{ label: 'Close it', primary: true, value: 'close' }, { label: 'Retire it instead', class: 'ghost', value: 'retire' }, cancel],
  })
  if (answer === 'retire') return retireRoom()
  if (answer !== 'close') return
  if (!(await closeNote())) return
  S.slug = ''
  S.filter = 'All'
  S.query = ''
  await refreshClosed()
  toast('Room closed here - pick another from the list')
}

function currentRoom() {
  return S.rooms.find((room) => room.slug === S.slug) || { name: S.slug, permanent: true, files: 0, bytes: 0 }
}

function renderRoomHead() {
  if (!S.slug) {
    $('room-title').textContent = 'Rooms'
    const kind = $('room-kind')
    kind.textContent = 'nothing open on this computer'
    kind.className = 'tag'
    return
  }
  const room = currentRoom()
  $('room-title').textContent = room.name
  const kind = $('room-kind')
  kind.textContent = room.permanent ? 'permanent project room' : 'clears when the app closes'
  kind.className = `tag ${room.permanent ? 'perm' : 'temp'}`
}

// The domain you are standing in, and how to reach or make another one.
function renderDomainBar() {
  if (!S.domain) return
  $('domain-name').textContent = S.domain.name
  const runner = $('domain-runner')
  if (!S.domain.runner) {
    runner.textContent = 'nobody runs it'
    runner.className = 'tag temp'
  } else if (S.domain.runner === S.who.name) {
    runner.textContent = 'you run it'
    runner.className = 'tag perm'
  } else {
    runner.textContent = `${S.domain.runner} runs it`
    runner.className = 'tag'
  }
}

// Leaving one domain for another is only ever a matter of the code, so switching
// means handing the page the other code and starting again from the room picker.
async function useCode(code) {
  localStorage.setItem(LS.code, code)
  localStorage.setItem(LS.room, '')
  localStorage.setItem(LS.domain, '')
  S.code = code
  S.slug = ''
  S.dmWith = ''
  S.dmMessages = []
  stopStream()
  await refreshClosed()
  // connectStream joins first, so the live channel is listening to the domain
  // you just moved into and not the one you left.
  await connectStream()
  toast(`You are in ${S.domain?.name || 'that domain'} now`)
}

async function showDomains() {
  let data
  try {
    data = await api('/api/domains')
  } catch (error) {
    return toast(error.message || 'Could not read the domains')
  }
  const current = data.current
  const mine = current.runner === S.who.name
  const others = (data.managed || []).filter((entry) => entry.slug !== current.slug)
  const steps = [
    `${current.name} - code ${current.code} - ${current.rooms} room${current.rooms === 1 ? '' : 's'} - you are in this one now`,
    ...others.map((entry) => `${entry.name} - code ${entry.code} - ${entry.rooms} room${entry.rooms === 1 ? '' : 's'} - you run it`),
  ]
  if (!others.length) steps.push('Any other domain here is run by somebody else, or has not been made yet.')
  const buttons = []
  if (!current.runner) buttons.push({ label: `I run ${current.name}`, primary: true, value: 'claim' })
  if (mine) buttons.push({ label: 'Change this domain', primary: !buttons.length, value: 'manage' })
  for (const entry of others) buttons.push({ label: `Go to ${entry.name}`, value: `go ${entry.code}` })
  buttons.push({ label: 'Make another domain', value: 'new' })
  buttons.push(cancel)
  const answer = await dialog({
    title: 'Domains on this address',
    message: 'One computer can hold several domains at once - the studio, the family, a client. The access code decides which one you walk into, and each keeps its own rooms, people and files apart.',
    steps,
    buttons,
  })
  if (!answer) return
  if (answer.startsWith('go ')) return useCode(answer.slice(3))
  if (answer === 'claim') {
    try {
      const data = await api('/api/domains/claim', { method: 'POST', body: {} })
      if (data.conflictResponse) return toast(data.error || 'Somebody else got there first')
      await refresh()
      toast(`You run ${current.name} now`)
    } catch (error) {
      toast(error.message || 'Somebody else got there first')
    }
    return
  }
  if (answer === 'new') return makeDomain()
  if (answer === 'manage') return manageDomain(current)
}

async function makeDomain() {
  const answer = await dialog({
    title: 'Make another domain',
    message: 'It gets its own rooms, its own people and its own four-digit code. Nothing about this domain changes.',
    input: { value: '', placeholder: 'What is it for? For example: Client work' },
    buttons: [{ label: 'Make it', primary: true }, cancel],
  })
  const name = String(answer || '').trim()
  if (!name) return
  try {
    const data = await api('/api/domains', { method: 'POST', body: { name } })
    if (data.conflictResponse) return toast(data.error || 'Could not make the domain')
    const go = await dialog({
      title: `${data.domain.name} is open`,
      message: `Its code is ${data.domain.code}. Pass that to whoever should reach it - it is the only way in, and it is not this domain's code.`,
      steps: [`${data.domain.name} - code ${data.domain.code}`],
      buttons: [{ label: 'Go there now', primary: true, value: 'go' }, { label: 'Stay here', class: 'ghost', value: 'stay' }],
    })
    if (go === 'go') await useCode(data.domain.code)
    else await refresh()
  } catch (error) {
    toast(error.message || 'Could not make the domain')
  }
}

async function manageDomain(current) {
  const answer = await dialog({
    title: `Changing ${current.name}`,
    message: 'Only the person who made a domain can change it.',
    steps: [`Code right now: ${current.code}`, `Rooms inside it: ${current.rooms}`],
    buttons: [
      { label: 'Rename it', value: 'rename' },
      { label: 'New access code', value: 'code' },
      { label: 'Close it for good', class: 'danger', value: 'close' },
      cancel,
    ],
  })
  if (answer === 'rename') {
    const name = String(await dialog({
      title: `Rename ${current.name}`,
      message: 'The folder it lives in keeps its original name, so your files are untouched - only what everyone sees changes.',
      input: { value: current.name },
      buttons: [{ label: 'Rename', primary: true }, cancel],
    }) || '').trim()
    if (!name || name === current.name) return
    try {
      await api('/api/domains/rename', { method: 'POST', body: { name } })
      await refresh()
      toast(`It is called ${name} now`)
    } catch (error) {
      toast(error.message || 'Could not rename it')
    }
    return
  }
  if (answer === 'code') {
    const code = String(await dialog({
      title: `New code for ${current.name}`,
      message: 'Four digits. The moment you change it this domain only opens with the new one, so tell everyone who uses it. No other domain on this computer may already have it.',
      input: { value: '', placeholder: 'Four digits' },
      buttons: [{ label: 'Change it', primary: true }, cancel],
    }) || '').trim()
    if (!code) return
    try {
      const data = await api('/api/domains/code', { method: 'POST', body: { newCode: code } })
      // This page has been holding the old number, which is now dead.
      localStorage.setItem(LS.code, data.domain.code)
      S.code = data.domain.code
      await refresh()
      toast(`The code is ${data.domain.code} now - pass it on`)
    } catch (error) {
      toast(error.message || 'Could not change the code')
    }
    return
  }
  if (answer === 'close') return closeDomain(current)
}

async function closeDomain(current) {
  const confirmed = await dialog({
    title: `Close ${current.name} for good?`,
    message: 'The whole domain - every room, every file, every history - moves to the Retired domains folder beside this program. Nothing is deleted, and putting that folder back brings it all with it. Other domains keep running.',
    buttons: [{ label: 'Close it', class: 'danger', value: true }, cancel],
  })
  if (!confirmed) return
  try {
    await api('/api/domains/retire', { method: 'POST', body: {} })
    // The code this page was using belonged to the domain that just went away.
    stopStream()
    localStorage.setItem(LS.code, '')
    localStorage.setItem(LS.domain, '')
    showGate(`${current.name} has been closed and filed in Retired domains.`)
  } catch (error) {
    toast(error.message || 'Could not close it')
  }
}

function renderRooms() {
  const list = $('room-list')
  list.innerHTML = ''
  for (const room of S.rooms) {
    list.append(el('li', {
      class: room.slug === S.slug ? 'active' : '',
      onclick: () => joinRoom(room.slug),
    }, [
      el('div', { class: 'r-name' }, [el('span', { text: room.name }), el('span', { class: 'r-count', text: String(room.files) })]),
      el('div', { class: 'r-note', text: [room.slug === S.slug
        ? (room.permanent ? (room.note || 'kept until retired') : 'scratch space - starts empty after a restart')
        : 'closed here - click to open', room.owner ? `${room.owner} runs it` : null].filter(Boolean).join(' - ') }),
      room.people?.length ? el('div', { class: 'r-people' }, room.people.slice(0, 6).map((name) => avatar(name))) : null,
    ]))
  }
  $('btn-room-close').classList.toggle('hidden', !S.slug)
  $('btn-room-retire').classList.toggle('hidden', !S.slug || S.rooms.length < 2)
  renderCleared()
}

function renderCleared() {
  const bar = $('cleared-bar')
  const room = currentRoom()
  const saved = room.lastCleared
  const show = S.slug && !room.permanent && saved && !saved.broughtBackAt && saved.files > 0
  bar.classList.toggle('hidden', !show)
  bar.innerHTML = ''
  if (!show) return
  bar.append(
    el('span', { class: 'grow', text: `This scratch room held ${saved.files} file${saved.files === 1 ? '' : 's'} before the main computer restarted on ${fmtClock(saved.at)}. They are kept in Cleared scratch.` }),
    el('button', { class: 'ghost', text: 'Bring them back', onclick: bringBack }),
  )
}

async function bringBack() {
  const room = currentRoom()
  const answer = await dialog({
    title: `Bring back what "${room.name}" held?`,
    message: 'The files from before the restart come back into this room as ordinary saves. Anything changed since stays in each file\'s History. The room\'s messages from that time are kept on disk but are not restored.',
    buttons: [{ label: 'Bring them back', primary: true, value: 'yes' }, cancel],
  })
  if (answer !== 'yes') return
  try {
    const result = await api('/api/rooms/bring-back', { method: 'POST', body: { slug: room.slug } })
    await refresh()
    toast(result.files ? `${result.files} file${result.files === 1 ? '' : 's'} brought back into ${room.name}` : 'Nothing to bring back')
  } catch (error) {
    toast(error.message || 'Could not bring them back')
  }
}

// Big cards for the picker you land on when every room is closed.
function renderPicks() {
  const grid = $('room-picks')
  grid.innerHTML = ''
  if (!S.rooms.length) {
    grid.append(el('p', { class: 'muted', text: 'There are no rooms yet. Make one.' }))
    return
  }
  for (const room of S.rooms) {
    grid.append(el('div', { class: 'pick' }, [
      el('div', { class: 'pick-top' }, [
        el('h3', { text: room.name }),
        el('span', { class: `tag ${room.permanent ? 'perm' : 'temp'}`, text: room.permanent ? 'permanent' : 'scratch' }),
      ]),
      el('div', { class: 'meta' }, [
        el('span', { text: `${room.files} file${room.files === 1 ? '' : 's'}` }),
        el('span', { text: '•' }),
        el('span', { text: fmtBytes(room.bytes) }),
      ]),
      room.note ? el('p', { class: 'muted', text: room.note }) : null,
      !room.permanent && room.lastCleared?.files && !room.lastCleared.broughtBackAt
        ? el('p', { class: 'muted', text: `Held ${room.lastCleared.files} file${room.lastCleared.files === 1 ? '' : 's'} before the last restart - open it to bring them back.` })
        : null,
      el('p', { class: 'muted', text: room.owner ? `${room.owner} runs this room and sends its announcements.` : 'Nobody runs this room yet - open it and take charge to announce.' }),
      room.people?.length
        ? el('div', { class: 'who' }, [
          ...room.people.slice(0, 5).map((name) => avatar(name)),
          el('span', { class: 'muted', text: room.people.join(', ') }),
        ])
        : null,
      el('button', { class: 'primary', text: `Open ${room.name}`, onclick: () => joinRoom(room.slug) }),
    ]))
  }
}

function renderNav() {
  const nav = $('nav')
  nav.innerHTML = ''
  for (const cat of CATS) {
    const total = cat === 'All' ? S.files.length : S.files.filter((file) => file.category === cat).length
    nav.append(el('button', {
      class: `nav-item ${S.view !== 'messages' && S.filter === cat ? 'active' : ''}`,
      onclick: () => { S.filter = cat; showView('files'); renderNav(); renderFiles() },
    }, [el('span', { text: cat }), el('span', { class: 'count', text: String(total) })]))
  }
  nav.append(el('button', {
    class: `nav-item ${S.view === 'messages' ? 'active' : ''}`,
    onclick: () => showView('messages'),
  }, [el('span', { text: 'Messages' }), el('span', { id: 'nav-msg-count', class: `count ${S.unread ? 'hot' : ''}`, text: S.unread ? String(S.unread) : '' })]))
  nav.append(el('button', {
    class: `nav-item ${S.view === 'updates' ? 'active' : ''}`,
    onclick: () => showView('updates'),
  }, [el('span', { text: 'Updates' }), el('span', { class: 'count', text: S.updates?.packs?.length ? String(new Set(S.updates.packs.map((pack) => pack.version)).size) : '' })]))
  nav.append(el('button', {
    class: `nav-item ${S.view === 'help' ? 'active' : ''}`,
    onclick: () => showView('help'),
  }, [el('span', { text: 'Invite' })]))
}

// How many lines arrived in this room since this computer last looked. Your own
// words are never counted, and only the recent ones the page holds can be.
// The domain is part of the key because two domains can hold the same room name.
function seenMap() {
  try {
    const parsed = JSON.parse(localStorage.getItem(LS.seen) || '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

const roomSeenKey = () => `${S.domain?.name || ''}||${S.slug}`

const dmSeenMap = () => {
  try {
    const parsed = JSON.parse(localStorage.getItem(LS.dmSeen) || '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function markSeen() {
  if (!S.slug) return
  const map = seenMap()
  const key = roomSeenKey()
  const last = S.messages[S.messages.length - 1]
  map[key] = last ? last.id : (map[key] || 0)
  localStorage.setItem(LS.seen, JSON.stringify(map))
}

function unseenMessages() {
  if (!S.slug) return []
  const seen = Number(seenMap()[roomSeenKey()]) || 0
  return S.messages.filter((message) => message.id > seen && message.by !== S.who.name)
}

// Threads with anything in them that this computer has not read yet. The thread
// you are actually looking at never counts against you.
function unseenDmCount() {
  const reading = S.view === 'messages' && S.msgMode === 'dm' ? String(S.dmWith || '').toLowerCase() : ''
  return S.threads.filter((thread) => thread.with !== reading && unseenThread(thread)).length
}

function markDmSeen(other, lastId) {
  const map = dmSeenMap()
  map[other] = Math.max(Number(map[other]) || 0, Number(lastId) || 0)
  localStorage.setItem(LS.dmSeen, JSON.stringify(map))
}

function syncUnread() {
  if (!S.slug) S.unread = 0
  else if (S.view === 'messages' && S.msgMode !== 'dm') {
    markSeen()
    S.unread = 0
  } else {
    S.unread = unseenMessages().length
  }
  S.dmUnread = unseenDmCount()
  const badge = $('nav-msg-count')
  if (badge) {
    const total = S.unread + S.dmUnread
    badge.textContent = total ? String(total) : ''
    badge.classList.toggle('hot', !!total)
  }
}

function visibleFiles() {
  const q = S.query.trim().toLowerCase()
  return S.files.filter((file) => {
    if (S.filter !== 'All' && file.category !== S.filter) return false
    if (!q) return true
    return file.name.toLowerCase().includes(q) || (file.updatedBy || '').toLowerCase().includes(q)
  })
}

function renderFiles() {
  const grid = $('files')
  grid.innerHTML = ''
  const files = visibleFiles()
  $('empty').classList.toggle('hidden', files.length > 0)
  for (const file of files) {
    const editors = S.editing.filter((badge) => badge.key === file.key).map((badge) => badge.pc || badge.by)
    const clash = file.lastConflict && Date.now() - new Date(file.lastConflict.at).getTime() < 3 * 86400000
    const flashing = S.flashKeys.has(file.key)
    const isNote = file.category === 'Notes' || extOf(file.name) === 'md'
    const app = editorFor(file.name)
    const out = file.outForEdit
    const row = el('div', { class: 'row' })
    if (app) {
      row.append(el('button', { class: 'primary', text: `Open in ${app}`, onclick: () => editInApp(file) }))
      row.append(el('button', { class: 'ghost', text: 'Get file', onclick: () => download(file.key) }))
    } else {
      row.append(el('button', { class: 'primary', text: 'Get file', onclick: () => download(file.key) }))
    }
    if (out && out.by === S.who.name) row.append(el('button', { class: 'ghost', text: 'Give it back', onclick: () => giveBack(file) }))
    if (isNote) row.append(el('button', { text: 'Open note', onclick: () => openNote(file.key) }))
    if (previewable(file.name))     if (previewable(file.name)) row.append(el('button', { class: 'ghost', text: 'Preview', onclick: () => openPreview(file) }))
    if (clash) row.append(el('button', { class: 'ghost', text: 'Compare overlap', onclick: () => openConflictView(file) }))
    row.append(el('button', { class: 'ghost', text: 'History', onclick: () => openDrawer(file) }))
    row.append(el('button', { class: 'ghost', text: 'Rename', onclick: () => renameFile(file) }))
    row.append(el('button', { class: 'ghost', text: 'Move', onclick: () => moveFile(file) }))
    row.append(el('button', { class: 'ghost', text: 'Share link', onclick: () => shareFile(file) }))
    row.append(el('button', { class: 'danger', text: 'Delete', onclick: () => deleteFile(file) }))

    grid.append(el('div', { class: `file ${clash ? 'clash' : ''}${flashing ? ' flash' : ''}` }, [
      el('div', { class: 'file-top' }, [
        el('span', { class: 'kind', text: file.category }),
        el('h3', { text: file.name }),
      ]),
      el('div', { class: 'who' }, [
        avatar(file.updatedBy),
        el('span', { class: 'who-name', text: file.updatedBy }),
        el('span', { class: 'muted', text: file.updatedPc ? `on ${file.updatedPc}` : '' }),
      ]),
      el('div', { class: 'meta' }, [
        el('span', { text: fmtBytes(file.size) }),
        el('span', { text: '•' }),
        el('span', { text: `rev ${file.rev}` }),
        el('span', { text: '•' }),
        el('span', { text: fmtWhen(file.updatedAt) }),
      ]),
      (editors.length || clash || file.versionCount || out || flashing)
        ? el('div', { class: 'flags' }, [
          flashing ? el('span', { class: 'tag live just', text: 'just updated' }) : null,
          ...editors.map((pc) => el('span', { class: 'tag live', text: `${pc} is in this now` })),
          out ? el('span', { class: `tag out${out.by === S.who.name ? ' mine' : ''}`, text: out.app ? `out with ${out.by} in ${out.app}` : `out with ${out.by}` }) : null,
          clash ? el('span', { class: 'tag warn', text: `overlapped ${file.lastConflict.by}` }) : null,
          file.versionCount ? el('span', { class: 'tag', text: `${file.versionCount} saved copies` }) : null,
        ])
        : null,
      row,
    ]))
  }
}

function renderPeople() {
  const list = $('people-list')
  list.innerHTML = ''
  for (const user of S.users) {
    const me = user.name === S.who.name
    const thread = me ? null : threadWith(user.name)
    list.append(el('li', { class: 'person' }, [
      avatar(user.name),
      el('span', { class: 'who-name', text: user.name }),
      me ? el('span', { class: 'tag live', text: 'you' }) : null,
      el('em', { text: user.here ? 'here' : fmtWhen(user.lastSeen) }),
      me ? null : el('button', {
        class: `dm-open${thread && unseenThread(thread) ? ' hot' : ''}`,
        text: thread ? (unseenThread(thread) ? 'Reply' : 'Message') : 'Message',
        onclick: () => openDm(user.name),
      }),
    ]))
  }
  if (!S.users.length) list.append(el('li', { class: 'muted', text: 'Nobody has joined yet.' }))
}

function renderComputers() {
  const list = $('peer-list')
  list.innerHTML = ''
  for (const peer of S.computers) {
    list.append(el('li', {}, [
      el('i', { class: `dot ${peer.online ? 'on' : 'off'}` }),
      el('span', { text: peer.name }),
      peer.name === S.who.pc ? el('span', { class: 'tag live', text: 'this one' }) : null,
      el('em', { text: peer.online ? 'connected' : fmtWhen(peer.lastSeen) }),
    ]))
  }
}

const VERBS = { add: 'sent', update: 'updated', conflict: 'overlapped', same: 'checked', delete: 'removed', move: 'moved', restore: 'brought back', open: 'opened', room: '' }

function renderActivity() {
  const list = $('activity-list')
  list.innerHTML = ''
  for (const item of S.activity.slice(0, 10)) {
    const kids = [avatar(item.by)]
    kids.push(el('div', { class: 'a-text' }, [
      el('b', { text: item.by }),
      el('span', { text: ` ${VERBS[item.action] ?? item.action}${VERBS[item.action] ? ' ' : ''}` }),
      item.key ? el('b', { text: (item.key || '').split('/').pop() }) : null,
      item.detail ? el('span', { class: 'muted', text: ` - ${item.detail}` }) : null,
      el('span', { class: 'muted', text: ` · ${fmtWhen(item.at)}` }),
    ]))
    list.append(el('li', {}, kids))
  }
  if (!S.slug) list.append(el('li', { class: 'muted', text: 'Open a room to see what has happened in it.' }))
}

/* ---------------- messages ---------------- */


// Threads and names come back lowercased from the domain, so look them up by
// the way the person actually types their own name.
const threadWith = (name) => S.threads.find((thread) => thread.with === String(name || '').toLowerCase()) || null

const displayName = (lower) => S.users.find((user) => user.name.toLowerCase() === lower)?.name || lower

function unseenThread(thread) {
  if (!thread || thread.lastFrom?.toLowerCase() === (S.who.name || '').toLowerCase()) return false
  return Number(thread.lastId) > (Number(dmSeenMap()[thread.with]) || 0)
}

// The composer remembers what was being typed, per room and per person.
function draftKey() {
  const domain = (S.domain && S.domain.name) || ''
  return `nexus-draft:${domain}:${S.msgMode || 'chat'}:${S.slug || ''}:${S.dmWith || ''}`
}
function loadDraft() {
  const box = $('msg-input')
  if (!box || box.dataset.draftKey === draftKey()) return
  box.dataset.draftKey = draftKey()
  let saved = ''
  try { saved = localStorage.getItem(draftKey()) || '' } catch {}
  box.value = saved
}
function saveDraft() {
  const box = $('msg-input')
  if (!box) return
  try { localStorage.setItem(draftKey(), box.value) } catch {}
}
function clearDraft() {
  const box = $('msg-input')
  if (box) box.dataset.draftKey = draftKey()
  try { localStorage.removeItem(draftKey()) } catch {}
  if (box) box.value = ''
}

function renderMessages() {
  loadDraft()
  renderDmBar()
  renderComposer()
  syncUnread()
  if (S.msgMode === 'dm') {
    $('msg-notices').classList.add('hidden')
    renderDmMessages()
    return
  }
  const list = $('msg-list')
  const pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 90
  list.innerHTML = ''
  if (!S.slug) list.append(el('li', { class: 'muted', text: 'Open a room to see its messages.' }))
  else if (!S.messages.length) list.append(el('li', { class: 'muted', text: 'Nothing has been said in this room yet.' }))
  for (const message of S.messages) {
    const announce = message.kind === 'announce'
    const taken = Boolean(message.deleted)
    list.append(el('li', {
      class: `msg ${announce ? 'announce' : ''} ${message.by === S.who.name ? 'mine' : ''} ${taken ? 'taken' : ''}`,
      'data-id': String(message.id),
    }, [
      avatar(message.by),
      el('div', { class: 'msg-body' }, [
        el('div', { class: 'msg-head' }, [
          el('b', { text: message.by }),
          announce ? el('span', { class: 'tag warn', text: 'announcement' }) : null,
          el('span', { class: 'muted', text: fmtWhen(message.at) }),
          !taken && message.by === S.who.name
            ? el('button', { class: 'ghost tiny', text: 'Take back', onclick: () => deleteMessage(message.id) })
            : null,
        ]),
        taken ? el('p', { class: 'taken-line', text: `${message.by} took this message back` }) : el('p', { text: message.text }),
      ]),
    ]))
  }
  if (pinned) list.scrollTop = list.scrollHeight
  renderMsgNotices()
}

function renderDmBar() {
  const bar = $('dm-bar')
  if (!bar) return
  bar.innerHTML = ''
  if (!S.threads.length) {
    bar.classList.add('hidden')
    return
  }
  bar.append(el('span', { class: 'muted dm-label', text: S.msgMode === 'dm' ? 'Talking with' : 'Direct lines' }))
  for (const thread of S.threads) {
    const open = S.msgMode === 'dm' && S.dmWith?.toLowerCase() === thread.with
    bar.append(el('button', {
      class: `thread${open ? ' active' : ''}${unseenThread(thread) && !open ? ' hot' : ''}`,
      text: displayName(thread.with),
      onclick: () => (open ? leaveDm() : openDm(thread.with)),
    }))
  }
  if (S.msgMode === 'dm') bar.append(el('button', { class: 'ghost tiny', text: 'Back to the room', onclick: leaveDm }))
  bar.classList.remove('hidden')
}

function renderDmMessages() {
  const list = $('msg-list')
  const pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 90
  list.innerHTML = ''
  if (!S.dmWith) {
    list.append(el('li', { class: 'muted', text: 'Pick a person on the left to write to just them.' }))
    return
  }
  if (!S.dmMessages.length) {
    list.append(el('li', { class: 'muted', text: `Nothing between you and ${displayName(S.dmWith)} yet. Only the two of you can ever read this line - it is not in any room, and not in any activity list.` }))
  }
  for (const message of S.dmMessages) {
    const mine = message.from === S.who.name
    list.append(el('li', {
      class: `msg dm${mine ? ' mine' : ''}`,
      'data-id': String(message.id),
    }, [
      avatar(message.from),
      el('div', { class: 'msg-body' }, [
        el('div', { class: 'msg-head' }, [
          el('b', { text: mine ? 'You' : message.from }),
          el('span', { class: 'muted', text: fmtWhen(message.at) }),
          mine ? el('button', { class: 'ghost tiny', text: message.file ? 'Take back' : 'Delete', onclick: () => deleteDm(message.id) }) : null,
        ]),
        message.file
          ? el('div', { class: 'dm-file' }, [
            el('span', { class: 'dm-file-glyph', 'aria-hidden': 'true' }),
            el('div', { class: 'grow' }, [
              el('div', { class: 'dm-file-name', text: message.file.name }),
              el('div', { class: 'muted small', text: fmtBytes(message.file.size) }),
            ]),
            el('button', { class: 'ghost', type: 'button', text: 'Download', onclick: () => downloadDmFile(message) }),
          ])
          : el('p', { text: message.text }),
      ]),
    ]))
  }
  if (pinned) list.scrollTop = list.scrollHeight
}

async function refreshThreads() {
  try {
    const data = await api('/api/dms')
    S.threads = data.threads || []
  } catch {}
}

async function openDm(name) {
  S.msgMode = 'dm'
  S.dmWith = name
  S.dmMessages = []
  try {
    const data = await api(`/api/dm?with=${encodeURIComponent(name)}`)
    S.dmMessages = data.messages || []
    markDmSeen(String(name).toLowerCase(), S.dmMessages[S.dmMessages.length - 1]?.id)
  } catch (error) {
    S.msgMode = 'chat'
    return toast(error.message || 'Could not open that line')
  }
  await refreshThreads()
  if (S.view !== 'messages') showView('messages')
  else renderMessages()
  $('msg-input').focus()
}

function leaveDm() {
  S.msgMode = 'chat'
  S.dmWith = ''
  S.dmMessages = []
  renderMessages()
}

// Which of the two watcher files this computer needs. The address is baked into
// the file by the server, so it keeps working after the page is closed.
function watcherHref() {
  const mac = /Mac|iPhone|iPad|iPod/.test(navigator.userAgent)
  return { href: `/api/watch.${mac ? 'command' : 'cmd'}?code=${encodeURIComponent(S.code)}`, os: mac ? 'Mac' : 'Windows' }
}

function renderMsgNotices() {
  const box = $('msg-notices')
  box.innerHTML = ''
  if (S.slug) {
    if (S.missed) {
      box.append(el('div', { class: 'notice' }, [
        el('span', { class: 'grow', text: `${S.missed} message${S.missed === 1 ? '' : 's'} arrived here while you were away.` }),
        el('button', { class: 'ghost', text: 'Show me', onclick: () => {
          const row = document.querySelector(`#msg-list [data-id="${Number(S.missedId)}"]`)
          row?.scrollIntoView({ block: 'center' })
          row?.classList.add('flash')
          S.missed = 0
          renderMsgNotices()
        } }),
      ]))
    }

    const owner = currentRoom().owner || ''
    if (!owner) {
      box.append(el('div', { class: 'notice' }, [
        el('span', { class: 'grow', text: 'Nobody runs this room yet, so it cannot be announced to.' }),
        el('button', { class: 'ghost', text: 'I run this room', onclick: takeCharge }),
      ]))
    } else if (owner === S.who.name) {
      box.append(el('div', { class: 'notice' }, [
        el('span', { class: 'grow', text: 'You run this room. An announcement you send reaches every computer in it.' }),
        el('button', { class: 'ghost', text: 'Hand it over', onclick: handOver }),
      ]))
      box.append(el('div', { class: 'notice soft' }, [
        el('span', { class: 'grow', text: 'People can take their own messages back. You are the only one who can read what they took.' }),
        el('button', { class: 'ghost', text: 'See taken-back messages', onclick: showDeletedLog }),
      ]))
    }

    const watcher = watcherHref()
    box.append(el('div', { class: 'notice soft' }, [
      el('span', { class: 'grow', text: 'Want announcements and direct messages as pop-ups on this computer, even with the page closed?' }),
      el('a', { class: 'ghost-link', href: watcher.href, text: `Get the ${watcher.os} notifier` }),
    ]))
  }
  box.classList.toggle('hidden', !box.children.length)
}

function renderComposer() {
  const owner = S.slug ? currentRoom().owner || '' : ''
  const canAnnounce = !!owner && owner === S.who.name
  const someone = S.users.some((user) => user.name !== S.who.name)
  if (!canAnnounce && S.msgMode === 'announce') S.msgMode = 'chat'
  if (!someone && S.msgMode === 'dm') S.msgMode = 'chat'
  $('msg-mode-chat').classList.toggle('active', S.msgMode === 'chat')
  $('msg-mode-announce').classList.toggle('hidden', !canAnnounce)
  $('msg-mode-announce').classList.toggle('active', S.msgMode === 'announce')
  $('msg-mode-dm').classList.toggle('hidden', !someone)
  $('msg-mode-dm').classList.toggle('active', S.msgMode === 'dm')
  $('msg-file').classList.toggle('hidden', S.msgMode !== 'dm')
  $('msg-file').disabled = !S.dmWith
  $('msg-send').textContent = S.msgMode === 'announce' ? 'Announce to the room'
    : S.msgMode === 'dm' && S.dmWith ? `Send to ${displayName(S.dmWith)}` : 'Send'
  $('msg-input').placeholder = S.msgMode === 'announce'
    ? 'This pops up on every computer in the room, even the ones with the page closed...'
    : S.msgMode === 'dm'
      ? (S.dmWith ? `Only ${displayName(S.dmWith)} sees this...` : 'Pick who to write to on the left...')
      : 'Write to everyone in this room...'
  const locked = S.msgMode === 'dm' ? !S.dmWith : !S.slug
  $('msg-input').disabled = locked
  $('msg-send').disabled = locked
  $('msg-hint').textContent = S.msgMode === 'dm'
    ? 'Just the two of you. It never enters the room, and the person who runs the room cannot read it.'
    : !S.slug ? 'Open a room first.'
    : S.msgMode === 'announce' ? 'Announcing to the whole room - everybody is told at once.'
    : canAnnounce ? 'You run this room, so you can announce to it.'
    : owner ? `${owner} runs this room and sends its announcements.`
    : 'Chat only - see the notice above to take charge of this room.'
}

async function sendMessage() {
  const box = $('msg-input')
  const text = box.value.trim()
  if (!text) return
  if (S.msgMode === 'dm') return sendDm(text)
  if (!S.slug) return
  const announce = S.msgMode === 'announce'
  box.value = ''
  clearDraft()
  try {
    const data = await api(announce ? '/api/announce' : '/api/chat', { method: 'POST', body: { text } })
    if (data.conflictResponse) {
      box.value = text
      saveDraft()
      S.msgMode = 'chat'
      await refresh()
      return toast('This room needs somebody in charge before it can be announced to')
    }
    S.messages.push(data.message)
    S.missed = 0
    renderMessages()
  } catch (error) {
    box.value = text
    saveDraft()
    toast(error.message || 'That did not send')
  }
}

async function sendDm(text) {
  const box = $('msg-input')
  if (!S.dmWith) return toast('Pick who you are writing to first')
  box.value = ''
  clearDraft()
  try {
    const data = await api('/api/dm', { method: 'POST', body: { to: S.dmWith, text } })
    S.dmMessages.push(data.message)
    markDmSeen(S.dmWith.toLowerCase(), data.message.id)
    await refreshThreads()
    renderMessages()
  } catch (error) {
    box.value = text
    saveDraft()
    toast(error.message || 'That did not send')
  }
}

async function deleteDm(id) {
  const message = S.dmMessages.find((entry) => entry.id === id)
  const isFile = Boolean(message?.file)
  const confirmed = await dialog({
    title: isFile ? 'Take this file back?' : 'Delete this message?',
    message: isFile
      ? 'It goes for both of you and is removed completely - nothing is left on the main computer, not even where the person who runs the room could read it. Anyone who already downloaded it keeps their own copy.'
      : 'It goes for both of you, and the words are not filed anywhere - not even where the person who runs the room could read them.',
    buttons: [{ label: isFile ? 'Remove it completely' : 'Delete it', class: 'danger', value: true }, cancel],
  })
  if (!confirmed) return
  try {
    await api('/api/dm/delete', { method: 'POST', body: { with: S.dmWith, id } })
    S.dmMessages = S.dmMessages.filter((entry) => entry.id !== id)
    await refreshThreads()
    renderMessages()
    toast('Gone for both of you')
  } catch (error) {
    toast(error.message || 'Could not delete it')
  }
}

// A private file comes back through a normal fetch with this computer's name on
// it, so the host can check the pair before handing over a single byte.
async function downloadDmFile(message) {
  const other = message.from === S.who.name ? message.to : message.from
  const query = `with=${encodeURIComponent(other)}&id=${encodeURIComponent(message.file.id)}`
  try {
    const res = await fetch(`/api/dm/file?${query}`, {
      headers: { 'x-nexus-code': localStorage.getItem(LS.code) || '' },
      credentials: 'same-origin',
    })
    if (!res.ok) {
      const info = await res.json().catch(() => ({}))
      throw new Error(info.error || `Problem (${res.status})`)
    }
    const url = URL.createObjectURL(await res.blob())
    const link = el('a', { href: url, download: message.file.name })
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 4000)
  } catch (error) {
    toast(error.message || 'Could not fetch that file')
  }
}

async function sendDmFile(file) {
  if (!S.dmWith) return toast('Pick who you are sending to first')
  if (!file.size) return toast('That file has nothing in it')
  const other = S.dmWith
  const label = file.name
  const resumeKey = `nd_dm_${S.code || localStorage.getItem(LS.code)}_${String(other).toLowerCase()}_${file.name}_${file.size}_${file.lastModified}`
  const ui = uploadRow(label, $('dm-uploads'))
  const body = { dm: other, name: file.name, resumeKey, ui }
  try {
    let info = await sendInPieces(file, body)
    if (info === 'restart') info = await sendInPieces(file, body)
    if (info === null) {
      toast(`${label} stopped. What arrived is kept - send the same file again to continue from there.`)
      return
    }
    if (info === 'restart') throw new Error('The host lost the pieces of that file')
    if (info.message && !S.dmMessages.some((entry) => entry.id === info.message.id)) S.dmMessages.push(info.message)
    markDmSeen(String(other).toLowerCase(), info.message?.id)
    await refreshThreads()
    renderMessages()
    toast(`${label} was sent to ${displayName(String(other).toLowerCase())} - only the two of you can take it`)
  } catch (error) {
    toast(error.fatal ? `${label} failed: ${error.message}` : `${label} stopped: ${error.message}. What arrived is kept - send the same file again to continue.`)
  } finally {
    ui.row.remove()
  }
}

async function sendDmFiles(list) {
  for (const file of Array.from(list)) await sendDmFile(file)
}

// Room messages are the opposite: everyone sees that one went away, and the
// person running the room keeps the words.
async function deleteMessage(id) {
  const confirmed = await dialog({
    title: 'Take this message back?',
    message: 'The words disappear from every computer at once. The line stays in the list so nobody reads a conversation with a hole silently punched in it, and the person who runs this room can still see what you took.',
    buttons: [{ label: 'Take it back', class: 'danger', value: true }, cancel],
  })
  if (!confirmed) return
  try {
    await api('/api/messages/delete', { method: 'POST', body: { id } })
    await refresh()
    toast('Taken back - the room can see it went, not what it said')
  } catch (error) {
    toast(error.message || 'Could not take it back')
  }
}

async function showDeletedLog() {
  let data
  try {
    data = await api('/api/messages/deleted')
  } catch (error) {
    return toast(error.message || 'Could not read them')
  }
  if (!data.deleted.length) return toast('Nobody has taken a message back in this room.')
  dialog({
    title: 'Taken back in this room',
    message: `You are the only one who can read these, because you run ${currentRoom().name}.`,
    steps: data.deleted.slice(0, 40).map((row) =>
      `${fmtClock(row.at)} - ${row.by} said "${short(row.text)}" - taken back by ${row.deletedBy}`),
    buttons: [{ label: 'Close', primary: true }],
  })
}

async function takeCharge() {
  try {
    await api('/api/claim', { method: 'POST', body: {} })
    await refresh()
    toast('You run this room now')
  } catch (error) {
    toast(error.message || 'Somebody else got there first')
  }
}

async function handOver() {
  const answer = await dialog({
    title: 'Hand this room to somebody else',
    message: 'They become the one who can announce to this room. Your files, your name and your place in it are untouched.',
    input: { value: '', placeholder: 'Their name' },
    buttons: [{ label: 'Hand it over', primary: true }, cancel],
  })
  const to = String(answer || '').trim()
  if (!to) return
  try {
    await api('/api/handover', { method: 'POST', body: { to } })
    await refresh()
    toast(`${to} runs this room now`)
  } catch (error) {
    toast(error.message || 'Could not hand it over')
  }
}

// A chime rather than silence, so an announcement is noticed across the room.
// Browsers only let a page make sound after it has been clicked on once.
function chime(big) {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext
    if (!Ctx) return
    S.audio = S.audio || new Ctx()
    if (S.audio.state === 'suspended') S.audio.resume()
    const notes = big ? [784, 1175] : [659]
    notes.forEach((hz, index) => {
      const at = S.audio.currentTime + index * 0.17
      const osc = S.audio.createOscillator()
      const gain = S.audio.createGain()
      osc.type = 'sine'
      osc.frequency.value = hz
      gain.gain.setValueAtTime(0.0001, at)
      gain.gain.exponentialRampToValueAtTime(0.14, at + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.3)
      osc.connect(gain).connect(S.audio.destination)
      osc.start(at)
      osc.stop(at + 0.32)
    })
  } catch {}
}

// Pop-ups only work on a page the browser trusts, which on a network like this
// means the main computer's own localhost. Everywhere else the watcher file does it.
function askNotify() {
  if (!window.isSecureContext || !('Notification' in window)) return
  if (Notification.permission !== 'default' || localStorage.getItem(LS.notify)) return
  localStorage.setItem(LS.notify, 'asked')
  Notification.requestPermission().catch(() => {})
}

function desktopNotify(title, body) {
  if (!window.isSecureContext || !('Notification' in window) || Notification.permission !== 'granted') return
  try { new Notification(title, { body, tag: 'nexus-domain' }) } catch {}
}

// Announcements are shown one at a time, so two arriving together still both get read.
async function announceAlert(message, roomName) {
  if (!message) return
  chime(true)
  desktopNotify(`Announcement in ${roomName}`, `${message.by}: ${message.text}`)
  S.alerts.push({ message, roomName })
  if (S.alerts.length > 1) return
  while (S.alerts.length) {
    const next = S.alerts.shift()
    await dialog({
      title: `Announcement from ${next.message.by}`,
      message: `${next.roomName}\n\n${next.message.text}`,
      buttons: [{ label: 'Got it', primary: true, value: 'ok' }],
    })
  }
}

// Only this browser's own path to this host is tested. Nothing here reaches the
// internet, and a passing check says nothing about any other computer.
async function checkConnection(noteId, buttonId) {
  const note = $(noteId)
  const button = $(buttonId)
  button.disabled = true
  note.textContent = 'Checking...'
  const began = Date.now()
  try {
    const res = await fetch('/api/health', {
      credentials: 'same-origin',
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    })
    const info = await res.json().catch(() => ({}))
    const ms = Math.max(1, Math.round(Date.now() - began))
    if (info.app === 'Nexus Domain' && info.ok) {
      note.textContent = `Reached this host in ${ms} ms. It answers for the computer you are sitting at; another device has its own path, which this cannot test. A file or message is only saved when you see its own confirmation.`
    } else {
      note.textContent = `Something answered, but it was not Nexus Domain. Check the address against the black window on the main computer.`
    }
  } catch (error) {
    note.textContent = error?.name === 'TimeoutError'
      ? 'No answer after 8 seconds. Check the black window is still open on the host, that the address starts with http://, and that a VPN is not running here. Whether the network itself allows this is not something the page can tell.'
      : 'This browser cannot reach the host at all. Compare the exact address, then look for the attempt in Logs/connections.txt on the main computer.'
  } finally {
    button.disabled = false
  }
}

const { renderHelp, loadHostLogs, loadHostUploads } = createHelp({ $, S, el, api, fmtClock, whenText, dialog, toast })

// Updates come off this computer's own disk, so this page works with the internet
// turned off. Reading the folder is cheap, so every press reads it again.
async function loadUpdates() {
  renderNav()
  try {
    S.updates = await api('/api/updates')
    renderUpdates()
  } catch (error) {
    $('updates-you').textContent = ''
    $('updates-list').innerHTML = ''
    $('updates-maker').textContent = ''
    const note = $('updates-empty')
    note.classList.remove('hidden')
    note.textContent = `Could not read the Updates folder: ${error.message}`
  }
}

// "1.10" comes after "1.9", which a plain text compare gets the wrong way round.
function isNewer(candidate, current) {
  const left = String(candidate).split('.').map(Number)
  const right = String(current).split('.').map(Number)
  for (let at = 0; at < Math.max(left.length, right.length); at += 1) {
    const diff = (left[at] || 0) - (right[at] || 0)
    if (diff) return diff > 0
  }
  return false
}

function renderUpdates() {
  const data = S.updates
  if (!data) return
  const list = $('updates-list')
  const note = $('updates-empty')
  const packs = data.packs || []

  // The files on disk can be newer than the code still running in this window,
  // which is exactly what happens right after an update pack is unzipped over
  // a host that was left open. Say so instead of reporting the disk number.
  const waiting = data.installed && data.installed !== data.current
  $('updates-you').textContent = waiting
    ? `This window is running version ${data.current}. The files on this computer are ${data.installed} - closing and reopening the black window loads them. Do it when nobody is mid-edit or mid-send. A scratch room starts empty next time, but what it held is kept and can be brought back.`
    : `This computer is running version ${data.current}.`
  $('updates-maker').textContent = data.isRunner
    ? 'You run this domain, so this is the computer that makes the packs. A pack carries the program and the notes about it - nothing else.'
    : 'Your rooms are never inside a pack. The program reads the Domains folder and does not copy it.'

  list.innerHTML = ''
  if (!packs.length) {
    note.classList.remove('hidden')
    note.textContent = data.isRunner
      ? 'Nothing is in the Updates folder on this computer yet. Double-click "Publish update.cmd" beside "Open Nexus Domain" and the first pack appears here.'
      : 'This computer has no pack in its own Updates folder. Whoever runs the domain holds them - ask them to put one in this folder, or take the update from their updates website.'
    return
  }
  note.classList.add('hidden')

  // Both packs for one version sit on the same line: one release, a small one and
  // a big one, not two releases.
  const rows = []
  for (const pack of packs) {
    const row = rows.find((entry) => entry.version === pack.version)
    if (row) {
      row[pack.kind] = pack
      if (pack.when > row.when) row.when = pack.when
      continue
    }
    rows.push({ version: pack.version, when: pack.when, [pack.kind]: pack })
  }

  for (const row of rows) {
    const newer = isNewer(row.version, data.current)
    const same = String(row.version) === String(data.current)
    const links = []
    for (const pack of [row.update, row.full]) {
      if (!pack) continue
      links.push(el('a', {
        class: `pack-get ${pack.kind === 'full' ? 'alt' : ''}`,
        href: `/api/updates/file?name=${encodeURIComponent(pack.file)}`,
        download: pack.file,
      }, [el('b', { text: pack.kind === 'full' ? 'First-time pack' : 'Update pack' }), el('span', { text: fmtBytes(pack.bytes) })]))
    }
    list.append(el('div', { class: `pack ${newer ? 'new' : ''}` }, [
      el('div', { class: 'pack-line' }, [
        el('b', { class: 'pack-ver', text: `Version ${row.version}` }),
        el('span', {
          class: `tag ${newer ? 'warn' : ''}`,
          text: newer ? 'newer than this computer' : same ? 'the version you are on' : 'older',
        }),
        el('span', { class: 'muted pack-when', text: `packed ${fmtWhen(row.when)}` }),
      ]),
      el('div', { class: 'pack-getters' }, links),
    ]))
  }
}

function showView(name) {
  S.view = name
  S.missed = name === 'messages' ? S.missed : 0
  $('view-rooms').classList.toggle('hidden', name !== 'rooms')
  $('view-files').classList.toggle('hidden', name !== 'files')
  $('view-messages').classList.toggle('hidden', name !== 'messages')
  $('view-updates').classList.toggle('hidden', name !== 'updates')
  $('view-help').classList.toggle('hidden', name !== 'help')
  $('app').dataset.view = name
  if (name === 'help') {
    const host = Boolean(S.server?.isHost)
    $('host-logs').classList.toggle('hidden', !host)
    $('host-uploads').classList.toggle('hidden', !host)
    $('backup-wrap').classList.toggle('hidden', !host)
    $('trash-card').classList.toggle('hidden', !host)
    $('sessions-card').classList.toggle('hidden', !host)
    if (host) {
      renderBackupNote()
      loadBackups()
      renderTrash()
      renderSessions()
      loadHostUploads()
    }
    if (host && !S.hostLogs) loadHostLogs()
  }
  if (name === 'updates') { loadUpdates(); return }
  if (name !== 'messages') {
    renderNav()
    return
  }
  clearAttention()
  const fresh = unseenMessages()
  S.missed = fresh.length
  S.missedId = fresh[0]?.id || 0
  askNotify()
  renderNav()
  renderMessages()
  $('msg-input').focus()
}

$('msg-form').addEventListener('submit', (event) => { event.preventDefault(); sendMessage() })
$('msg-mode-chat').addEventListener('click', () => { S.msgMode = 'chat'; renderMessages() })
$('msg-mode-announce').addEventListener('click', () => { S.msgMode = 'announce'; renderMessages(); $('msg-input').focus() })
$('msg-mode-dm').addEventListener('click', async () => {
  if (S.msgMode === 'dm') { S.msgMode = 'chat'; return renderMessages() }
  const others = S.users.filter((user) => user.name !== S.who.name)
  if (!others.length) return toast('Nobody else has joined this domain yet')
  const choice = await dialog({
    title: 'Write to just one person',
    message: 'It stays out of the room, out of the activity list, and out of reach of the person who runs it.',
    buttons: [...others.slice(0, 8).map((user) => ({ label: user.name, value: user.name })), cancel],
  })
  if (!choice) return
  await openDm(choice)
})
$('msg-file').addEventListener('click', () => { if (S.dmWith) $('dm-file-input').click() })
$('dm-file-input').addEventListener('change', async (event) => {
  const files = Array.from(event.target.files || [])
  event.target.value = ''
  await sendDmFiles(files)
})
$('msg-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    $('msg-form').requestSubmit()
  }
})

$('btn-domains').addEventListener('click', showDomains)
$('btn-help').addEventListener('click', () => showView('help'))

async function renderTrash() {
  const box = $('trash-list')
  if (!box) return
  try {
    const data = await api('/api/trash')
    const rows = (data && data.rows) || []
    box.replaceChildren()
    if (!rows.length) {
      box.append(el('p', { class: 'muted small', text: 'Nothing waiting. A file you delete stays here for two weeks before it goes for good.' }))
      return
    }
    for (const row of rows) {
      const line = el('div', { class: 'listrow small' })
      line.append(el('span', { text: row.name }))
      line.append(el('span', { class: 'muted', text: `${row.label} / ${row.room} - removed by ${row.removedBy || 'somebody'} - ${whenText(row.removedAt)}` }))
      line.append(el('button', {
        class: 'ghost tiny',
        text: 'Bring back',
        onclick: async () => {
          try {
            await api('/api/trash/restore', { method: 'POST', body: { domain: row.domain, room: row.room, key: row.key } })
            toast('Brought back into its room')
            renderTrash()
          } catch (error) {
            toast(error.message || 'That file could not come back')
          }
        },
      }))
      box.append(line)
    }
  } catch {
    box.replaceChildren(el('p', { class: 'muted small', text: 'The recently removed list could not be read.' }))
  }
}

async function renderSessions() {
  const box = $('sessions-list')
  if (!box) return
  try {
    const data = await api('/api/sessions')
    const rows = ((data && data.rows) || []).filter((row) => !row.ended)
    box.replaceChildren()
    if (!rows.length) {
      box.append(el('p', { class: 'muted small', text: 'No device holds a key right now.' }))
      return
    }
    for (const row of rows) {
      const line = el('div', { class: 'listrow small' })
      line.append(el('span', { text: `${row.name} on ${row.pc}` }))
      line.append(el('span', { class: 'muted', text: `last seen ${whenText(row.lastSeen)}` }))
      line.append(el('button', {
        class: 'danger',
        text: 'End',
        onclick: async () => {
          try {
            await api('/api/sessions/end', { method: 'POST', body: { id: row.id } })
            toast('That device must sign in again with the code')
            renderSessions()
          } catch (error) {
            toast(error.message || 'That device could not be ended')
          }
        },
      }))
      box.append(line)
    }
  } catch {
    box.replaceChildren(el('p', { class: 'muted small', text: 'The device list could not be read.' }))
  }
}

function statusDetails() {
  const where = S.server && S.server.address ? `talking to ${S.server.address}` : 'not connected yet'
  toast(`${S.liveText || 'Connecting...'} - this page is ${where}. The black window on the main computer must stay open.`)
}
$('status').addEventListener('click', statusDetails)
$('status').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); statusDetails() }
})

function beepMode() {
  const value = localStorage.getItem('nexus-beep')
  if (value === 'off') return 'off'
  if (value === 'dm') return 'dm'
  return 'all'
}
function refreshBeepLabel() {
  const label = { all: 'All', dm: 'Direct only', off: 'Off' }[beepMode()]
  $('btn-beep').textContent = `Message sound: ${label}`
}
$('btn-beep').addEventListener('click', () => {
  const order = ['all', 'dm', 'off']
  const next = order[(order.indexOf(beepMode()) + 1) % order.length]
  localStorage.setItem('nexus-beep', next)
  refreshBeepLabel()
  if (next !== 'off') buzz()
})
refreshBeepLabel()
$('msg-input').addEventListener('input', saveDraft)

// Installable as an app where the browser allows it (https - the online-mode
// link - or localhost). Plain-http on the LAN cannot host service workers, so
// there is simply nothing to register and nothing to report.
if ('serviceWorker' in navigator
    && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  navigator.serviceWorker.register('sw.js').catch(() => {})
}

if ('Notification' in window && Notification.permission === 'default') {
  const ask = () => {
    Notification.requestPermission().catch(() => {})
    document.removeEventListener('click', ask)
  }
  document.addEventListener('click', ask, { once: true })
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && S.view === 'messages') clearAttention()
})
$('search').addEventListener('input', (event) => { S.query = event.target.value; renderFiles() })

// Search every room in this domain for files and messages matching the text.
let searchTimer = null
$('global-search').addEventListener('input', (event) => {
  const q = String(event.target.value || '').trim()
  clearTimeout(searchTimer)
  const box = $('search-results')
  if (q.length < 2) { box.classList.add('hidden'); box.innerHTML = ''; return }
  searchTimer = setTimeout(async () => {
    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`)
      if (!res.ok) { box.classList.add('hidden'); return }
      const data = await res.json()
      renderSearchResults(data, q)
    } catch { box.classList.add('hidden') }
  }, 250)
})

function renderSearchResults(data, q) {
  const box = $('search-results')
  const files = data.files || []
  const messages = data.messages || []
  if (!files.length && !messages.length) {
    box.innerHTML = ''
    box.append(el('p', { class: 'muted', text: 'Nothing matched.' }))
    box.classList.remove('hidden')
    return
  }
  box.innerHTML = ''
  // Group by room.
  const rooms = new Map()
  for (const f of files) {
    if (!rooms.has(f.slug)) rooms.set(f.slug, { name: f.room, files: [], messages: [] })
    rooms.get(f.slug).files.push(f)
  }
  for (const m of messages) {
    if (!rooms.has(m.slug)) rooms.set(m.slug, { name: m.room, files: [], messages: [] })
    rooms.get(m.slug).messages.push(m)
  }
  for (const [slug, room] of rooms) {
    const head = el('h3', { text: room.name })
    box.append(head)
    for (const f of room.files) {
      const link = el('a', { class: 'file', href: `/api/file?key=${encodeURIComponent(f.key)}&room=${encodeURIComponent(slug)}&open=1&code=${encodeURIComponent(S.code || '')}` }, [
        el('span', { class: 'name', text: f.name }),
      ])
      box.append(link)
      if (f.snippet) box.append(el('p', { class: 'muted small', text: f.snippet }))
    }
    for (const m of room.messages) {
      const line = el('p', { class: 'muted', text: `${m.by}: ${m.text}` })
      box.append(line)
    }
  }
  box.classList.remove('hidden')
}

$('btn-who').addEventListener('click', async () => {
  const answer = await dialog({
    title: 'Who is using this computer?',
    message: 'Names are how everyone tracks who changed what. This only changes it here, on this computer.',
    input: { value: S.who.name },
    buttons: [{ label: 'Switch', primary: true }, cancel],
  })
  const name = String(answer || '').trim()
  if (!name || name === S.who.name) return
  localStorage.setItem(LS.user, name)
  S.who.name = name
  const res = await fetch('/api/join', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-nexus-code': localStorage.getItem(LS.code) || '' },
    body: JSON.stringify({ code: localStorage.getItem(LS.code), name, pc: S.who.pc }),
    credentials: 'same-origin',
    signal: AbortSignal.timeout(8000),
  }).catch(() => null)
  if (!res || !res.ok) return toast('Could not register that name')
  await refresh()
  toast(`You are now known as ${name}`)
})

$('btn-copy-address').addEventListener('click', async () => {
  const text = $('help-address').textContent
  try {
    await navigator.clipboard.writeText(text)
    toast('Address copied - paste it into the other computer\'s browser')
  } catch {
    toast(`Type this on the other computer: ${text}`)
  }
})

$('btn-copy-name').addEventListener('click', async () => {
  const text = $('help-name').textContent
  try {
    await navigator.clipboard.writeText(text)
    toast('Name address copied - paste it into the other computer\'s browser')
  } catch {
    toast(`Type this on the other computer: ${text}`)
  }
})

$('btn-room-zip').addEventListener('click', () => {
  if (!S.slug) return toast('Open a room first - the room list has nothing to download')
  const link = document.createElement('a')
  link.href = `/api/room/zip?room=${encodeURIComponent(S.slug)}`
  link.rel = 'noopener'
  document.body.append(link)
  link.click()
  link.remove()
})

$('btn-backup').addEventListener('click', () => {
  const note = $('backup-note')
  note.textContent = 'Building the archive - your browser saves it as a zip. Nothing leaves this computer.'
  const link = document.createElement('a')
  link.href = '/api/backup'
  link.rel = 'noopener'
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => { note.textContent = 'The download should have started. If it did not, your browser may have asked you to allow it.' }, 2500)
})

$('btn-backup-copy').addEventListener('click', async () => {
  const note = $('backup-note')
  note.textContent = 'Building and copying the backup...'
  try {
    const res = await fetch('/api/backup/copy', { method: 'POST', headers: { 'x-nexus-code': S.code || '' } })
    const data = await res.json()
    if (!res.ok) { note.textContent = data.error || 'Could not copy the backup.'; return }
    const where = data.service ? `${data.service} folder` : 'the set folder'
    note.textContent = `Copied ${data.file} to the ${where} at ${data.folder}.`
  } catch { note.textContent = 'Could not copy the backup.' }
})

$('btn-update-check').addEventListener('click', async () => {
  const note = $('backup-note')
  note.textContent = 'Checking for updates...'
  try {
    const res = await fetch('/api/update-check')
    const data = await res.json()
    if (!data.latest || data.latest === data.current) {
      note.textContent = `You are up to date (${data.current}).`
      return
    }
    note.textContent = `Update ${data.latest} is available. Starting the update...`
    const applyRes = await fetch('/api/update/apply', { method: 'POST', headers: { 'x-nexus-code': S.code || '' } })
    const apply = await applyRes.json()
    if (applyRes.ok) {
      note.textContent = `Applying ${apply.pack}. This server stops now. The update window finishes the work - start Nexus Domain again when it says Done.`
      return
    }
    note.textContent = apply.error || 'Could not apply the update automatically.'
    if (data.updateUrl) window.open(data.updateUrl, '_blank', 'noopener')
  } catch { note.textContent = 'Could not check for updates.' }
})

async function loadBackups() {
  if (!S.server?.isHost) return
  const wrap = $('backup-list-wrap')
  const list = $('backup-list')
  if (!wrap || !list) return
  try {
    const data = await api('/api/backups')
    const files = data.files || []
    if (!files.length) { wrap.classList.add('hidden'); return }
    wrap.classList.remove('hidden')
    list.innerHTML = ''
    const select = $('restore-select')
    if (select) select.innerHTML = ''
    files.forEach((f) => {
      const li = document.createElement('li')
      const a = document.createElement('a')
      a.href = `/api/backups/file?name=${encodeURIComponent(f.name)}`
      a.textContent = `${f.name} (${Math.round(f.size / 1024)} KB)`
      a.rel = 'noopener'
      li.append(a)
      list.append(li)
      if (select) {
        const opt = document.createElement('option')
        opt.value = f.name
        opt.textContent = f.name
        select.append(opt)
      }
    })
  } catch {
    wrap.classList.add('hidden')
  }
}

const restoreBtn = $('btn-restore-backup')
if (restoreBtn) {
  restoreBtn.addEventListener('click', async () => {
    const select = $('restore-select')
    const note = $('restore-note')
    const name = select ? select.value : ''
    if (!name) { if (note) note.textContent = 'Pick a backup first.'; return }
    if (!confirm('Restore this backup? Your current data is kept as a separate folder. You must restart Nexus Domain afterwards.')) return
    if (note) note.textContent = 'Restoring...'
    try {
      const res = await api('/api/restore-backup', { method: 'POST', body: { name } })
      if (note) note.textContent = (res.message || 'Done.') + ' Kept old data in ' + (res.kept || 'a backup folder') + '.'
    } catch (e) {
      if (note) note.textContent = 'Restore failed: ' + (e.message || e)
    }
  })
}

$('gate-check').addEventListener('click', () => checkConnection('gate-check-result', 'gate-check'))
$('help-check').addEventListener('click', () => checkConnection('help-check-result', 'help-check'))
$('help-reconnect').addEventListener('click', async () => {
  const button = $('help-reconnect')
  button.disabled = true
  $('help-check-result').textContent = 'Retrying the live channel - the line above shows when it is linked again.'
  await connectStream().catch(() => {})
  setTimeout(() => { button.disabled = false }, 1500)
})

window.addEventListener('online', () => { if (localStorage.getItem(LS.code)) connectStream() })
window.addEventListener('offline', () => { stopStream(); setDot('off', 'Offline - showing the last copy') })

/* ---------------- rooms ---------------- */

async function newRoom() {
  const answer = await dialog({
    title: 'New room',
    message: 'Name it after the project, e.g. "Album Launch" or "Client - Bright Cafe".',
    input: { value: '', placeholder: 'Room name' },
    buttons: [{ label: 'Next', primary: true }, cancel],
  })
  const name = String(answer || '').trim()
  if (!name) return
  const kind = await dialog({
    title: `Should "${name}" keep its files?`,
    message: 'Permanent rooms are for long projects. A scratch room starts empty the next time the main computer starts Nexus Domain; what it held is kept in Cleared scratch and can be brought back.',
    buttons: [
      { label: 'Permanent - keep everything', value: true, primary: true },
      { label: 'Scratch - start empty after a restart', value: false, class: 'ghost' },
      cancel,
    ],
  })
  if (kind === null) return
  const data = await api('/api/rooms', { method: 'POST', body: { name, permanent: kind } })
  S.slug = data.room.slug
  S.filter = 'All'
  S.query = ''
  localStorage.setItem(LS.room, S.slug)
  showView('files')
  await refresh()
  toast(kind ? `Room "${data.room.name}" is open for the project` : `Scratch room "${data.room.name}" ready`)
}

async function retireRoom() {
  if (!S.slug) return toast('Open a room first')
  const room = currentRoom()
  const confirmed = await dialog({
    title: `Retire "${room.name}"?`,
    message: 'The whole room - files and history - moves to the Retired rooms folder beside the program. Nothing is deleted, and you can copy anything back out of it. To shut a room on your screen only, use Close this room.',
    buttons: [{ label: 'Retire it', value: true, class: 'danger' }, cancel],
  })
  if (!confirmed) return
  await api('/api/rooms/retire', { method: 'POST', body: { slug: S.slug } })
  S.slug = 'Shared'
  S.filter = 'All'
  showView('files')
  await refresh()
  toast('Room retired to the Retired rooms folder')
}

$('btn-room-new').addEventListener('click', newRoom)
$('btn-pick-new').addEventListener('click', newRoom)
$('btn-room-close').addEventListener('click', closeRoom)
$('btn-room-retire').addEventListener('click', retireRoom)

/* ---------------- upload ---------------- */

function download(key) {
  const link = el('a', { href: `/api/file?key=${encodeURIComponent(key)}&room=${encodeURIComponent(S.slug)}`, download: '' })
  document.body.append(link)
  link.click()
  link.remove()
}

async function shareFile(file) {
  try {
    const res = await fetch('/api/share', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-nexus-code': S.code || '' },
      body: JSON.stringify({ key: file.key, expiresIn: 86400 }),
    })
    if (!res.ok) { toast('Could not make a link'); return }
    const data = await res.json()
    const full = `${location.origin}${data.url}`
    try {
      await navigator.clipboard.writeText(full)
      toast('Link copied - it expires in 24 hours')
    } catch {
      window.prompt('Copy this link', full)
    }
  } catch {
    toast('Could not make a link')
  }
}

function uploadRow(name, tray = $('uploads')) {
  const bar = el('i')
  const percent = el('span', { class: 'muted', text: '0%' })
  const speed = el('span', { class: 'muted small', text: '' })
  const status = el('div', { class: 'muted small' })
  const cancel = { stop: false }
  let xhr = null
  const stop = el('button', { class: 'ghost small', type: 'button', text: 'Stop', onclick: () => { cancel.stop = true; xhr?.abort() } })
  const row = el('div', { class: 'upload-row' }, [
    el('div', { class: 'grow' }, [el('div', { text: name }), el('div', { class: 'bar' }, [bar]), status]),
    el('div', { class: 'upload-meta' }, [percent, speed]),
    stop,
  ])
  tray.append(row)
  const startedAt = Date.now()
  return {
    row,
    cancel,
    attach: (value) => { xhr = value },
    note: (text) => { status.textContent = text || '' },
    show: (received, total) => {
      const pct = total ? Math.round((received / total) * 100) : 100
      bar.style.width = `${pct}%`
      percent.textContent = `${pct}%`
      const elapsed = (Date.now() - startedAt) / 1000
      if (received > 0 && total > 0 && elapsed >= 0.5) {
        const bps = received / elapsed
        const remaining = total - received
        const eta = remaining / bps
        speed.textContent = `${fmtBytes(Math.round(bps))}/s · ${fmtTime(eta)} left`
      } else {
        speed.textContent = ''
      }
    },
  }
}

function fmtTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return ''
  if (seconds < 60) return `${Math.ceil(seconds)}s`
  const mins = Math.floor(seconds / 60)
  const secs = Math.ceil(seconds % 60)
  return `${mins}m ${secs}s`
}

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function putChunk({ id, room, dm, offset, piece, ui }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    ui.attach(xhr)
    const route = dm ? '/api/dm/file/chunk' : '/api/upload/chunk'
    const scope = dm ? `with=${encodeURIComponent(dm)}` : `room=${encodeURIComponent(room)}`
    xhr.open('PUT', `${route}?${scope}&id=${encodeURIComponent(id)}&offset=${offset}`)
    xhr.setRequestHeader('x-nexus-code', localStorage.getItem(LS.code) || '')
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    xhr.timeout = 120_000
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) ui.show(offset + event.loaded, offset + piece.size)
    }
    xhr.onload = () => {
      let body = {}
      try { body = JSON.parse(xhr.responseText || '{}') } catch {}
      resolve({ status: xhr.status, body })
    }
    xhr.onerror = () => reject(new Error('The connection dropped'))
    xhr.ontimeout = () => reject(new Error('The host did not answer in time'))
    xhr.onabort = () => reject(new Error('stopped'))
    xhr.send(piece)
  })
}

// The file goes in pieces. Each piece is saved on the host before the next one
// starts, so a Wi-Fi drop only costs the piece in flight, and the same file can
// pick up where it stopped - even after this page or the host has been closed.
async function sendInPieces(file, { room, key, name, baseRev, resumeKey, ui, dm }) {
  let chunkSize = 4 * 1024 * 1024
  let started = null
  let received = 0
  const startRoute = dm ? '/api/dm/file/start' : '/api/upload/start'
  const finishRoute = dm ? '/api/dm/file/finish' : '/api/upload/finish'
  const startBody = (resume) => (dm
    ? { to: dm, name, size: file.size, resume }
    : { room, key, name, baseRev, size: file.size, resume })
  for (let attempt = 1; ; attempt += 1) {
    try {
      started = await api(startRoute, {
        method: 'POST',
        body: startBody(resumeKey ? localStorage.getItem(resumeKey) || '' : ''),
      })
      break
    } catch (error) {
      if (!error.fatal && attempt < 5 && !ui.cancel.stop) {
        ui.note(`Waiting for the host... trying again in a moment (${attempt})`)
        await pause(1500 * attempt)
        continue
      }
      throw error
    }
  }
  chunkSize = started.chunk || chunkSize
  received = started.received || 0
  if (resumeKey) localStorage.setItem(resumeKey, started.id)
  const sync = () => api(startRoute, { method: 'POST', body: startBody(started.id) })
    .then((data) => { received = data.received || 0 })
    .catch(() => {})
  ui.show(received, file.size)

  while (received < file.size) {
    if (ui.cancel.stop) return null
    const offset = received
    const piece = file.slice(offset, offset + chunkSize)
    ui.show(offset, file.size)
    let answer
    try {
      answer = await putChunk({ id: started.id, room, dm, offset, piece, ui })
    } catch (error) {
      answer = { status: 0, body: {}, error: error.message }
    }
    if (ui.cancel.stop) return null
    if (answer.status === 200) {
      received = answer.body.received ?? offset + piece.size
      ui.note('')
      ui.show(received, file.size)
      continue
    }
    if (answer.status === 409 && Number.isFinite(answer.body.received)) {
      // Another copy of this piece got through; carry on from wherever the host is.
      received = answer.body.received
      ui.show(received, file.size)
      continue
    }
    if (answer.status === 404) {
      if (resumeKey) localStorage.removeItem(resumeKey)
      return 'restart'
    }
    if (answer.status === 400 || answer.status === 401 || answer.status === 413) {
      throw Object.assign(new Error(answer.body.error || `Problem (${answer.status})`), { fatal: true })
    }
    ui.note(`${answer.error || answer.body.error || 'The host did not answer'} - trying again`)
    await pause(2000)
    await sync()
  }
  ui.show(file.size, file.size)
  ui.note('Finishing...')
  for (let tries = 0; tries < 5; tries += 1) {
    try {
      const result = await api(finishRoute, { method: 'POST', body: dm ? { to: dm, id: started.id } : { room, id: started.id } })
      if (resumeKey) localStorage.removeItem(resumeKey)
      return result
    } catch (error) {
      if (tries === 4) throw error
      ui.note('The host did not confirm the file - trying again')
      await pause(2000)
    }
  }
  throw new Error('The host did not confirm the file')
}

// A browser saves a second download of the same name as "report (1).docx".
// That is nearly always someone's edited copy, not a new document.
function editedCopyOf(name) {
  const match = /^(.*) \((\d+)\)(\.[^.]+)$/i.exec(name)
  if (!match) return null
  const plain = `${match[1]}${match[3]}`.toLowerCase()
  return S.files.find((entry) => entry.name.toLowerCase() === plain) || null
}

async function uploadFile(file) {
  const exact = S.files.find((entry) => entry.name === file.name && entry.category === categoryOf(file.name))
  let target = exact
  if (!exact) {
    const guess = editedCopyOf(file.name)
    if (guess) {
      const answer = await dialog({
        title: 'Is this a changed copy?',
        message: `"${file.name}" looks like "${guess.name}" edited and saved under a new name.`,
        steps: [
          `Update it - "${guess.name}" becomes the copy everyone uses, and the current one stays in its History.`,
          'Keep as new - this arrives as its own file next to the other one.',
        ],
        buttons: [
          { label: `Update ${guess.name}`, primary: true, value: 'update' },
          { label: 'Keep as a new file', value: 'new' },
          cancel,
        ],
      })
      if (answer === null) return
      target = answer === 'update' ? guess : null
    }
  }

  const label = target ? target.name : file.name
  const room = S.slug
  const resumeKey = `nd_up_${S.code || localStorage.getItem(LS.code)}_${room}_${target ? target.key : file.name}_${file.size}_${file.lastModified}`
  const ui = uploadRow(label)
  const body = { room, key: target ? target.key : '', name: file.name, baseRev: target ? target.rev : null, resumeKey, ui }
  try {
    let info = await sendInPieces(file, body)
    if (info === 'restart') info = await sendInPieces(file, body)
    if (info === null) {
      toast(`${label} stopped. What arrived is kept - send the same file again to continue from there.`)
      return
    }
    if (info === 'restart') throw new Error('The host lost the pieces of that file')
    if (info.conflict) toast(`${label} had already changed - the earlier copy is safe in History`)
    else if (info.unchanged) toast(`${label} was already the same here`)
    else if (target) toast(`${label} is now rev ${info.rev} - the copy before it is in History`)
    else toast(`${file.name} is now in this room`)
  } catch (error) {
    toast(error.fatal ? `${label} failed: ${error.message}` : `${label} stopped: ${error.message}. What arrived is kept - send the same file again to continue.`)
  } finally {
    ui.row.remove()
  }
}

async function sendFiles(list) {
  if (!S.slug) {
    showView('rooms')
    toast('No room is open here - pick one, then send the file again')
    return
  }
  for (const file of Array.from(list)) await uploadFile(file)
  await refresh()
}

$('btn-upload').addEventListener('click', () => $('file-input').click())
$('file-input').addEventListener('change', async (event) => {
  await sendFiles(event.target.files)
  event.target.value = ''
})

const drop = $('drop')
window.addEventListener('dragover', (event) => { event.preventDefault(); drop.classList.add('hot') })
window.addEventListener('dragleave', (event) => { if (!event.relatedTarget) drop.classList.remove('hot') })

// A dropped folder holds files inside it, sometimes several layers deep. Read
// them out so a folder drop behaves like dropping every file it contains.
async function collectDroppedFiles(dataTransfer) {
  const out = []
  const items = dataTransfer?.items
  if (items && items.length && typeof items[0]?.webkitGetAsEntry === 'function') {
    const entries = Array.from(items).map((item) => item.webkitGetAsEntry()).filter(Boolean)
    await Promise.all(entries.map((entry) => walkEntry(entry, out)))
    return out
  }
  return Array.from(dataTransfer?.files || [])
}

function walkEntry(entry, out) {
  return new Promise((resolve) => {
    if (!entry) return resolve()
    if (entry.isFile) {
      entry.file((file) => { out.push(file); resolve() }, () => resolve())
      return
    }
    if (entry.isDirectory) {
      const reader = entry.createReader()
      const readBatch = () => {
        reader.readEntries(async (entries) => {
          if (!entries || !entries.length) return resolve()
          await Promise.all(entries.map((child) => walkEntry(child, out)))
          readBatch()
        }, () => resolve())
      }
      readBatch()
      return
    }
    resolve()
  })
}

window.addEventListener('drop', async (event) => {
  event.preventDefault()
  drop.classList.remove('hot')
  const files = await collectDroppedFiles(event.dataTransfer)
  if (files.length) await sendFiles(files)
})

function editorFor(name) {
  return EDITOR_FOR[extOf(name)] || ''
}

const PREVIEWABLE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'pdf', 'mp4', 'webm', 'mov', 'mp3', 'wav', 'ogg', 'txt', 'md', 'markdown', 'csv'])

function previewable(name) {
  return PREVIEWABLE_EXT.has(extOf(name).toLowerCase())
}

function fileUrl(file) {
  return `/api/file?key=${encodeURIComponent(file.key)}&room=${encodeURIComponent(S.slug)}&open=1&code=${encodeURIComponent(S.code || '')}`
}

function openPreview(file) {
  const ext = extOf(file.name).toLowerCase()
  const overlay = el('div', { class: 'preview-overlay' })
  const close = () => { document.removeEventListener('keydown', onKey); overlay.remove() }
  const onKey = (event) => { if (event.key === 'Escape') close() }
  document.addEventListener('keydown', onKey)
  const box = el('div', { class: 'preview-box' })
  const head = el('div', { class: 'preview-head' }, [
    el('strong', { text: file.name }),
    el('button', { class: 'ghost', text: 'Close', onclick: close }),
  ])
  box.append(head)
  const body = el('div', { class: 'preview-body' })
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(ext)) {
    body.append(el('img', { src: fileUrl(file), alt: file.name }))
  } else if (ext === 'pdf') {
    body.append(el('iframe', { src: fileUrl(file) }))
  } else if (['mp4', 'webm', 'mov'].includes(ext)) {
    body.append(el('video', { src: fileUrl(file), controls: true }))
  } else if (['mp3', 'wav', 'ogg'].includes(ext)) {
    body.append(el('audio', { src: fileUrl(file), controls: true }))
  } else {
    const pre = el('pre', { class: 'preview-text', text: 'Loading...' })
    body.append(pre)
    fetch(fileUrl(file), { credentials: 'same-origin', headers: { Range: 'bytes=0-19999' } })
      .then((res) => res.text())
      .then((text) => { pre.textContent = text.slice(0, 20000) })
      .catch(() => { pre.textContent = 'Could not load the file.' })
  }
  box.append(body)
  overlay.append(box)
  overlay.addEventListener('click', (event) => { if (event.target === overlay) close() })
  document.body.append(overlay)
}

async function editInApp(file) {
  const app = editorFor(file.name) || 'the program that opens it'
  download(file.key)
  await api('/api/open', { method: 'POST', body: { key: file.key, app } })
  await refresh()
  const answer = await dialog({
    title: `Change "${file.name}" in ${app}`,
    message: 'The copy has gone to your Downloads folder under exactly this name:',
    steps: [
      `Open it from the download at the top of your browser - or press Ctrl+J and click it - and ${app} starts with the file.`,
      `Make your changes, then press Save. Stay away from Save As and do not rename it: it must remain "${file.name}".`,
      'If your browser called it "name (1).docx" instead, drop that file on this page anyway - Nexus Domain asks whether it is the changed copy of this one.',
      'Send it back with the button below, or drop it anywhere on this page. It becomes the copy everyone uses, and this one stays in History.',
    ],
    buttons: [
      { label: 'Send my changed copy', primary: true, value: 'send' },
      { label: 'I will do it later', class: 'ghost', value: 'later' },
    ],
  })
  if (answer === 'send') $('file-input').click()
}

async function giveBack(file) {
  await api('/api/open', { method: 'POST', body: { key: file.key, cancel: true, app: file.outForEdit?.app || '' } })
  await refresh()
  toast(`${file.name} is not held by anyone now`)
}

/* ---------------- file actions ---------------- */

async function renameFile(file) {
  const answer = await dialog({
    title: `Rename ${file.name}`,
    message: 'Everyone connected sees the new name right away.',
    input: { value: file.name },
    buttons: [{ label: 'Rename', primary: true }, cancel],
  })
  const name = String(answer || '').trim()
  if (!name || name === file.name) return
  await api('/api/move', { method: 'POST', body: { key: file.key, category: file.category, name } })
  await refresh()
  toast('Renamed everywhere')
}

async function moveFile(file) {
  const choices = CATS.slice(1).filter((cat) => cat !== file.category)
  const buttons = choices.map((cat) => ({ label: cat, value: cat }))
  buttons.push(cancel)
  const category = await dialog({ title: `Move ${file.name}`, message: 'Which shelf should it sit on?', buttons })
  if (!category) return
  await api('/api/move', { method: 'POST', body: { key: file.key, category, name: file.name } })
  await refresh()
  toast(`Moved to ${category}`)
}

async function deleteFile(file) {
  const confirmed = await dialog({
    title: `Remove ${file.name}?`,
    message: 'It disappears from every computer, but a copy stays in this file\'s History so you can bring it back.',
    buttons: [{ label: 'Remove', class: 'danger', value: true }, cancel],
  })
  if (!confirmed) return
  await api('/api/delete', { method: 'POST', body: { key: file.key } })
  await refresh()
  toast('Removed - the copy is still in History')
}

function closeDrawer() {
  $('drawer').classList.add('hidden')
  $('drawer-body').innerHTML = ''
}
$('drawer-close').addEventListener('click', closeDrawer)

async function openDrawer(file) {
  $('drawer-title').textContent = file.name
  const body = $('drawer-body')
  body.innerHTML = ''
  body.append(el('p', { class: 'muted', text: `${currentRoom().name} · ${file.category} · ${fmtBytes(file.size)} · rev ${file.rev}` }))
  body.append(el('div', { class: 'current-line' }, [
    el('div', { class: 'who' }, [avatar(file.updatedBy), el('strong', { text: file.updatedBy }), el('span', { class: 'muted', text: file.updatedPc ? `on ${file.updatedPc}` : '' })]),
    el('div', { class: 'muted', text: fmtClock(file.updatedAt) }),
  ]))
  const data = await api(`/api/versions?key=${encodeURIComponent(file.key)}`)
  body.append(el('h2', { text: 'Saved copies' }))
  if (!data.versions.length) {
    body.append(el('p', { class: 'muted', text: 'No earlier copies yet. They appear as soon as someone sends a newer version of this file.' }))
    $('drawer').classList.remove('hidden')
    return
  }
  const list = el('ul', { class: 'versions' })
  for (const version of data.versions) {
    list.append(el('li', {}, [
      el('div', { class: 'v-top' }, [el('strong', { text: `rev ${version.rev}` }), el('span', { class: 'muted', text: fmtBytes(version.size) })]),
      el('div', { class: 'v-who' }, [avatar(version.by), el('span', { text: `${version.by} · ${fmtClock(version.at)}` })]),
      el('div', { class: 'row' }, [
        el('button', { class: 'ghost', text: 'Download this copy', onclick: () => {
          const link = el('a', { href: `/api/version?room=${encodeURIComponent(S.slug)}&key=${encodeURIComponent(file.key)}&id=${encodeURIComponent(version.id)}`, download: '' })
          document.body.append(link)
          link.click()
          link.remove()
        } }),
        el('button', { text: 'Make this current', onclick: async () => {
          const confirmed = await dialog({
            title: `Go back to rev ${version.rev}?`,
            message: `That copy was sent by ${version.by} on ${fmtClock(version.at)}. The one you have now is kept in History.`,
            buttons: [{ label: 'Bring it back', primary: true, value: true }, cancel],
          })
          if (!confirmed) return
          await api('/api/restore', { method: 'POST', body: { key: file.key, versionId: version.id } })
          closeDrawer()
          await refresh()
          toast('Brought that copy back')
        } }),
      ]),
    ]))
  }
  body.append(list)
  $('drawer').classList.remove('hidden')
}

async function openConflictView(file) {
  const data = await api(`/api/versions?key=${encodeURIComponent(file.key)}`)
  const versions = data.versions || []
  if (!versions.length) { toast('No earlier copy is saved for this file'); return }
  const saved = versions[0]
  const overlay = el('div', { class: 'preview-overlay' })
  const close = () => { document.removeEventListener('keydown', onKey); overlay.remove() }
  const onKey = (event) => { if (event.key === 'Escape') close() }
  document.addEventListener('keydown', onKey)
  const box = el('div', { class: 'conflict' })
  box.append(el('h2', { text: 'Two copies of this file' }))
  box.append(el('p', { class: 'muted', text: 'Someone saved this file while another copy was also being saved. Pick what to keep. Both copies stay in History.' }))
  const panes = el('div', { class: 'panes' })
  const currentPane = el('div', {}, [
    el('h3', { text: `Current copy - rev ${file.rev}` }),
    el('p', { class: 'muted small', text: `${file.updatedBy} - ${fmtWhen(file.updatedAt)} - ${fmtBytes(file.size)}` }),
  ])
  const savedPane = el('div', {}, [
    el('h3', { text: `Saved copy - rev ${saved.rev}` }),
    el('p', { class: 'muted small', text: `${saved.by} - ${fmtWhen(saved.at)} - ${fmtBytes(saved.size)}` }),
  ])
  const textExt = ['txt', 'md', 'markdown', 'csv', 'json', 'xml', 'html', 'htm', 'css', 'js', 'log'].includes(extOf(file.name).toLowerCase())
  if (textExt) {
    const preA = el('pre', { text: 'Loading...' })
    const preB = el('pre', { text: 'Loading...' })
    currentPane.append(preA)
    savedPane.append(preB)
    fetch(fileUrl(file)).then((r) => r.text()).then((t) => { preA.textContent = t.slice(0, 20000) }).catch(() => { preA.textContent = 'Could not load.' })
    fetch(`/api/version?room=${encodeURIComponent(S.slug)}&key=${encodeURIComponent(file.key)}&id=${encodeURIComponent(saved.id)}`).then((r) => r.text()).then((t) => { preB.textContent = t.slice(0, 20000) }).catch(() => { preB.textContent = 'Could not load.' })
  }
  panes.append(currentPane, savedPane)
  box.append(panes)
  box.append(el('div', { class: 'conflict-actions' }, [
    el('button', { class: 'ghost', text: 'Download current', onclick: () => download(file.key) }),
    el('button', { class: 'ghost', text: 'Download saved copy', onclick: () => {
      const link = el('a', { href: `/api/version?room=${encodeURIComponent(S.slug)}&key=${encodeURIComponent(file.key)}&id=${encodeURIComponent(saved.id)}`, download: '' })
      document.body.append(link)
      link.click()
      link.remove()
    } }),
    el('button', { text: 'Make saved copy current', onclick: async () => {
      const confirmed = await dialog({
        title: `Go back to rev ${saved.rev}?`,
        message: 'That copy was saved earlier. The current copy is kept in History.',
        buttons: [{ label: 'Bring it back', primary: true, value: true }, cancel],
      })
      if (!confirmed) return
      await api('/api/restore', { method: 'POST', body: { key: file.key, versionId: saved.id } })
      close()
      await refresh()
      toast('Brought that copy back')
    } }),
    el('button', { class: 'ghost', text: 'Close', onclick: close }),
  ]))
  overlay.append(box)
  overlay.addEventListener('click', (event) => { if (event.target === overlay) close() })
  document.body.append(overlay)
}

/* ---------------- shared notes ---------------- */

function noteBanner() {
  const bar = el('div', { class: 'banner hidden' }, [el('span', { class: 'grow', text: '' })])
  $('editor').prepend(bar)
  return bar
}

async function openNote(key) {
  const data = await api(`/api/note?key=${encodeURIComponent(key)}`)
  S.note = { key, rev: data.rev, text: data.text, by: data.updatedBy, pc: data.updatedPc, dirty: false, remote: null }
  $('editor-title').value = key.split('/').pop().replace(/\.(md|markdown|txt)$/i, '')
  $('editor-text').value = data.text
  $('editor-status').textContent = `rev ${data.rev} · ${data.updatedBy}`
  $('editor').classList.remove('hidden')
  if (S.remoteBar) S.remoteBar.classList.add('hidden')
  $('editor-text').focus()
}

// Closing the editor must never cost unsaved words: the save is awaited, and
// when it did not land the note stays open until the writer decides. Returns
// true only when the editor is actually closed, so a room switch can abort.
async function closeNote() {
  if (!S.note) return true
  clearTimeout(S.saveTimer)
  const saved = await saveNote()
  if (!saved) {
    // An unresolved conflict already has its own overlay asking the question.
    if (!$('conflict').classList.contains('hidden')) return false
    const answer = await dialog({
      title: 'This note has not saved yet',
      message: 'The last change could not reach the main computer. Keep the note open and try again, or close it and lose what has not saved?',
      buttons: [
        { label: 'Keep it open', primary: true, value: 'keep' },
        { label: 'Close and lose it', class: 'danger', value: 'lose' },
      ],
    })
    if (answer !== 'lose') return false
  }
  $('editor').classList.add('hidden')
  S.note = null
  if (S.remoteBar) S.remoteBar.classList.add('hidden')
  return true
}

// The browser's last line of defence: leaving the page with unsaved note text
// asks first, because after this there is no in-page dialog left to ask.
window.addEventListener('beforeunload', (event) => {
  if (S.note && S.note.dirty) {
    event.preventDefault()
    event.returnValue = ''
  }
})

$('btn-note').addEventListener('click', async () => {
  const answer = await dialog({
    title: 'New shared note',
    message: 'Notes are plain text, so more than one person can write in the same one.',
    input: { value: 'Ideas', placeholder: 'Note name' },
    buttons: [{ label: 'Create', primary: true }, cancel],
  })
  const name = String(answer || '').trim()
  if (!name) return
  const data = await api('/api/note/create', { method: 'POST', body: { name } })
  await refresh()
  await openNote(data.key)
})

function scheduleNoteSave() {
  if (!S.note) return
  S.note.text = $('editor-text').value
  S.note.dirty = true
  $('editor-status').textContent = 'typing...'
  clearTimeout(S.saveTimer)
  S.saveTimer = setTimeout(saveNote, 1300)
  const now = Date.now()
  if (now - S.lastPing > 15000) {
    S.lastPing = now
    api('/api/editing', { method: 'POST', body: { key: S.note.key } }).catch(() => {})
  }
}

$('editor-text').addEventListener('input', scheduleNoteSave)

// Returns true only when the text is safely on the main computer (or there was
// nothing to save). A failed or conflicting save returns false with the editor
// still holding the words, so no caller can close over unsaved text by accident.
async function saveNote() {
  if (!S.note) return true
  if (!S.note.dirty) return true
  const key = S.note.key
  const text = $('editor-text').value
  const rev = S.note.rev
  S.note.text = text
  $('editor-status').textContent = 'sending...'
  const result = await api('/api/note', { method: 'PUT', body: { key, text, baseRev: rev } }).catch((error) => {
    $('editor-status').textContent = 'not saved'
    toast(error.message)
    return null
  })
  if (!result) return false
  if (result.conflictResponse) {
    S.note.remote = { text: result.serverText, by: result.serverBy, at: result.serverAt, rev: result.serverRev }
    showConflict()
    $('editor-status').textContent = 'needs your choice'
    return false
  }
  S.note.rev = result.rev
  S.note.dirty = false
  $('editor-status').textContent = `saved ${new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`
  await refresh()
  return true
}

function showConflict() {
  if (!S.note?.remote) return
  $('conflict-mine').textContent = $('editor-text').value
  $('conflict-theirs').textContent = S.note.remote.text
  $('conflict-theirs-label').textContent = `${S.note.remote.by}'s copy`
  $('conflict').classList.remove('hidden')
}

$('conflict-mine-btn').addEventListener('click', async () => {
  $('conflict').classList.add('hidden')
  const remote = S.note.remote
  S.note = { ...S.note, rev: remote.rev, dirty: true, remote: null }
  await saveNote()
  toast(`Your copy is the live one - ${remote.by}'s is in History`)
})

$('conflict-theirs-btn').addEventListener('click', () => {
  const remote = S.note.remote
  S.note = { ...S.note, text: remote.text, rev: remote.rev, dirty: false, remote: null }
  $('editor-text').value = remote.text
  $('editor-status').textContent = `rev ${remote.rev} · ${remote.by}`
  $('conflict').classList.add('hidden')
  refresh()
})

$('conflict-both-btn').addEventListener('click', async () => {
  const remote = S.note.remote
  const merged = `${remote.text.trimEnd()}\n\n---------- added by ${S.who.name} ----------\n\n${$('editor-text').value.trimStart()}`
  S.note = { ...S.note, text: merged, rev: remote.rev, dirty: true, remote: null }
  $('editor-text').value = merged
  $('conflict').classList.add('hidden')
  await saveNote()
  toast('Both versions kept in one note')
})

$('conflict-cancel').addEventListener('click', () => $('conflict').classList.add('hidden'))

$('editor-close').addEventListener('click', closeNote)

$('editor-title').addEventListener('change', async () => {
  if (!S.note) return
  const name = $('editor-title').value.trim()
  if (!name) return
  const result = await api('/api/move', { method: 'POST', body: { key: S.note.key, category: 'Notes', name: `${name}.md` } })
  S.note.key = result.key
  await refresh()
})

/* ---------------- live updates ---------------- */

// Telling the domain you are here. It also leaves your name in a cookie the live
// channel reads, because a browser's EventSource cannot send a header of its own
// and a direct message has to be pointed at the two people it is between.
async function announcePresence() {
  if (S.presenceRequest) return S.presenceRequest
  const request = fetch('/api/join', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: localStorage.getItem(LS.code),
      name: S.who.name,
      pc: S.who.pc,
      remember: true,
    }),
    credentials: 'same-origin',
    signal: AbortSignal.timeout(8000),
  }).catch(() => null)
  request.finally(() => { if (S.presenceRequest === request) S.presenceRequest = null })
  S.presenceRequest = request
  return request
}

function stopStream() {
  S.streamEpoch += 1
  clearTimeout(S.reconnectTimer)
  S.reconnectTimer = 0
  if (!S.stream) return
  const old = S.stream
  S.stream = null
  old.onopen = null
  old.onmessage = null
  old.onerror = null
  old.close()
}

async function connectStream() {
  stopStream()
  const epoch = S.streamEpoch
  const code = localStorage.getItem(LS.code)
  await announcePresence()
  if (epoch !== S.streamEpoch || localStorage.getItem(LS.code) !== code) return
  S.stream = new EventSource('/api/events')
  S.stream.onopen = async () => {
    if (epoch !== S.streamEpoch) return
    setDot('on', 'Up to date')
    await refresh().catch(() => {})
  }
  S.stream.onerror = () => {
    if (epoch !== S.streamEpoch) return
    setDot('warn', 'Reconnecting...')
    stopStream()
    S.reconnectTimer = setTimeout(connectStream, 4000)
  }
  S.stream.onmessage = async (event) => {
    if (epoch !== S.streamEpoch) return
    let message = {}
    try { message = JSON.parse(event.data) } catch { return }
    if (message.type === 'hello') return
    const posted = message.message || {}

    if (!['hello', 'announce', 'domain-code', 'domain-closed', 'dm'].includes(message.type)
        && posted.by && posted.by !== (S.who && S.who.name)) nudgeAttention()
    if (message.type === 'dm') {
      const mode = beepMode()
      if (mode !== 'off' && posted && posted.to && S.who
          && String(posted.to).toLowerCase() === String(S.who.name).toLowerCase()
          && posted.from !== S.who.name) buzz()
    }

    // An announcement is for every computer in the domain, not just the room you have open.
    if (message.type === 'announce') {
      if (message.room === S.slug) await refresh()
      if (posted.by !== S.who.name) announceAlert(posted, message.roomName || message.room)
      return
    }

    // Domains are not rooms: a code change or a closing affects every computer
    // standing in that domain, whichever room each of them happens to have open.
    if (message.type === 'domain-code') {
      localStorage.setItem(LS.code, message.domain.code)
      S.code = message.domain.code
      toast(`${message.domain.name} has a new access code: ${message.domain.code}`)
      await refresh().catch(() => {})
      return
    }

    if (message.type === 'domain-closed') {
      stopStream()
      localStorage.setItem(LS.code, '')
      localStorage.setItem(LS.domain, '')
      showGate(`${message.domain.name} has been closed on the main computer. Its code no longer opens anything.`)
      return
    }

    // Direct messages only ever reach the two computers they are between.
    if (message.type === 'dm') {
      const other = String(posted.from === S.who.name ? posted.to : posted.from).toLowerCase()
      const open = S.view === 'messages' && S.msgMode === 'dm' && String(S.dmWith || '').toLowerCase() === other
      await refreshThreads()
      if (open) {
        if (!S.dmMessages.some((entry) => entry.id === posted.id)) S.dmMessages.push(posted)
        // Reading it the moment it lands, so it cannot haunt the badge later.
        markDmSeen(other, posted.id)
      }
      renderPeople()
      renderMessages()
      if (posted.from !== S.who.name && !open) {
        chime(false)
        if (posted.file) {
          toast(`${posted.from} sent you a file: ${short(posted.file.name)}`)
          desktopNotify(`${posted.from} sent you a file`, posted.file.name)
        } else {
          toast(`${posted.from} privately: ${short(posted.text)}`)
          desktopNotify(`${posted.from} sent you a direct message`, posted.text)
        }
      }
      return
    }

    if (message.type === 'dm-delete') {
      if (String(S.dmWith || '').toLowerCase() === String(message.with).toLowerCase()) {
        S.dmMessages = S.dmMessages.filter((entry) => entry.id !== Number(message.id))
      }
      await refreshThreads()
      renderPeople()
      renderMessages()
      if (message.by !== S.who.name) toast(`${message.by} deleted one of their messages to you`)
      return
    }

    if (message.type === 'msg-delete') {
      if (message.room === S.slug) await refresh()
      return
    }

    if (message.type === 'brought-back') {
      await refresh().catch(() => {})
      if (message.by !== S.who.name) toast(`${message.by} brought back ${message.files} file${message.files === 1 ? '' : 's'} into ${S.rooms.find((room) => room.slug === message.room)?.name || message.room}`)
      return
    }

    if (message.type === 'msg') {
      if (!S.slug || message.room !== S.slug) return
      await refresh()
      if (posted.by === S.who.name || (S.view === 'messages' && S.msgMode !== 'dm')) return
      chime(false)
      toast(`${posted.by}: ${short(posted.text)}`)
      desktopNotify(`${posted.by} in ${currentRoom().name}`, posted.text)
      return
    }

    if (!S.slug) {
      if (message.type === 'rooms' || message.type === 'people') await refreshClosed()
      return
    }
    if (message.room && message.room !== S.slug) {
      if (message.type === 'rooms') await refresh()
      else await refreshRoomsOnly()
      return
    }
    if (message.type === 'note' && S.note && message.key === S.note.key && message.by !== S.who.name) {
      if (!S.note.dirty) {
        const data = await api(`/api/note?key=${encodeURIComponent(message.key)}`)
        S.note = { ...S.note, text: data.text, rev: data.rev, by: data.updatedBy, pc: data.updatedPc }
        $('editor-text').value = data.text
        $('editor-status').textContent = `rev ${data.rev} · ${data.updatedBy}`
      } else {
        showRemoteBanner(message)
      }
    }
    await refresh()
    if (message.by && message.by !== S.who.name) {
      const label = (message.key || '').split('/').pop()
      if (message.type === 'open') {
        toast(message.cancel ? `${message.by} gave ${label} back` : `${message.by} opened ${label} in ${message.app}`)
      } else {
        toast(label ? `${message.by}: ${label}` : `${message.by} joined`)
      }
    }
  }
}

async function refreshRoomsOnly() {
  try {
    const data = await api('/api/rooms')
    S.rooms = data.rooms
    renderRooms()
  } catch {}
}

function showRemoteBanner(message) {
  if (!S.remoteBar) S.remoteBar = noteBanner()
  const bar = S.remoteBar
  bar.textContent = ''
  bar.append(
    el('span', { class: 'grow', text: `${message.by} just saved this note while you were typing.` }),
    el('button', { class: 'ghost', text: 'Compare and choose', onclick: async () => {
      const data = await api(`/api/note?key=${encodeURIComponent(message.key)}`)
      S.note.remote = { text: data.text, by: data.updatedBy, at: data.updatedAt, rev: data.rev }
      showConflict()
    } }),
  )
  bar.classList.remove('hidden')
}

/* ---------------- boot ---------------- */

async function start() {
  // Join first: it issues the signed session cookie that every later call -
  // including the live channel below, which cannot send a header - reads back.
  await announcePresence()
  await refresh()
  await connectStream()
  clearInterval(S.presenceTimer)
  clearInterval(S.refreshTimer)
  S.presenceTimer = setInterval(announcePresence, 40_000)
  S.refreshTimer = setInterval(() => {
    // A dropped live channel reschedules itself; this only catches a page that
    // never got a stream at all, so the two never stack up into a retry storm.
    if (!S.stream && !S.reconnectTimer) connectStream().catch(() => setDot('off', 'Offline - showing the last copy'))
    else if (S.stream) refresh().catch(() => setDot('off', 'Offline - showing the last copy'))
  }, 25_000)
}

;(async function boot() {
  try {
    // A scanned QR code (or a shared link) can carry the access code, so the
    // person joining does not have to type it. The name is still theirs to give.
    const params = new URLSearchParams(location.search || '')
    const codeParam = (params.get('code') || '').trim()
    if (codeParam) localStorage.setItem(LS.code, codeParam)
    defaultPcName()
    if (!S.who.name || !localStorage.getItem(LS.code)) {
      showGate()
      return
    }
    await start()
  } catch (error) {
    if (!S.code) showGate(error?.message && error.message !== 'Code needed' ? error.message : undefined)
  }
})()
