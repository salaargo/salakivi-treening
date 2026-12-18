import {
  applySessionCommand,
  completedSetCount,
  remainingCatalog,
  sanitizeLiveSession,
  sessionToSnapshot,
  snapshotDateRank,
  snapshotShouldReplace,
} from './live/sessionEngine'
import type { LiveSnapshot } from './live/remote'
import type { LiveSession } from './live/sessionEngine'

const SUPABASE_URL = String(import.meta.env.VITE_SUPABASE_URL || '')
const ANON_KEY = String(import.meta.env.VITE_SUPABASE_ANON_KEY || '')
const AUTH_KEY = 'salakivi-kell-auth-v1'
const PAIR_KEY = 'salakivi-kell-pair-v1'
const SNAP_STORE = 'salakivi-kell-snap-v1'
const OUTBOX_KEY = 'salakivi-kell-outbox-v1'
const SILENT_WAV =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA'

interface KellAuth {
  access_token: string
  refresh_token: string
  user_id: string
  email: string
}

interface OutboxItem {
  id: string
  type: 'start' | 'tehtud' | 'skip-rest' | 'select-slot' | 'pick-index'
  snap: LiveSnapshot
  cmd: { id: string; type: string; at: number; rev?: number; slot?: number; index?: number }
}

function searchParams(): URLSearchParams {
  const params = new URLSearchParams(location.search)
  if (location.hash.length > 1) {
    const fromHash = new URLSearchParams(location.hash.replace(/^#/, ''))
    fromHash.forEach((value, key) => {
      if (!params.get(key)) params.set(key, value)
    })
  }
  return params
}

function looksRoundWatch(): boolean {
  const w = window.innerWidth || screen.width || 0
  const h = window.innerHeight || screen.height || 0
  if (w < 80 || h < 80) return true
  const max = Math.max(w, h)
  return max <= 560 && Math.abs(w - h) / max < 0.22
}

function watchKindParam(): 'apple' | 'galaxy' {
  const kell = searchParams().get('kell')
  if (kell === 'galaxy') return 'galaxy'
  if (kell === 'apple') return 'apple'
  return looksRoundWatch() ? 'galaxy' : 'apple'
}

function persistPair(code: string): void {
  try {
    localStorage.setItem(PAIR_KEY, code)
  } catch {
    /* ignore */
  }
  try {
    history.replaceState(
      null,
      '',
      location.pathname + '?kell=' + watchKindParam() + '&p=' + encodeURIComponent(code),
    )
  } catch {
    /* ignore */
  }
}

function pairFromUrl(): string {
  const params = searchParams()
  const fromQuery = params.get('p') || ''
  if (fromQuery.length >= 6) {
    persistPair(fromQuery)
    return fromQuery
  }
  return ''
}

function readStoredPair(): string {
  try {
    const stored = localStorage.getItem(PAIR_KEY) || ''
    if (stored.length >= 6) return stored
  } catch {
    /* ignore */
  }
  return ''
}

function authFromUrl(): KellAuth | null {
  const params = searchParams()
  const access = params.get('a')
  const userId = params.get('u')
  const refresh = params.get('r') || ''
  if (!access || !userId) return null
  const next: KellAuth = {
    access_token: access,
    refresh_token: refresh,
    user_id: userId,
    email: '',
  }
  try {
    localStorage.setItem(AUTH_KEY, JSON.stringify(next))
  } catch {
    /* ignore */
  }
  return next
}

function readAuth(): KellAuth | null {
  try {
    const raw = localStorage.getItem(AUTH_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as KellAuth
    if (parsed && parsed.access_token && parsed.user_id) return parsed
    return null
  } catch {
    return null
  }
}

function saveAuth(next: KellAuth | null): void {
  auth = next
  try {
    if (next) localStorage.setItem(AUTH_KEY, JSON.stringify(next))
    else localStorage.removeItem(AUTH_KEY)
  } catch {
    /* ignore */
  }
}

function localDateKey(): string {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return y + '-' + m + '-' + day
}

function jwtExpMs(token: string): number {
  try {
    const part = token.split('.')[1]
    if (!part) return 0
    const padded = part.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((part.length + 3) % 4)
    const raw = atob(padded)
    let json = ''
    for (let i = 0; i < raw.length; i++) json += raw.charAt(i)
    const payload = JSON.parse(json) as { exp?: number }
    return payload.exp ? payload.exp * 1000 : 0
  } catch {
    return 0
  }
}

function jwtExpired(token: string): boolean {
  const exp = jwtExpMs(token)
  return Boolean(exp && exp < Date.now() + 20000)
}

function bootAuth(): KellAuth | null {
  const stored = authFromUrl() ?? readAuth()
  if (!stored) return null
  if (jwtExpired(stored.access_token)) return null
  return stored
}

function storedSnapIsFresh(value: LiveSnapshot | null): boolean {
  if (!value || value.v !== 1) return false
  if (value.flow === 'idle' || value.flow === 'sauna') return false
  if (value.dateKey && value.dateKey !== localDateKey()) return false
  if (value.at && Date.now() - value.at > 18 * 3600 * 1000) return false
  return isLiveFlow(value.flow)
}

let pinDraft = ''
let auth: KellAuth | null = bootAuth()
let pairCode = auth ? pairFromUrl() || readStoredPair() : ''
let useRpc = false
let snap: LiveSnapshot | null = null
let errorText = ''
let ws: WebSocket | null = null
let wsRef = 1
let pairHbTimer = 0
let liveHbTimer = 0
let lastTapAt = 0
let appBound = false
let pairWaitFrom = pairCode && !auth ? Date.now() : 0
let localHoldUntil = 0
let lastPaintKey = ''
let liveWs: WebSocket | null = null
let liveJoined = false
let liveGen = 0
let lastRefreshAt = 0
let pendingLive: { kind: 'cmd' | 'snap'; cmd?: unknown; snap?: LiveSnapshot }[] = []
let outbox: OutboxItem[] = []
let flushBusy = false
let keepAudio: HTMLAudioElement | null = null
let keepCtx: AudioContext | null = null
let keepOsc: OscillatorNode | null = null
let keepWanted = false
let wakeSentinel: { release: () => Promise<void> } | null = null

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    if (ch === '&') return '&amp;'
    if (ch === '<') return '&lt;'
    if (ch === '>') return '&gt;'
    if (ch === '"') return '&quot;'
    return '&#39;'
  })
}

function restLeft(endsAt?: number): number {
  if (!endsAt) return 0
  return Math.max(0, Math.ceil((endsAt - Date.now()) / 1000))
}

