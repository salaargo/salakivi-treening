import { getSupabase, isCloudEnabled } from '../lib/supabase'
import type { RealtimeChannel } from '@supabase/supabase-js'
import { isWatchMode } from '../orientation'
import {
  allExercisesDone,
  applySessionCommand,
  completedSetCount,
  incomingPickShouldTakeOver,
  sanitizeLiveSession,
  sessionToSnapshot,
  snapshotDateRank,
  snapshotShouldReplace,
} from './sessionEngine'

export type RemoteCommandType =
  | 'start'
  | 'tehtud'
  | 'skip-rest'
  | 'select-slot'
  | 'pick-index'
  | 'finish-exercise'
  | 'stop'
  | 'sync'

export interface LiveSnapshot {
  v: 1
  at: number
  dateKey: string
  flow: 'idle' | 'pick' | 'ready' | 'active' | 'resting' | 'sauna'
  planName?: string
  exerciseName?: string
  otherName?: string
  setNumber?: number
  totalRounds?: number
  remainingHint?: string
  remainingParts?: { name: string; left: number }[]
  nextHint?: string
  restSeconds?: number
  restEndsAt?: number
  remainingSets?: number
  /** Uus treening / ekraan. Erinev seade ei tohi vana seq-iga uut trenni blokeerida. */
  epoch?: number
  seq?: number
  weightKg?: number
  machineName?: string
  activeSlot?: number
  pairChoices?: { slot: number; name: string; left: number; weightKg?: number }[]
  session?: import('./sessionEngine').LiveSession
}

export interface LiveCommand {
  id: string
  type: RemoteCommandType
  at: number
  rev?: number
  slot?: number
  index?: number
}

const BC_NAME = 'salakivi-live'
const SNAP_KEY = 'salakivi-live-snap-v1'
const CMD_KEY = 'salakivi-live-cmd-v1'
const TABLE = 'live_remote'

type Envelope = { kind: 'snap'; snap: LiveSnapshot } | { kind: 'cmd'; cmd: LiveCommand }

const snapListeners = new Set<(snap: LiveSnapshot) => void>()
const cmdListeners = new Set<(cmd: LiveCommand) => void>()
const seenCommands = new Set<string>()

let bc: BroadcastChannel | null = null
let supabaseChannel: RealtimeChannel | null = null
let currentUserId: string | null = null
let tableMissing = false
let lastSnap: LiveSnapshot | null = null
let publishSeq = 0

export { snapshotShouldReplace }

/** Kas pilve/kella seanss on telefoni praegusest treeningust ees. */
export function snapshotIsAhead(
  incoming: LiveSnapshot | null | undefined,
  localRev: number,
  localCompleted: number,
  localFlow?: LiveSnapshot['flow'],
  local?: { selected?: number[]; actedAt?: number; log?: import('../types').DayLog },
): boolean {
  if (!incoming?.session || incoming.session.v !== 2) return false
  const incomingSession = sanitizeLiveSession(incoming.session)
  if (incoming.flow === 'idle' && incomingSession.flow === 'idle') return false
  if (
    incomingSession.flow === 'pick' &&
    (localFlow === 'ready' || localFlow === 'active' || localFlow === 'resting')
  ) {
    return incomingPickShouldTakeOver(incoming, {
      flow: localFlow,
      session: {
        ...incomingSession,
        flow: localFlow,
        selected: local?.selected ?? incomingSession.selected,
        log: local?.log ?? incomingSession.log,
        rev: localRev,
        actedAt: local?.actedAt,
      },
    })
  }
  if (
    incomingSession.flow === 'sauna' &&
    localFlow !== 'sauna' &&
    !allExercisesDone(incomingSession.log, incomingSession.exercises) &&
    !incomingSession.log.finishedAt
  ) {
    return false
  }
  if (
    localFlow === 'sauna' &&
    incomingSession.flow !== 'sauna' &&
    incomingSession.flow !== 'idle'
  ) {
    return false
  }
  const inSets = completedSetCount(incoming.session.log)
  if (inSets < localCompleted) return false
  const inRev = incoming.session.rev ?? 0
  if (
    localFlow === 'pick' &&
    (incomingSession.flow === 'ready' || incomingSession.flow === 'active' || incomingSession.flow === 'resting')
  ) {
    const localAct = local?.actedAt ?? 0
    const inAct = incomingSession.actedAt ?? 0
    if (localAct > inAct + 80) return false
    return inRev > localRev || inSets > localCompleted
  }
  if (inRev > localRev) return true
  if (inSets > localCompleted) return true
  if (inRev === localRev && inSets === localCompleted && localFlow) {
    if (incoming.flow === 'active' && localFlow === 'ready') return true
    if (incoming.flow === 'resting' && (localFlow === 'active' || localFlow === 'ready')) return true
    if (
      incomingSession.flow === 'sauna' &&
      localFlow !== 'sauna' &&
      allExercisesDone(incomingSession.log, incomingSession.exercises)
    ) {
      return true
    }
  }
  return false
}

/** Vanem hetkeseis ei tohi kella Start/Tehtud peale tagasi keerata. */
function applySnap(snap: LiveSnapshot): boolean {
  if (snap.session) {
    const session = sanitizeLiveSession(snap.session)
    if (session !== snap.session || session.flow !== snap.flow) {
      const next = sessionToSnapshot(session) as LiveSnapshot
      next.epoch = snap.epoch
      next.seq = snap.seq
      snap = next
    }
  }
  if (!snapshotShouldReplace(snap, lastSnap)) return false
  lastSnap = snap
  if (!isWatchMode()) {
    try {
      localStorage.setItem(SNAP_KEY, JSON.stringify(snap))
    } catch {
      /* ignore quota */
    }
  }
  snapListeners.forEach((fn) => fn(snap))
  return true
}

function emit(env: Envelope): void {
  if (env.kind === 'snap') {
    applySnap(env.snap)
    return
  }
  if (!env.cmd?.id || seenCommands.has(env.cmd.id)) return
  seenCommands.add(env.cmd.id)
  if (seenCommands.size > 80) {
    const first = seenCommands.values().next().value
    if (first) seenCommands.delete(first)
  }
  cmdListeners.forEach((fn) => fn(env.cmd))
}

function getBc(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null
  if (!bc) {
    bc = new BroadcastChannel(BC_NAME)
    bc.addEventListener('message', (ev: MessageEvent<Envelope>) => {
      if (ev.data?.kind === 'snap' || ev.data?.kind === 'cmd') emit(ev.data)
    })
  }
  return bc
}

function isMissingRelation(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false
  const message = error.message ?? ''
  return (
    error.code === 'PGRST205' ||
    error.code === '42P01' ||
    /could not find the table|does not exist|schema cache/i.test(message)
  )
}

/** Kella jaoks: viimane seis jääb kehtima, pausi lõppaeg tiksub kohalikult. */
export function snapshotIsFresh(snap: LiveSnapshot | null, now = Date.now()): snap is LiveSnapshot {
  if (!snap || snap.flow === 'idle') return false
  if (snap.flow === 'resting' && snap.restEndsAt && snap.restEndsAt > now - 4000) return true
  if (snap.flow === 'ready' || snap.flow === 'active' || snap.flow === 'pick' || snap.flow === 'sauna') {
    return true
  }
  return now - snap.at < 120000
}