function formatClock(totalSec: number): string {
  const mm = String(Math.floor(Math.max(totalSec, 0) / 60)).padStart(2, '0')
  const ss = String(Math.max(totalSec, 0) % 60).padStart(2, '0')
  return mm + ':' + ss
}

function headers(token?: string): Record<string, string> {
  return {
    apikey: ANON_KEY,
    Authorization: 'Bearer ' + (token || ANON_KEY),
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
}

async function api(path: string, init: RequestInit, token?: string): Promise<Response> {
  return fetch(SUPABASE_URL + path, {
    ...init,
    headers: { ...headers(token), ...(init.headers as Record<string, string> | undefined) },
  })
}

function readOutbox(): OutboxItem[] {
  try {
    const raw = localStorage.getItem(OUTBOX_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as OutboxItem[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function saveOutbox(): void {
  try {
    if (outbox.length) localStorage.setItem(OUTBOX_KEY, JSON.stringify(outbox))
    else localStorage.removeItem(OUTBOX_KEY)
  } catch {
    /* ignore */
  }
}

function postAlive(url: string, init: RequestInit): void {
  void fetch(url, { ...init, keepalive: true }).catch(function () {})
}

function pushSnapAlive(next: LiveSnapshot): void {
  if (useRpc && pairCode) {
    postAlive(SUPABASE_URL + '/rest/v1/rpc/watch_push', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ pair: pairCode, next }),
    })
  }
  if (!auth) return
  const body = JSON.stringify({
    user_id: auth.user_id,
    snap: next,
    updated_at: new Date().toISOString(),
  })
  postAlive(SUPABASE_URL + '/rest/v1/live_remote?on_conflict=user_id', {
    method: 'POST',
    headers: { ...headers(auth.access_token), Prefer: 'resolution=merge-duplicates,return=minimal' },
    body,
  })
}

function pushRelayAlive(env: { kind: 'cmd' | 'snap'; cmd?: unknown; snap?: LiveSnapshot }): void {
  if (!pairCode) return
  const body = JSON.stringify(env)
  try {
    if (typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([body], { type: 'text/plain' })
      if (navigator.sendBeacon('https://ntfy.sh/skw-' + pairCode, blob)) return
    }
  } catch {
    /* WatchOS beacon */
  }
  postAlive('https://ntfy.sh/skw-' + pairCode, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body,
  })
}

async function refreshIfNeeded(): Promise<boolean> {
  if (!auth?.refresh_token) return false
  const res = await api('/auth/v1/token?grant_type=refresh_token', {
    method: 'POST',
    body: JSON.stringify({ refresh_token: auth.refresh_token }),
  })
  if (!res.ok) return false
  const data = (await res.json()) as {
    access_token?: string
    refresh_token?: string
    user?: { id?: string; email?: string }
  }
  if (!data.access_token || !auth) return false
  saveAuth({
    access_token: data.access_token,
    refresh_token: data.refresh_token || auth.refresh_token,
    user_id: data.user?.id || auth.user_id,
    email: data.user?.email || auth.email,
  })
  return true
}

async function ensureFreshAuth(): Promise<boolean> {
  if (!auth) return false
  if (!jwtExpired(auth.access_token)) return true
  if (Date.now() - lastRefreshAt < 4000) return true
  lastRefreshAt = Date.now()
  const ok = await refreshIfNeeded()
  if (ok) {
    reconnectLiveSocket()
    return true
  }
  clearAuth()
  return false
}

function liveFromState(state: unknown): LiveSnapshot | null {
  if (!state || typeof state !== 'object') return null
  const found = (state as { __live?: LiveSnapshot }).__live
  return found && found.v === 1 ? found : null
}

function takeAuthFromUnknown(value: unknown): void {
  if (!value || typeof value !== 'object') return
  const rec = value as {
    a?: string
    u?: string
    r?: string
    payload?: unknown
    snap?: LiveSnapshot
    wake?: { dateKey?: string; flow?: string; epoch?: number; seq?: number }
  }
  let justAuthed = false
  if (rec.a && rec.u) {
    const incomingExp = jwtExpMs(rec.a)
    const currentExp = auth ? jwtExpMs(auth.access_token) : 0
    const olderJwt = Boolean(auth && incomingExp && currentExp && incomingExp + 5000 < currentExp)
    if (!olderJwt) {
      const tokenChanged = !auth || auth.access_token !== rec.a
      saveAuth({
        access_token: rec.a,
        refresh_token: rec.r || auth?.refresh_token || '',
        user_id: rec.u,
        email: '',
      })
      justAuthed = tokenChanged
      if (tokenChanged) reconnectLiveSocket()
      else connectLiveSocket()
    }
  }
  const wake = rec.wake
  if (wake && wake.dateKey && snap && snapshotDateRank(wake.dateKey, snap.dateKey) > 0) {
    snap = null
    lastPaintKey = ''
    try {
      localStorage.removeItem(SNAP_STORE)
    } catch {
      /* ignore */
    }
  }
  const maybeSnap = rec.snap as LiveSnapshot | undefined
  if (maybeSnap && maybeSnap.v === 1 && !snap?.session) adoptSnap(maybeSnap)
  if (rec.payload) takeAuthFromUnknown(rec.payload)
  if (justAuthed) void pullSnap()
}

function isLiveFlow(flow?: string): boolean {
  return flow === 'pick' || flow === 'ready' || flow === 'active' || flow === 'resting'
}

function isStoppedFlow(flow?: string): boolean {
  return !flow || flow === 'idle' || flow === 'sauna'
}

function readStoredSnap(): LiveSnapshot | null {
  try {
    const raw = localStorage.getItem(SNAP_STORE)
    if (!raw) return null
    const parsed = JSON.parse(raw) as LiveSnapshot
    return parsed && parsed.v === 1 ? parsed : null
  } catch {
    return null
  }
}

function rememberSnap(): void {
  if (!snap || snap.v !== 1) return
  try {
    localStorage.setItem(SNAP_STORE, JSON.stringify(snap))
  } catch {
    /* ignore */
  }
}

function startKeepAudio(): void {
  if (!keepAudio) {
    const el = document.getElementById('kell-keep') as HTMLAudioElement | null
    keepAudio = el || new Audio()
    keepAudio.src = SILENT_WAV
    keepAudio.loop = true
    keepAudio.preload = 'auto'
    keepAudio.volume = 0.02
    keepAudio.setAttribute('playsinline', 'true')
    keepAudio.setAttribute('webkit-playsinline', 'true')
  }
  const play = keepAudio.play()
  if (play && typeof play.catch === 'function') play.catch(function () {})
}

function startKeepTone(): void {
  const w = window as unknown as {
    AudioContext?: typeof AudioContext
    webkitAudioContext?: typeof AudioContext
  }
  const Ctor = w.AudioContext || w.webkitAudioContext
  if (!Ctor) return
  try {
    if (!keepCtx) keepCtx = new Ctor()
    const ctx = keepCtx
    if (!ctx) return
    if (ctx.state === 'suspended') void ctx.resume()
    if (!keepOsc) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.frequency.value = 18
      gain.gain.value = 0.0008
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start()
      keepOsc = osc
    }
  } catch {
    /* WatchOS AudioContext */
  }
}