export function readStoredSnapshot(): LiveSnapshot | null {
  if (lastSnap) return lastSnap
  if (isWatchMode()) return null
  try {
    const raw = localStorage.getItem(SNAP_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as LiveSnapshot
    if (parsed?.v === 1) {
      lastSnap = parsed
      return parsed
    }
    return null
  } catch {
    return null
  }
}

export function getLatestLiveSnapshot(): LiveSnapshot | null {
  return lastSnap ?? readStoredSnapshot()
}

export function liveFromState(state: unknown): LiveSnapshot | null {
  if (!state || typeof state !== 'object') return null
  const snap = (state as { __live?: LiveSnapshot }).__live
  return snap?.v === 1 ? snap : null
}

/** Taasta kella/telefoni seanss pärast lehe uuesti avamist, ilma uut epoch'i loomata. */
export function hydrateLiveSnapshot(snap: LiveSnapshot | null | undefined): LiveSnapshot | null {
  if (!snap || snap.v !== 1) return lastSnap
  applySnap(snap)
  return lastSnap
}

async function persistCloud(snap: LiveSnapshot): Promise<void> {
  if (!isCloudEnabled() || !currentUserId) return
  const supabase = getSupabase()

  if (!tableMissing) {
    try {
      const { data, error: readError } = await supabase
        .from(TABLE)
        .select('snap')
        .eq('user_id', currentUserId)
        .maybeSingle()
      if (readError && isMissingRelation(readError)) {
        tableMissing = true
      } else {
        const existingSnap = data?.snap as LiveSnapshot | undefined
        if (existingSnap?.v === 1 && !snapshotShouldReplace(snap, existingSnap)) {
          return
        }
        const { error } = await supabase.from(TABLE).upsert(
          {
            user_id: currentUserId,
            snap,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'user_id' },
        )
        if (error && isMissingRelation(error)) tableMissing = true
      }
    } catch {
      /* võrk */
    }
  }

  try {
    const { data } = await supabase
      .from('user_app_state')
      .select('state')
      .eq('user_id', currentUserId)
      .maybeSingle()
    const existing =
      data?.state && typeof data.state === 'object' ? (data.state as Record<string, unknown>) : {}
    const existingLive = liveFromState(existing)
    if (existingLive && !snapshotShouldReplace(snap, existingLive)) return
    await supabase.from('user_app_state').upsert(
      {
        user_id: currentUserId,
        state: { ...existing, __live: snap },
      },
      { onConflict: 'user_id' },
    )
  } catch {
    /* ignore */
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null
let pendingPersist: LiveSnapshot | null = null

function schedulePersist(snap: LiveSnapshot): void {
  pendingPersist = snap
  if (persistTimer != null) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    const next = pendingPersist
    pendingPersist = null
    if (next) void persistCloud(next)
  }, 250)
}

function flushPersist(): void {
  if (persistTimer != null) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  const next = pendingPersist
  pendingPersist = null
  if (next) void persistCloud(next)
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushPersist)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPersist()
  })
}

export async function pullRemoteSnapshot(userId?: string | null): Promise<LiveSnapshot | null> {
  const uid = userId ?? currentUserId
  if (!isCloudEnabled() || !uid) return readStoredSnapshot()
  const supabase = getSupabase()
  const candidates: LiveSnapshot[] = []

  if (!tableMissing) {
    try {
      const { data, error } = await supabase.from(TABLE).select('snap').eq('user_id', uid).maybeSingle()
      if (error) {
        if (isMissingRelation(error)) tableMissing = true
      } else if (data?.snap && (data.snap as LiveSnapshot).v === 1) {
        candidates.push(data.snap as LiveSnapshot)
      }
    } catch {
      /* ignore */
    }
  }

  try {
    const { data } = await supabase.from('user_app_state').select('state').eq('user_id', uid).maybeSingle()
    const snap = liveFromState(data?.state)
    if (snap) candidates.push(snap)
  } catch {
    /* ignore */
  }

  let best: LiveSnapshot | null = null
  for (const snap of candidates) {
    if (snapshotShouldReplace(snap, best)) best = snap
  }
  if (best) applySnap(best)
  return lastSnap ?? readStoredSnapshot()
}

export async function connectLiveRemote(userId: string | null): Promise<void> {
  getBc()
  window.addEventListener('storage', onStorage)
  currentUserId = userId

  if (!isCloudEnabled() || !userId) {
    if (supabaseChannel && isCloudEnabled()) {
      void getSupabase().removeChannel(supabaseChannel)
    }
    supabaseChannel = null
    return
  }

  const supabase = getSupabase()
  if (supabaseChannel) {
    void supabase.removeChannel(supabaseChannel)
    supabaseChannel = null
  }

  const channel = supabase.channel(`salakivi-live-${userId}`, {
    config: { broadcast: { ack: false, self: false }, presence: { key: userId } },
  })
  const live = channel as unknown as {
    on: (type: string, filter: { event: string }, fn: (payload: { payload?: Envelope }) => void) => void
    subscribe: (cb?: (status: string) => void) => Promise<unknown>
    send: RealtimeChannel['send']
    track?: (state: Record<string, unknown>) => Promise<unknown>
  }
  live.on('broadcast', { event: 'live' }, (payload) => {
    const env = payload.payload
    if (env?.kind === 'snap' || env?.kind === 'cmd') emit(env)
  })
  await live.subscribe((status) => {
    if (status === 'SUBSCRIBED') void pullRemoteSnapshot(userId)
  })
  supabaseChannel = channel
  void pullRemoteSnapshot(userId)
}