function setMediaSession(): void {
  const media = (navigator as Navigator & { mediaSession?: MediaSession }).mediaSession
  if (!media) return
  try {
    media.metadata = new MediaMetadata({
      title: snap && snap.exerciseName ? snap.exerciseName : 'Salakivi treening',
      artist: 'Salakivi kell',
      album: snap && snap.planName ? snap.planName : 'Treening',
    })
    media.playbackState = 'playing'
  } catch {
    /* WatchOS MediaSession */
  }
}

async function acquireWakeLock(): Promise<void> {
  const nav = navigator as Navigator & {
    wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> }
  }
  if (!nav.wakeLock || document.visibilityState !== 'visible') return
  try {
    wakeSentinel = await nav.wakeLock.request('screen')
  } catch {
    /* WatchOS ei pruugi wake locki anda. */
  }
}

function ensureKeepAlive(): void {
  keepWanted = true
  startKeepAudio()
  startKeepTone()
  setMediaSession()
  void acquireWakeLock()
}

function stopKeepAlive(): void {
  keepWanted = false
  if (keepAudio) {
    try {
      keepAudio.pause()
    } catch {
      /* ignore */
    }
  }
  if (keepOsc) {
    try {
      keepOsc.stop()
    } catch {
      /* ignore */
    }
    keepOsc = null
  }
  if (keepCtx && keepCtx.state !== 'closed') {
    void keepCtx.suspend()
  }
  if (wakeSentinel) {
    void wakeSentinel.release()
    wakeSentinel = null
  }
}

function syncKeepAlive(): void {
  if (isLiveFlow(snap ? snap.flow : 'idle')) ensureKeepAlive()
  else stopKeepAlive()
}

function normalizeIncoming(incoming: LiveSnapshot): LiveSnapshot {
  if (!incoming.session) return incoming
  const session = sanitizeLiveSession(incoming.session)
  if (session === incoming.session && incoming.flow === session.flow) return incoming
  const next = sessionToSnapshot(session) as LiveSnapshot
  next.epoch = incoming.epoch
  next.seq = incoming.seq
  return next
}

function applyIncomingCommand(cmd: {
  id?: string
  type?: string
  slot?: number
  index?: number
  at?: number
}): void {
  if (!cmd || !snap?.session) return
  if (cmd.type !== 'pick-index' && cmd.type !== 'select-slot') return
  if (
    outbox.some(function (item) {
      return item.id === cmd.id || item.cmd.id === cmd.id
    })
  ) {
    return
  }
  const next = applySessionCommand(snap.session, cmd.type, cmd.at || Date.now(), {
    slot: cmd.slot,
    index: cmd.index,
  })
  if (next === snap.session) return
  const published = sessionToSnapshot(next) as LiveSnapshot
  published.epoch = snap.epoch
  published.seq = (snap.seq || 0) + 1
  snap = published
  lastPaintKey = ''
  rememberSnap()
}

function adoptSnap(incoming: LiveSnapshot | null | undefined): boolean {
  if (!incoming || incoming.v !== 1) return false
  incoming = normalizeIncoming(incoming)
  if (incoming.dateKey && incoming.dateKey < localDateKey()) return false
  const dayCmp = snapshotDateRank(incoming.dateKey, snap?.dateKey)
  if (dayCmp < 0) return false
  if (dayCmp > 0) {
    snap = incoming
    lastPaintKey = ''
    errorText = ''
    rememberSnap()
    syncKeepAlive()
    return true
  }
  if (snap?.session && !incoming.session) return false
  if (isLiveFlow(incoming.flow) && (!snap || snap.flow === 'idle' || snap.flow === 'sauna')) {
    snap = incoming
    lastPaintKey = ''
    errorText = ''
    rememberSnap()
    syncKeepAlive()
    return true
  }
  if (incoming.flow === 'idle' && snap && isLiveFlow(snap.flow) && incoming.dateKey === snap.dateKey) {
    return false
  }
  if (Date.now() < localHoldUntil && snap) {
    const inAct = incoming.session?.actedAt ?? 0
    const curAct = snap.session?.actedAt ?? 0
    if (inAct <= curAct) return false
  }
  if (snap && !snapshotShouldReplace(incoming, snap)) return false
  snap = incoming
  lastPaintKey = ''
  rememberSnap()
  syncKeepAlive()
  return true
}

if (auth && !snap) {
  const storedBoot = readStoredSnap()
  if (storedSnapIsFresh(storedBoot)) snap = storedBoot
}
outbox = auth ? readOutbox() : []

function connectPairSocket(): void {
  if (!pairCode || !SUPABASE_URL || !ANON_KEY) return
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return
  const host = SUPABASE_URL.replace(/^https:/, 'wss:')
  const url = host + '/realtime/v1/websocket?apikey=' + encodeURIComponent(ANON_KEY) + '&vsn=1.0.0'
  try {
    ws = new WebSocket(url)
  } catch {
    return
  }
  ws.onopen = function () {
    if (!ws || !pairCode) return
    ws.send(
      JSON.stringify({
        topic: 'realtime:skw-' + pairCode,
        event: 'phx_join',
        payload: {
          config: {
            broadcast: { ack: false, self: true },
            presence: { key: '', enabled: false },
            postgres_changes: [],
            private: false,
          },
          access_token: ANON_KEY,
        },
        ref: String(++wsRef),
        join_ref: '1',
      }),
    )
    if (pairHbTimer) window.clearInterval(pairHbTimer)
    pairHbTimer = window.setInterval(function () {
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(++wsRef) }))
    }, 25000)
  }
  ws.onmessage = function (ev) {
    try {
      const raw = typeof ev.data === 'string' ? ev.data : ''
      const msg = JSON.parse(raw) as {
        event?: string
        payload?: { event?: string; payload?: unknown }
      }
      const payload = msg.payload
      if (msg.event === 'broadcast' && payload) {
        if (payload.event === 'auth') takeAuthFromUnknown(payload.payload)
        else takeAuthFromUnknown(payload)
        if (auth) {
          errorText = ''
          void pullSnap().then(paint)
        }
      }
    } catch {
      /* ignore */
    }
  }
  ws.onclose = function () {
    ws = null
    if (pairHbTimer) window.clearInterval(pairHbTimer)
    window.setTimeout(connectPairSocket, 2500)
  }
  ws.onerror = function () {
    try {
      ws?.close()
    } catch {
      /* ignore */
    }
  }
}

function liveTopic(): string {
  return auth ? 'realtime:salakivi-live-' + auth.user_id : ''
}

function flushLive(): void {
  if (!liveWs || liveWs.readyState !== WebSocket.OPEN || !auth || !liveJoined) return
  while (pendingLive.length) {
    const env = pendingLive.shift()
    if (!env) break
    liveWs.send(
      JSON.stringify({
        topic: liveTopic(),
        event: 'broadcast',
        payload: {
          type: 'broadcast',
          event: 'live',
          payload: env,
        },
        ref: String(++wsRef),
        join_ref: 'live',
      }),
    )
  }
}

function sendLive(env: { kind: 'cmd' | 'snap'; cmd?: unknown; snap?: LiveSnapshot }): void {
  pendingLive.push(env)
  if (pendingLive.length > 8) pendingLive.shift()
  connectLiveSocket()
  flushLive()
}

function closeLiveSocket(): void {
  liveGen += 1
  liveJoined = false
  if (liveHbTimer) {
    window.clearInterval(liveHbTimer)
    liveHbTimer = 0
  }
  const old = liveWs
  liveWs = null
  if (old) {
    try {
      old.onclose = null
      old.onerror = null
      old.onmessage = null
      old.close()
    } catch {
      /* ignore */
    }
  }
}

function reconnectLiveSocket(): void {
  closeLiveSocket()
  connectLiveSocket()
}

function clearAuth(): void {
  saveAuth(null)
  closeLiveSocket()
  closeRelay()
  useRpc = false
  errorText = ''
}

function connectLiveSocket(): void {
  if (!auth || !SUPABASE_URL || !ANON_KEY) return
  if (liveWs && (liveWs.readyState === WebSocket.CONNECTING || liveWs.readyState === WebSocket.OPEN)) return
  const host = SUPABASE_URL.replace(/^https:/, 'wss:')
  const url = host + '/realtime/v1/websocket?apikey=' + encodeURIComponent(ANON_KEY) + '&vsn=1.0.0'
  const gen = liveGen
  try {
    liveWs = new WebSocket(url)
  } catch {
    return
  }
  liveJoined = false
  liveWs.onopen = function () {
    if (gen !== liveGen || !liveWs || !auth) return
    liveWs.send(
      JSON.stringify({
        topic: liveTopic(),
        event: 'phx_join',
        payload: {
          config: {
            broadcast: { ack: false, self: false },
            presence: { key: auth.user_id, enabled: true },
            postgres_changes: [],
            private: false,
          },
          access_token: auth.access_token,
        },
        ref: String(++wsRef),
        join_ref: 'live',
      }),
    )
    if (liveHbTimer) window.clearInterval(liveHbTimer)
    liveHbTimer = window.setInterval(function () {
      if (gen !== liveGen || !liveWs || liveWs.readyState !== WebSocket.OPEN) return
      liveWs.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(++wsRef) }))
    }, 25000)
    window.setTimeout(function () {
      if (gen !== liveGen) return
      liveJoined = true
      flushLive()
    }, 500)
  }
  liveWs.onmessage = function (ev) {
    if (gen !== liveGen) return
    try {
      const raw = typeof ev.data === 'string' ? ev.data : ''
      const msg = JSON.parse(raw) as {
        event?: string
        payload?: { event?: string; status?: string; payload?: { kind?: string; snap?: LiveSnapshot } }
      }
      const payload = msg.payload
      if (msg.event === 'phx_reply' && payload && payload.status === 'error') {
        liveJoined = false
        void ensureFreshAuth().then(function (ok) {
          if (ok) reconnectLiveSocket()
        })
        return
      }
      if (msg.event === 'phx_reply' && payload && payload.status !== 'error') {
        liveJoined = true
        flushLive()
      }
      if (msg.event === 'broadcast' && payload && payload.event === 'live') {
        const env = payload.payload as
          | { kind?: string; snap?: LiveSnapshot; cmd?: { id?: string; type?: string; slot?: number; index?: number; at?: number } }
          | undefined
        if (env && env.kind === 'snap' && env.snap && adoptSnap(env.snap)) paint()
        if (env && env.kind === 'cmd' && env.cmd) {
          applyIncomingCommand(env.cmd)
          paint()
        }
      }
    } catch {
      /* ignore */
    }
  }
  liveWs.onclose = function () {
    if (gen !== liveGen) return
    liveWs = null
    liveJoined = false
    if (liveHbTimer) window.clearInterval(liveHbTimer)
    window.setTimeout(connectLiveSocket, 2500)
  }
  liveWs.onerror = function () {
    if (gen !== liveGen) return
    try {
      liveWs?.close()
    } catch {
      /* ignore */
    }
  }
}

let relayEs: EventSource | null = null

function closeRelay(): void {
  if (relayEs) {
    try {
      relayEs.close()
    } catch {
      /* ignore */
    }
    relayEs = null
  }
}

function connectRelay(): void {
  if (!pairCode) return
  if (relayEs && relayEs.readyState !== EventSource.CLOSED) return
  try {
    relayEs = new EventSource('https://ntfy.sh/skw-' + pairCode + '/sse?since=10s')
  } catch {
    return
  }
  relayEs.addEventListener('message', function (ev) {
    try {
      const data = JSON.parse(String((ev as MessageEvent).data)) as { message?: string }
      if (!data.message) return
      takeAuthFromUnknown(JSON.parse(data.message))
      errorText = ''
      paint()
    } catch {
      /* ignore */
    }
  })
}

function ingestNtfyBody(text: string): void {
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const ev = JSON.parse(line) as { message?: string }
      if (!ev.message) continue
      takeAuthFromUnknown(JSON.parse(ev.message))
      if (auth) errorText = ''
    } catch {
      /* ignore */
    }
  }
}