function onStorage(ev: StorageEvent): void {
  if (ev.key === SNAP_KEY && ev.newValue) {
    try {
      emit({ kind: 'snap', snap: JSON.parse(ev.newValue) as LiveSnapshot })
    } catch {
      /* ignore */
    }
  }
  if (ev.key === CMD_KEY && ev.newValue) {
    try {
      emit({ kind: 'cmd', cmd: JSON.parse(ev.newValue) as LiveCommand })
    } catch {
      /* ignore */
    }
  }
}

export function publishSnapshot(snap: LiveSnapshot): void {
  const sameDay = Boolean(lastSnap?.dateKey && snap.dateKey && lastSnap.dateKey === snap.dateKey)
  const epoch = snap.epoch ?? (sameDay ? lastSnap?.epoch : undefined) ?? Date.now()
  const stamped: LiveSnapshot = { ...snap, epoch, seq: ++publishSeq, at: Date.now() }
  const liveIncoming =
    stamped.flow === 'pick' ||
    stamped.flow === 'ready' ||
    stamped.flow === 'active' ||
    stamped.flow === 'resting'
  const idleCurrent = !lastSnap || lastSnap.flow === 'idle' || lastSnap.flow === 'sauna'
  const newDay = snapshotDateRank(stamped.dateKey, lastSnap?.dateKey) > 0
  if (lastSnap && !newDay && !(liveIncoming && idleCurrent) && !snapshotShouldReplace(stamped, lastSnap)) return
  applySnap(stamped)
  getBc()?.postMessage({ kind: 'snap', snap: stamped } satisfies Envelope)
  void supabaseChannel?.send({
    type: 'broadcast',
    event: 'live',
    payload: { kind: 'snap', snap: stamped },
  })
  schedulePersist(stamped)
}

export function sendCommand(
  type: LiveCommand['type'],
  meta?: { rev?: number; slot?: number; index?: number },
): void {
  const cmd: LiveCommand = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    type,
    at: Date.now(),
    rev: meta?.rev,
    slot: meta?.slot,
    index: meta?.index,
  }
  try {
    localStorage.setItem(CMD_KEY, JSON.stringify(cmd))
  } catch {
    /* ignore */
  }
  getBc()?.postMessage({ kind: 'cmd', cmd } satisfies Envelope)
  emit({ kind: 'cmd', cmd })
  void supabaseChannel?.send({
    type: 'broadcast',
    event: 'live',
    payload: { kind: 'cmd', cmd },
  })
}

/** Kell: rakenda käsk kohapeal ja kirjuta pilve — telefon lukus olles JS ei tiksu. */
export function dispatchWatchCommand(
  type: LiveCommand['type'],
  extra?: { slot?: number; index?: number },
): void {
  if (type === 'sync' || type === 'stop' || type === 'finish-exercise') {
    sendCommand(type)
    return
  }
  const snap = getLatestLiveSnapshot()
  if (
    snap?.session &&
    snap.flow !== 'sauna' &&
    snap.flow !== 'idle' &&
    (snap.flow !== 'pick' || type === 'start' || type === 'pick-index')
  ) {
    const next = applySessionCommand(snap.session, type, Date.now(), extra)
    if (next !== snap.session) {
      sendCommand(type, { rev: next.rev, slot: extra?.slot, index: extra?.index })
      publishSnapshot(sessionToSnapshot(next))
      return
    }
  }
  sendCommand(type, extra)
}

export function subscribeSnapshot(onSnap: (snap: LiveSnapshot) => void): () => void {
  snapListeners.add(onSnap)
  const stored = readStoredSnapshot()
  if (stored) onSnap(stored)
  return () => {
    snapListeners.delete(onSnap)
  }
}

export function subscribeCommands(onCmd: (cmd: LiveCommand) => void): () => void {
  cmdListeners.add(onCmd)
  return () => {
    cmdListeners.delete(onCmd)
  }
}

export type LiveEnvelope = Envelope

/** Apple Watch ntfy / toor-websocket: võta käsk või seis vastu. */
export function ingestLiveEnvelope(env: unknown): void {
  if (!env || typeof env !== 'object') return
  const rec = env as Envelope
  if (rec.kind === 'snap' && rec.snap?.v === 1) {
    emit(rec)
    return
  }
  if (rec.kind === 'cmd' && rec.cmd?.id && rec.cmd.type) emit(rec)
}