async function pullViaRelayFetch(): Promise<void> {
  if (!pairCode) return
  try {
    const polled = await fetch('https://ntfy.sh/skw-' + pairCode + '/json?poll=1&since=2m')
    if (polled.ok) ingestNtfyBody(await polled.text())
    if (auth) return
  } catch {
    /* WatchOS poll */
  }
  const ac = new AbortController()
  const timer = window.setTimeout(function () {
    ac.abort()
  }, 2800)
  try {
    const res = await fetch('https://ntfy.sh/skw-' + pairCode + '/json?since=2m', { signal: ac.signal })
    if (!res.ok || !res.body) return
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const chunk = await reader.read()
      buf += dec.decode(chunk.value || new Uint8Array(), { stream: !chunk.done })
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      ingestNtfyBody(lines.join('\n'))
      if (auth) {
        try {
          reader.cancel()
        } catch {
          /* ignore */
        }
        return
      }
      if (chunk.done) break
    }
  } catch {
    /* WatchOS fetch */
  } finally {
    window.clearTimeout(timer)
  }
}

async function pullViaRpc(): Promise<boolean> {
  if (!pairCode) return false
  const res = await api('/rest/v1/rpc/watch_pull', {
    method: 'POST',
    body: JSON.stringify({ pair: pairCode }),
  })
  if (res.status === 404) return false
  if (!res.ok) return false
  const data = (await res.json()) as { ok?: boolean; snap?: LiveSnapshot } | LiveSnapshot | null
  if (!data) return true
  if ('ok' in data) {
    if (data.ok === false) {
      return false
    }
    useRpc = true
    errorText = ''
    if (data.snap && data.snap.v === 1) adoptSnap(data.snap)
    return true
  }
  if ((data as LiveSnapshot).v === 1) {
    useRpc = true
    errorText = ''
    adoptSnap(data as LiveSnapshot)
  }
  return true
}

async function pullSnap(): Promise<void> {
  if (auth) await ensureFreshAuth()
  if (pairCode) {
    connectRelay()
    connectPairSocket()
    if (!auth) await pullViaRelayFetch()
  }
  if (pairCode && !useRpc) {
    const ok = await pullViaRpc()
    if (ok && useRpc) return
  }
  if (useRpc && pairCode) {
    await pullViaRpc()
    return
  }
  if (!auth) {
    connectPairSocket()
    return
  }
  connectLiveSocket()
  const uid = auth.user_id
  const token = auth.access_token
  let next: LiveSnapshot | null = null

  const liveRes = await api(
    '/rest/v1/live_remote?user_id=eq.' + encodeURIComponent(uid) + '&select=snap',
    { method: 'GET' },
    token,
  )
  if (liveRes.status === 401) {
    if (await refreshIfNeeded()) {
      reconnectLiveSocket()
      await pullSnap()
      return
    }
    clearAuth()
    await pullViaRelayFetch()
    return
  }
  if (liveRes.ok) {
    const rows = (await liveRes.json()) as { snap?: LiveSnapshot }[]
    if (rows[0]?.snap?.v === 1) next = rows[0].snap
  }

  const stateRes = await api(
    '/rest/v1/user_app_state?user_id=eq.' + encodeURIComponent(uid) + '&select=state',
    { method: 'GET' },
    token,
  )
  if (stateRes.ok) {
    const rows = (await stateRes.json()) as { state?: unknown }[]
    const fromState = liveFromState(rows[0]?.state)
    if (fromState) {
      if (!next) next = fromState
      else if (isLiveFlow(fromState.flow) && !isLiveFlow(next.flow)) next = fromState
      else if (!(isLiveFlow(next.flow) && !isLiveFlow(fromState.flow)) && snapshotShouldReplace(fromState, next)) {
        next = fromState
      }
    }
  }

  if (next) adoptSnap(next)
}

async function pushRelay(env: { kind: 'cmd' | 'snap'; cmd?: unknown; snap?: LiveSnapshot }): Promise<void> {
  if (!pairCode) return
  try {
    await fetch('https://ntfy.sh/skw-' + pairCode, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify(env),
    })
  } catch {
    /* ntfy on varuvariant */
  }
}

async function mergeLiveState(next: LiveSnapshot): Promise<void> {
  if (!auth) return
  const res = await api(
    '/rest/v1/user_app_state?user_id=eq.' + encodeURIComponent(auth.user_id) + '&select=state',
    { method: 'GET' },
    auth.access_token,
  )
  if (!res.ok) return
  const rows = (await res.json()) as { state?: Record<string, unknown> }[]
  const existing = rows[0]?.state && typeof rows[0].state === 'object' ? rows[0].state : null
  if (!existing) return
  const existingLive = liveFromState(existing)
  if (existingLive && !snapshotShouldReplace(next, existingLive)) return
  await api(
    '/rest/v1/user_app_state?user_id=eq.' + encodeURIComponent(auth.user_id),
    {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ state: { ...existing, __live: next } }),
    },
    auth.access_token,
  )
}

async function pushSnap(next: LiveSnapshot, force = false): Promise<void> {
  if (useRpc && pairCode) {
    const rpc = await api('/rest/v1/rpc/watch_push', {
      method: 'POST',
      body: JSON.stringify({ pair: pairCode, next }),
    })
    if (rpc.ok) return
  }
  if (!auth) return
  if (!force) {
    const existingRes = await api(
      '/rest/v1/live_remote?user_id=eq.' + encodeURIComponent(auth.user_id) + '&select=snap',
      { method: 'GET' },
      auth.access_token,
    )
    if (existingRes.ok) {
      const rows = (await existingRes.json()) as { snap?: LiveSnapshot }[]
      const existing = rows[0]?.snap
      if (existing && existing.v === 1 && !snapshotShouldReplace(next, existing)) {
        adoptSnap(existing)
        return
      }
    }
  }
  const body = {
    user_id: auth.user_id,
    snap: next,
    updated_at: new Date().toISOString(),
  }
  const upsert = await api(
    '/rest/v1/live_remote?on_conflict=user_id',
    {
      method: 'POST',
      keepalive: true,
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(body),
    },
    auth.access_token,
  )
  if (!upsert.ok) {
    const patch = await api(
      '/rest/v1/live_remote?user_id=eq.' + encodeURIComponent(auth.user_id),
      {
        method: 'PATCH',
        keepalive: true,
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ snap: next, updated_at: body.updated_at }),
      },
      auth.access_token,
    )
    if (!patch.ok) {
      await api(
        '/rest/v1/live_remote',
        {
          method: 'POST',
          keepalive: true,
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify(body),
        },
        auth.access_token,
      )
    }
  }
  if (!force) await mergeLiveState(next)
}

function weightFromSession(current: LiveSnapshot, slot: number): number | undefined {
  const session = current.session
  const index = session && session.selected ? session.selected[slot] : undefined
  if (index == null || !session) return undefined
  const ex = session.exercises[index]
  if (!ex) return undefined
  const entry = session.log.exercises.find(function (row) {
    return row.exerciseId === ex.id
  })
  const next = entry && entry.sets.find(function (set) {
    return !set.completed
  })
  return next && next.weightKg > 0 ? next.weightKg : undefined
}

function pairFromSnap(
  current: LiveSnapshot,
): { slot: number; name: string; left: number; weightKg?: number }[] {
  let pair: { slot: number; name: string; left: number; weightKg?: number }[] = []
  if (current.pairChoices && current.pairChoices.length >= 1) pair = current.pairChoices
  else if (current.exerciseName && current.otherName) {
    pair = [
      { slot: 0, name: current.exerciseName, left: current.remainingSets || 0, weightKg: current.weightKg },
      { slot: 1, name: current.otherName, left: current.remainingSets || 0 },
    ]
  }
  return pair.map(function (part) {
    const kg = part.weightKg && part.weightKg > 0 ? part.weightKg : weightFromSession(current, part.slot)
    return { slot: part.slot, name: part.name, left: part.left, weightKg: kg }
  })
}

function resetPairing(keepPin: boolean): void {
  clearAuth()
  snap = null
  lastPaintKey = ''
  errorText = ''
  try {
    localStorage.removeItem(SNAP_STORE)
  } catch {
    /* ignore */
  }
  if (!keepPin) {
    pairCode = ''
    pinDraft = ''
    pairWaitFrom = 0
    try {
      localStorage.removeItem(PAIR_KEY)
    } catch {
      /* ignore */
    }
  } else {
    pairWaitFrom = Date.now()
    connectRelay()
    connectPairSocket()
    void pullViaRelayFetch()
  }
  paint()
  void loop()
}

function acceptPin(code: string): void {
  if (!/^\d{6}$/.test(code)) return
  pairCode = code
  persistPair(code)
  pinDraft = code
  pairWaitFrom = Date.now()
  errorText = ''
  snap = null
  outbox = []
  lastPaintKey = ''
  localHoldUntil = 0
  try {
    localStorage.removeItem(SNAP_STORE)
  } catch {
    /* ignore */
  }
  saveOutbox()
  updatePinFace()
  const sub = document.getElementById('kell-sub')
  if (sub) sub.textContent = 'Ühendame telefoniga…'
  connectRelay()
  connectPairSocket()
  void pullViaRelayFetch()
  void pullViaRpc()
  void loop()
}

function takeTap(ev: Event): boolean {
  ev.preventDefault()
  ev.stopPropagation()
  const now = Date.now()
  if (now - lastTapAt < 280) return false
  lastTapAt = now
  return true
}

function onAppPointer(ev: Event): void {
  startKeepAudio()
  startKeepTone()
  if (isLiveFlow(snap ? snap.flow : 'idle')) ensureKeepAlive()
  const target = ev.target as HTMLElement | null
  if (!target || !target.closest) return
  const keyEl = target.closest('[data-key]') as HTMLElement | null
  if (keyEl && !auth && !useRpc) {
    if (!takeTap(ev)) return
    const key = keyEl.getAttribute('data-key') || ''
    if (key === 'C') {
      pinDraft = pinDraft.slice(0, -1)
      if (pinDraft.length < 6) {
        pairCode = ''
        pairWaitFrom = 0
        errorText = ''
        const sub = document.getElementById('kell-sub')
        if (sub) sub.textContent = 'Toksa telefonis nähtav 6-kohaline kood.'
      }
    } else if (pinDraft.length < 6 && /^\d$/.test(key)) pinDraft += key
    updatePinFace()
    if (pinDraft.length === 6) acceptPin(pinDraft)
    return
  }
  const repairEl = target.closest('#kell-repair') as HTMLElement | null
  if (repairEl) {
    if (!takeTap(ev)) return
    resetPairing(Boolean(pairCode))
    return
  }
  const startEl = target.closest('#kell-start') as HTMLElement | null
  if (startEl) {
    if (!takeTap(ev)) return
    runCommand('start')
    return
  }
  const tehtudEl = target.closest('#kell-tehtud') as HTMLElement | null
  if (tehtudEl) {
    if (!takeTap(ev)) return
    runCommand('tehtud')
    return
  }
  const pickEl = target.closest('[data-pick-index]') as HTMLElement | null
  if (pickEl) {
    if (!takeTap(ev)) return
    const index = Number(pickEl.getAttribute('data-pick-index'))
    if (Number.isFinite(index)) runCommand('pick-index', undefined, index)
    return
  }
  const slotEl = target.closest('[data-slot]') as HTMLElement | null
  if (slotEl) {
    if (!takeTap(ev)) return
    const slot = Number(slotEl.getAttribute('data-slot'))
    if (slot === 0 || slot === 1) runCommand('select-slot', slot)
  }
}

function bindApp(): void {
  if (appBound) return
  const root = document.getElementById('app')
  if (!root) return
  appBound = true
  root.addEventListener('touchstart', onAppPointer, { passive: false, capture: true })
  root.addEventListener('pointerdown', onAppPointer, { passive: false, capture: true })
  root.addEventListener('click', onAppPointer, { passive: false, capture: true })
}

function pinFace(): string {
  const chars: string[] = []
  for (let i = 0; i < 6; i++) chars.push(pinDraft[i] || '·')
  return chars.join(' ')
}

function updatePinFace(): void {
  const pinEl = document.getElementById('kell-pin')
  if (pinEl) pinEl.textContent = pinFace()
}

function needsPinPad(): boolean {
  return !auth && !useRpc
}

function paintPinPad(root: HTMLElement): void {
  const connecting = Boolean(pairCode)
  const subText = connecting
    ? errorText || 'Ühendame telefoniga…'
    : 'Toksa telefonis nähtav 6-kohaline kood.'
  if (root.querySelector('.pad-grid')) {
    updatePinFace()
    const sub = document.getElementById('kell-sub')
    if (sub) sub.textContent = subText
    const err = document.getElementById('kell-err')
    if (err) err.textContent = errorText
    return
  }
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '']
  const pad = keys
    .map(function (key) {
      if (!key) return '<span class="pad-spacer"></span>'
      const label = key === 'C' ? '←' : key
      return '<button type="button" class="pad" data-key="' + key + '">' + label + '</button>'
    })
    .join('')
  root.innerHTML =
    '<div class="list">' +
    '<p class="title">Salakivi kell</p>' +
    '<p class="sub" id="kell-sub">' +
    esc(subText) +
    '</p>' +
    '<p class="pin" id="kell-pin">' +
    esc(pinFace()) +
    '</p>' +
    '<div class="pad-grid">' +
    pad +
    '</div>' +
    '<p class="err" id="kell-err">' +
    esc(errorText) +
    '</p>' +
    '</div>'
}

function newCmd(
  type: 'start' | 'tehtud' | 'skip-rest' | 'select-slot' | 'pick-index',
  extra?: { rev?: number; slot?: number; index?: number },
): { id: string; type: string; at: number; rev?: number; slot?: number; index?: number } {
  return {
    id: Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    type,
    at: Date.now(),
    rev: extra?.rev,
    slot: extra?.slot,
    index: extra?.index,
  }
}

function queueCommand(
  type: 'start' | 'tehtud' | 'skip-rest' | 'select-slot' | 'pick-index',
  published: LiveSnapshot,
  extra?: { rev?: number; slot?: number; index?: number },
): void {
  const cmd = newCmd(type, extra)
  outbox.push({ id: cmd.id, type, snap: published, cmd })
  if (outbox.length > 12) outbox = outbox.slice(-8)
  saveOutbox()
  sendLive({ kind: 'cmd', cmd })
  sendLive({ kind: 'snap', snap: published })
  pushRelayAlive({ kind: 'cmd', cmd })
  pushSnapAlive(published)
  void flushOutbox()
}

async function flushOutbox(): Promise<void> {
  if (flushBusy || !outbox.length) return
  flushBusy = true
  try {
    while (outbox.length) {
      const item = outbox[0]
      if (!item) break
      if (snap && !snapshotShouldReplace(item.snap, snap)) {
        outbox.shift()
        saveOutbox()
        continue
      }
      try {
        await pushSnap(item.snap, true)
        sendLive({ kind: 'cmd', cmd: item.cmd })
        sendLive({ kind: 'snap', snap: item.snap })
        await pushRelay({ kind: 'cmd', cmd: item.cmd })
        outbox.shift()
        saveOutbox()
      } catch {
        pushSnapAlive(item.snap)
        pushRelayAlive({ kind: 'cmd', cmd: item.cmd })
        break
      }
    }
  } finally {
    flushBusy = false
  }
}

function runCommand(
  type: 'start' | 'tehtud' | 'skip-rest' | 'select-slot' | 'pick-index',
  slot?: number,
  index?: number,
): void {
  if (!snap) return
  if (snap.session) {
    const cleaned = sanitizeLiveSession(snap.session)
    if (cleaned !== snap.session || cleaned.flow !== snap.flow) {
      const published = sessionToSnapshot(cleaned) as LiveSnapshot
      published.epoch = snap.epoch
      published.seq = snap.seq
      snap = published
    }
  }
  if (isStoppedFlow(snap.flow)) return
  const remaining = snap.session ? remainingCatalog(snap.session.log, snap.session.exercises) : []
  const workoutStarted = snap.session ? completedSetCount(snap.session.log) > 0 : false
  const pickCanStart =
    type === 'start' &&
    ((snap.session && snap.session.selected.length > 0) ||
      pairFromSnap(snap).length > 0 ||
      (!workoutStarted && remaining.length > 0))
  if (snap.flow === 'pick' && type === 'start' && !pickCanStart) return
  if (snap.flow === 'pick' && type !== 'start' && type !== 'pick-index') return
  localHoldUntil = Date.now() + 15000
  connectLiveSocket()
  if (snap.session) {
    const nextSession: LiveSession = applySessionCommand(snap.session, type, Date.now(), {
      slot: slot,
      index: index,
    })
    if (nextSession !== snap.session) {
      const published = sessionToSnapshot(nextSession) as LiveSnapshot
      published.epoch = snap.epoch || Date.now()
      published.seq = (snap.seq || 0) + 1
      snap = published
      lastPaintKey = ''
      rememberSnap()
      paint()
      queueCommand(type, published, { rev: nextSession.rev, slot, index })
      return
    }
  }
  if (type === 'start' && (snap.flow === 'ready' || snap.flow === 'resting')) {
    snap = { ...snap, flow: 'active', at: Date.now(), seq: (snap.seq || 0) + 1 }
    lastPaintKey = ''
    rememberSnap()
    paint()
    queueCommand(type, snap, { slot })
  } else if (type === 'tehtud' && snap.flow === 'active') {
    snap = { ...snap, flow: 'resting', at: Date.now(), seq: (snap.seq || 0) + 1 }
    lastPaintKey = ''
    rememberSnap()
    paint()
    queueCommand(type, snap, { slot })
  } else {
    const cmd = newCmd(type, { slot })
    sendLive({ kind: 'cmd', cmd })
    pushRelayAlive({ kind: 'cmd', cmd })
    lastPaintKey = ''
    paint()
  }
}

function pairRowHtml(
  dataAttr: string,
  on: boolean,
  name: string,
  weightKg: number | undefined,
  left: number,
): string {
  return (
    '<button type="button" class="pair' +
    (on ? ' on' : '') +
    '" ' +
    dataAttr +
    '><span class="nm">' +
    esc(name) +
    '</span><span class="meta">' +
    (weightKg != null && weightKg > 0 ? '<b>' + weightKg + ' kg</b>' : '<span></span>') +
    '<strong>' +
    left +
    (left === 1 ? ' seeria' : ' seeriat') +
    '</strong></span></button>'
  )
}

function paint(): void {
  const root = document.getElementById('app')
  if (!root) return
  bindApp()
  syncKeepAlive()

  if (!SUPABASE_URL || !ANON_KEY) {
    root.innerHTML =
      '<p class="title">Salakivi kell</p><p class="sub">Pilveühendus puudub. Ava link telefoni seadetest.</p>'
    return
  }

  if (needsPinPad()) {
    paintPinPad(root)
    return
  }

  const flow = snap ? snap.flow : 'idle'
  const left = snap && snap.restEndsAt ? restLeft(snap.restEndsAt) : 0
  const resting = flow === 'resting' && left > 0
  const catalog =
    flow === 'pick' && snap && snap.session
      ? remainingCatalog(snap.session.log, snap.session.exercises)
      : []
  const pair = flow === 'pick' ? [] : snap ? pairFromSnap(snap) : []
  const selectedIdx = snap && snap.session ? snap.session.selected : []
  const selectedOpen = catalog.some(function (part) {
    return selectedIdx.indexOf(part.index) !== -1
  })
  const workoutStarted = snap && snap.session ? completedSetCount(snap.session.log) > 0 : false
  const canStart =
    flow === 'ready' ||
    (flow === 'resting' && left <= 0) ||
    (flow === 'pick' && catalog.length > 0 && (selectedOpen || !workoutStarted))
  const showTehtud = flow === 'active'
  const paintKey = [
    flow,
    snap && snap.exerciseName,
    snap && snap.otherName,
    snap && String(snap.activeSlot),
    snap && String(snap.remainingSets),
    snap && String(snap.weightKg),
    canStart ? 's' : '',
    showTehtud ? 't' : '',
    resting ? 'r' : '',
    errorText,
    pair
      .map(function (p) {
        return p.slot + p.name + p.left + String(p.weightKg || 0)
      })
      .join(','),
    catalog
      .map(function (p) {
        return p.index + p.name + p.left + (selectedIdx.indexOf(p.index) >= 0 ? '*' : '')
      })
      .join(','),
  ].join('|')
  const clock = document.getElementById('kell-clock')
  if (clock && resting) clock.textContent = formatClock(left)
  if (
    paintKey === lastPaintKey &&
    (root.querySelector('#kell-start') ||
      root.querySelector('#kell-tehtud') ||
      root.querySelector('.pair') ||
      root.querySelector('.wait') ||
      root.querySelector('.title'))
  ) {
    return
  }
  lastPaintKey = paintKey
  const list: string[] = []
  const dock: string[] = []

  if (resting) {
    list.push('<p class="clock" id="kell-clock">' + formatClock(left) + '</p>')
  }

  if (snap && flow !== 'idle' && flow !== 'sauna') {
    catalog.forEach(function (item) {
      const on = selectedIdx.indexOf(item.index) >= 0
      list.push(pairRowHtml('data-pick-index="' + item.index + '"', on, item.name, item.weightKg, item.left))
    })
    pair.forEach(function (item) {
      const on = item.slot === (snap && snap.activeSlot != null ? snap.activeSlot : 0)
      list.push(pairRowHtml('data-slot="' + item.slot + '"', on, item.name, item.weightKg, item.left))
    })
    if (catalog.length === 0 && pair.length === 0 && snap.exerciseName) {
      list.push(
        '<p class="wait">' +
          esc(snap.exerciseName) +
          (snap.weightKg != null && snap.weightKg > 0 ? ' · ' + snap.weightKg + ' kg' : '') +
          (snap.remainingSets != null ? ' · ' + snap.remainingSets + ' seeriat' : '') +
          '</p>',
      )
    }
  }

  if (canStart && !showTehtud && !resting) {
    dock.push('<button class="start" id="kell-start" type="button">Start</button>')
  }
  if (showTehtud) {
    dock.push('<button class="tehtud" id="kell-tehtud" type="button">Tehtud</button>')
  }
  if (flow === 'pick' && catalog.length === 0 && pair.length === 0 && !(snap && snap.exerciseName)) {
    list.push('<p class="wait">Vali harjutus telefonis</p>')
  }
  if (flow === 'sauna') dock.push('<p class="start sauna-mark">Sauna</p>')
  if (!snap || flow === 'idle') {
    list.push('<p class="title">Salakivi kell</p>')
    list.push('<p class="sub">Hoia treeningäpp telefonis lahti. Ootan treeningu seisu…</p>')
    list.push('<button type="button" class="ghost" id="kell-repair">Ühenda uuesti</button>')
  }
  if (errorText) list.push('<p class="err">' + esc(errorText) + '</p>')

  root.innerHTML =
    '<div class="list">' +
    list.join('') +
    '</div>' +
    (dock.length ? '<div class="dock">' + dock.join('') + '</div>' : '')
}

async function loop(): Promise<void> {
  if (needsPinPad()) {
    if (pairCode) {
      try {
        await pullSnap()
      } catch {
        /* võrk */
      }
      if (!needsPinPad()) {
        paint()
        return
      }
      if (pairWaitFrom && Date.now() - pairWaitFrom > 45000) {
        errorText = 'Ei saanud ühendust. Hoia telefon lahti ja toksa kood uuesti.'
      }
      const root = document.getElementById('app')
      if (root) paintPinPad(root)
    }
    return
  }
  void flushOutbox()
  try {
    await ensureFreshAuth()
    if (Date.now() >= localHoldUntil) await pullSnap()
  } catch {
    /* võrk */
  }
  if (pairCode) {
    connectRelay()
    connectPairSocket()
    if (!auth) void pullViaRelayFetch()
  }
  if (auth) connectLiveSocket()
  paint()
}

function flushPending(): void {
  rememberSnap()
  saveOutbox()
  const last = outbox.length ? outbox[outbox.length - 1] : null
  if (last) {
    pushSnapAlive(last.snap)
    pushRelayAlive({ kind: 'cmd', cmd: last.cmd })
    sendLive({ kind: 'cmd', cmd: last.cmd })
    sendLive({ kind: 'snap', snap: last.snap })
  }
  void flushOutbox()
}

function onWatchResume(): void {
  if (document.visibilityState === 'hidden') {
    flushPending()
    return
  }
  if (keepWanted || isLiveFlow(snap ? snap.flow : 'idle')) ensureKeepAlive()
  void flushOutbox()
  void loop()
}

document.addEventListener('visibilitychange', onWatchResume)
window.addEventListener('pageshow', onWatchResume)
window.addEventListener('focus', onWatchResume)
window.addEventListener('pagehide', flushPending)

function applyWatchFaceClass(): void {
  const galaxy = watchKindParam() === 'galaxy'
  document.documentElement.classList.toggle('round-face', galaxy)
  document.documentElement.classList.toggle('square-face', !galaxy)
  if (galaxy && /(kell|gk|g2)\.html$/i.test(location.pathname)) {
    try {
      location.replace(location.pathname.replace(/(kell|gk|g2)\.html$/i, 'g3.html') + location.search + location.hash)
    } catch {
      /* ignore */
    }
  }
}

applyWatchFaceClass()
bindApp()
if (pairCode) {
  connectRelay()
  connectPairSocket()
  void pullViaRelayFetch()
}
if (auth) connectLiveSocket()
if (isLiveFlow(snap ? snap.flow : 'idle')) ensureKeepAlive()
paint()
void flushOutbox()
void loop()
window.setInterval(function () {
  void loop()
}, 500)
window.setInterval(function () {
  if (snap && snap.flow === 'resting') paint()
}, 250)
