import type { DayLog, ExerciseLog, SetLog } from '../types'
import { afterSetAction } from '../workoutFlow'

export interface SessionExercise {
  id: string
  name: string
  restSeconds: number
}

export interface LiveSession {
  v: 2
  dateKey: string
  flow: 'idle' | 'pick' | 'ready' | 'active' | 'resting' | 'sauna'
  selected: number[]
  activeSlot: number
  log: DayLog
  restEndsAt?: number
  restSeconds: number
  restHint: string
  restNext: string
  pendingAfterRest: 'ready' | 'pick'
  sessionStartedAt: number | null
  workMs: number
  restMs: number
  setStartedAt: number | null
  lastTehtudAt: number | null
  planName: string
  exercises: SessionExercise[]
  /** Iga Start/Tehtud/pausi-vahe. Vanem telefoni seis ei tohi uuemate käskude peale kirjutada. */
  rev?: number
  /** Viimane kasutaja tegevus (mitte 400 ms republish). Uuem valik võidab kella vana Starti. */
  actedAt?: number
}

function findExerciseLog(log: DayLog, exerciseId: string): ExerciseLog | undefined {
  return log.exercises.find((entry) => entry.exerciseId === exerciseId)
}

export function completedSetCount(log?: DayLog | null): number {
  if (!log) return 0
  return log.exercises.reduce((n, ex) => n + ex.sets.filter((s) => s.completed).length, 0)
}

function withRev(prev: LiveSession, next: LiveSession, now = Date.now()): LiveSession {
  if (next === prev) return prev
  return { ...next, rev: (prev.rev ?? 0) + 1, actedAt: now }
}

function nextIncompleteSet(log: DayLog, exerciseId: string): number {
  const sets = findExerciseLog(log, exerciseId)?.sets ?? []
  const idx = sets.findIndex((s) => !s.completed)
  return idx === -1 ? sets.length : idx
}

function isExerciseDone(log: DayLog, exerciseId: string): boolean {
  const entry = findExerciseLog(log, exerciseId)
  if (!entry) return false
  if (entry.finishedEarly) return true
  return Boolean(entry.sets.length && entry.sets.every((s) => s.completed))
}

/** Tühi nimekiri ei ole "kõik tehtud" — muidu 3. harjutusest minnakse valesse Sauna.
 *  Ainult tänase kava harjutused. Vanad logi-read ei tohi päeva lõpetamist blokeerida. */
export function allExercisesDone(log: DayLog, exercises: { id: string }[]): boolean {
  if (!exercises.length) return false
  return exercises.every((ex) => isExerciseDone(log, ex.id))
}

export function remainingCatalog(
  log: DayLog,
  exercises: SessionExercise[],
): { index: number; name: string; left: number; weightKg?: number }[] {
  const rows: { index: number; name: string; left: number; weightKg?: number }[] = []
  exercises.forEach((ex, index) => {
    if (isExerciseDone(log, ex.id)) return
    const entry = findExerciseLog(log, ex.id)
    const left = entry ? entry.sets.filter((s) => !s.completed).length : 4
    const next = entry?.sets.find((s) => !s.completed)
    rows.push({
      index,
      name: ex.name,
      left,
      weightKg: next && next.weightKg > 0 ? next.weightKg : undefined,
    })
  })
  return rows
}

/** Sauna, millel on tegemata harjutusi, avatakse uuesti valikusse — välja arvatud kui päev on juba lõpetatud. */
export function reopenIncompleteSession(session: LiveSession): LiveSession {
  if (session.flow !== 'sauna' && session.flow !== 'idle') return session
  if (allExercisesDone(session.log, session.exercises)) return session
  if (session.log.finishedAt) return session
  return {
    ...session,
    flow: 'pick',
    selected: [],
    activeSlot: 0,
    restEndsAt: undefined,
    log: { ...session.log, finishedAt: undefined, stoppedEarly: undefined },
  }
}

/** Ainult need valitud indeksid, millel on veel seeriaid. */
export function openSelectedIndexes(session: LiveSession): number[] {
  const out: number[] = []
  const seen = new Set<number>()
  for (const index of session.selected) {
    if (seen.has(index)) continue
    const ex = session.exercises[index]
    if (!ex || isExerciseDone(session.log, ex.id)) continue
    seen.add(index)
    out.push(index)
    if (out.length >= 2) break
  }
  return out
}

/**
 * Lõpetatud paar ei tohi jääda valikusse — muidu Start käivitab 1. harjutuse
 * uuesti ja Tehtud 3. harjutuse juures ei tee midagi.
 */
export function sanitizeLiveSession(session: LiveSession): LiveSession {
  const reopened = reopenIncompleteSession(session)
  const selected = openSelectedIndexes(reopened)
  let flow = reopened.flow
  let activeSlot = selected.length === 0 ? 0 : Math.min(Math.max(0, reopened.activeSlot), selected.length - 1)
  if (selected.length === 0 && (flow === 'ready' || flow === 'active' || flow === 'resting')) {
    if (!allExercisesDone(reopened.log, reopened.exercises)) flow = 'pick'
  }
  const sameSelected =
    selected.length === reopened.selected.length &&
    selected.every((value, i) => value === reopened.selected[i])
  if (reopened === session && flow === session.flow && activeSlot === session.activeSlot && sameSelected) {
    return session
  }
  return {
    ...reopened,
    selected,
    activeSlot,
    flow,
    restEndsAt: flow === 'resting' ? reopened.restEndsAt : undefined,
  }
}

function firstOpenIndexes(session: LiveSession, limit = 1): number[] {
  const open: number[] = []
  for (let i = 0; i < session.exercises.length && open.length < limit; i++) {
    const ex = session.exercises[i]
    if (ex && !isExerciseDone(session.log, ex.id)) open.push(i)
  }
  return open
}

function remainingSetParts(
  log: DayLog,
  items: SessionExercise[],
): { name: string; left: number }[] {
  return items
    .map((ex) => {
      if (isExerciseDone(log, ex.id)) return null
      const left = findExerciseLog(log, ex.id)?.sets.filter((s) => !s.completed).length ?? 0
      return left > 0 ? { name: ex.name, left } : null
    })
    .filter((part): part is { name: string; left: number } => part !== null)
}

function remainingSetsHint(log: DayLog, items: SessionExercise[]): string {
  const parts = remainingSetParts(log, items)
  if (parts.length === 0) return 'Seeriad tehtud'
  return parts
    .map((p) => `${p.name} · ${p.left} ${p.left === 1 ? 'seeria' : 'seeriat'}`)
    .join('\n')
}

function selectedExercises(session: LiveSession): SessionExercise[] {
  return session.selected
    .map((index) => session.exercises[index])
    .filter((ex): ex is SessionExercise => Boolean(ex))
}

function ensureSelectedLogs(session: LiveSession): LiveSession {
  let exercises = session.log.exercises
  let changed = false
  const template = exercises.find((row) => row.sets.length > 0)
  const fallbackSets: SetLog[] = template
    ? template.sets.map((s) => ({ ...s, completed: false }))
    : [{ machineId: '', weightKg: 0, reps: 0, completed: false }]
  for (const index of session.selected) {
    const ex = session.exercises[index]
    if (!ex) continue
    const entry = findExerciseLog({ ...session.log, exercises }, ex.id)
    if (entry && entry.sets.length > 0) continue
    const row: ExerciseLog = {
      exerciseId: ex.id,
      sets: fallbackSets.map((s) => ({ ...s })),
    }
    exercises = entry
      ? exercises.map((item) => (item.exerciseId === ex.id ? row : item))
      : [...exercises, row]
    changed = true
  }
  return changed ? { ...session, log: { ...session.log, exercises } } : session
}

function markSetComplete(exerciseId: string, si: number, log: DayLog): DayLog {
  return {
    ...log,
    exercises: log.exercises.map((ex) =>
      ex.exerciseId !== exerciseId
        ? ex
        : {
            ...ex,
            sets: ex.sets.map((s, i) => (i === si ? { ...s, completed: true } : s)),
          },
    ),
  }
}

function recordStart(session: LiveSession, now: number): LiveSession {
  let restMs = session.restMs
  let lastTehtudAt = session.lastTehtudAt
  if (lastTehtudAt != null) {
    restMs += now - lastTehtudAt
    lastTehtudAt = null
  }
  const startedAt =
    session.sessionStartedAt ??
    (session.log.startedAt ? Date.parse(session.log.startedAt) : now)
  return {
    ...session,
    sessionStartedAt: startedAt,
    restMs,
    lastTehtudAt,
    setStartedAt: now,
    flow: 'active',
    log: {
      ...session.log,
      startedAt: session.log.startedAt ?? new Date(startedAt).toISOString(),
    },
  }
}

function recordTehtud(session: LiveSession, now: number): LiveSession {
  let workMs = session.workMs
  if (session.setStartedAt != null) workMs += now - session.setStartedAt
  return {
    ...session,
    workMs,
    setStartedAt: null,
    lastTehtudAt: now,
  }
}

function startRest(session: LiveSession, pause: number, nextLog: DayLog, nextSlot: number, now: number): LiveSession {
  const selected = selectedExercises(session)
  const nextEx = session.exercises[session.selected[nextSlot]]
  const hint = remainingSetsHint(nextLog, selected)
  const nextName = nextEx?.name ?? ''
  const nextHint = nextName ? `Järgmisena: ${nextName}` : ''
  const endsAt = now + pause * 1000
  return {
    ...session,
    log: nextLog,
    restSeconds: pause,
    restHint: hint,
    restNext: nextHint,
    restEndsAt: endsAt,
    pendingAfterRest: 'ready',
    activeSlot: nextSlot,
    flow: 'resting',
  }
}

function endRest(session: LiveSession): LiveSession {
  if (session.pendingAfterRest === 'pick') {
    return {
      ...session,
      restEndsAt: undefined,
      selected: [],
      activeSlot: 0,
      flow: 'pick',
    }
  }
  return {
    ...session,
    restEndsAt: undefined,
    flow: 'ready',
  }
}

function recoverStuckActive(session: LiveSession, now: number): LiveSession {
  const next = sanitizeLiveSession(session)
  if (next.selected.length > 0) {
    return { ...next, activeSlot: 0, flow: 'ready' }
  }
  if (allExercisesDone(next.log, next.exercises)) return finishSession(next, now)
  return { ...next, selected: [], activeSlot: 0, flow: 'pick' }
}

function applyTehtud(session: LiveSession, now: number): LiveSession {
  if (session.flow !== 'active') return recoverStuckActive(session, now)
  const currentExIndex = session.selected[session.activeSlot] ?? session.selected[0]
  const currentEx = currentExIndex !== undefined ? session.exercises[currentExIndex] : undefined
  const setIndex = currentEx ? nextIncompleteSet(session.log, currentEx.id) : 0
  const currentSet: SetLog | undefined = currentEx
    ? findExerciseLog(session.log, currentEx.id)?.sets[setIndex]
    : undefined
  if (!currentEx || !currentSet) return recoverStuckActive(session, now)

  let next = recordTehtud(session, now)
  const nextLog = markSetComplete(currentEx.id, setIndex, next.log)
  const pause = Math.max(0, currentEx.restSeconds)
  const thisDone = isExerciseDone(nextLog, currentEx.id)
  const otherSlot = session.activeSlot === 0 ? 1 : 0
  const otherExercise =
    session.selected.length === 2 ? session.exercises[session.selected[otherSlot]] : undefined
  const otherStillOpen = otherExercise ? !isExerciseDone(nextLog, otherExercise.id) : false
  const thisCompleted = findExerciseLog(nextLog, currentEx.id)?.sets.filter((s) => s.completed).length ?? 0
  const otherCompleted = otherExercise
    ? findExerciseLog(nextLog, otherExercise.id)?.sets.filter((s) => s.completed).length ?? 0
    : 0
  const action = afterSetAction({
    selectedLength: session.selected.length,
    activeSlot: session.activeSlot,
    otherSlot,
    thisCompleted,
    otherCompleted,
    thisDone,
    otherStillOpen,
    allDone: allExercisesDone(nextLog, session.exercises),
  })

  if (action.kind === 'sauna' && allExercisesDone(nextLog, session.exercises)) {
    return finishSession({ ...next, log: nextLog }, now)
  }

  next = { ...next, log: nextLog }

  if (action.kind !== 'continue') {
    return {
      ...next,
      selected: [],
      activeSlot: 0,
      flow: 'pick',
    }
  }

  if (!action.rest || pause <= 0) {
    return {
      ...next,
      activeSlot: action.nextSlot,
      flow: 'ready',
    }
  }

  return startRest(next, pause, nextLog, action.nextSlot, now)
}

function finishSession(session: LiveSession, now: number): LiveSession {
  let workMs = session.workMs
  if (session.setStartedAt != null) workMs += now - session.setStartedAt
  let restMs = session.restMs
  if (session.lastTehtudAt != null) restMs += now - session.lastTehtudAt
  const started =
    session.sessionStartedAt != null
      ? new Date(session.sessionStartedAt).toISOString()
      : session.log.startedAt ?? new Date(now).toISOString()
  return {
    ...session,
    workMs,
    restMs,
    setStartedAt: null,
    lastTehtudAt: null,
    flow: 'sauna',
    restEndsAt: undefined,
    log: {
      ...session.log,
      startedAt: started,
      finishedAt: new Date(now).toISOString(),
      workMs,
      restMs,
    },
  }
}

export function applySessionCommand(
  session: LiveSession,
  type: 'start' | 'tehtud' | 'skip-rest' | 'select-slot' | 'pick-index' | 'finish-exercise' | 'stop' | 'sync',
  now = Date.now(),
  extra?: { slot?: number; index?: number },
): LiveSession {
  session = sanitizeLiveSession(session)
  if (type === 'sync' || type === 'stop' || type === 'finish-exercise') return session
  if (type === 'pick-index') {
    const index = extra?.index
    if (index == null || index < 0 || !session.exercises[index]) return session
    const ex = session.exercises[index]
    if (!ex || isExerciseDone(session.log, ex.id)) return session
    if (session.flow === 'sauna' || session.flow === 'idle') return session
    const kept = openSelectedIndexes({ ...session, selected: session.selected.filter((i) => i !== index) })
    const selected =
      session.flow === 'pick'
        ? [...(kept.length >= 2 ? kept.slice(-1) : kept), index]
        : [index]
    return withRev(
      session,
      {
        ...session,
        selected,
        activeSlot: 0,
        flow: 'pick',
        restEndsAt: undefined,
        setStartedAt: null,
      },
      now,
    )
  }
  if (type === 'select-slot') {
    const slot = extra?.slot
    if (slot !== 0 && slot !== 1) return session
    if (session.selected[slot] === undefined) return session
    if (session.flow !== 'ready' && session.flow !== 'resting') return session
    let next = session
    if (next.flow === 'resting') next = endRest(next)
    return withRev(session, { ...next, activeSlot: slot, flow: 'ready' }, now)
  }
  if (type === 'start') {
    let next = session
    if (next.flow === 'pick' && next.selected.length === 0) {
      if (completedSetCount(next.log) > 0) return session
      const open = firstOpenIndexes(next, 1)
      if (open.length) next = { ...next, selected: open, activeSlot: 0 }
    }
    if (next.flow === 'pick' && next.selected.length > 0) next = { ...next, flow: 'ready' }
    if (next.flow === 'resting') next = endRest(next)
    if (next.flow !== 'ready') return session
    next = ensureSelectedLogs(next)
    return withRev(session, recordStart(next, now), now)
  }
  if (type === 'tehtud') return withRev(session, applyTehtud(session, now), now)
  if (type === 'skip-rest') {
    if (session.flow !== 'resting') return session
    return withRev(session, endRest(session), now)
  }
  return session
}

export function sessionToSnapshot(session: LiveSession): {
  v: 1
  at: number
  dateKey: string
  flow: LiveSession['flow']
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
  weightKg?: number
  activeSlot?: number
  pairChoices?: { slot: number; name: string; left: number; weightKg?: number }[]
  session: LiveSession
} {
  session = sanitizeLiveSession(session)
  const currentExIndex = session.selected[session.activeSlot] ?? session.selected[0]
  const currentEx = currentExIndex !== undefined ? session.exercises[currentExIndex] : undefined
  const other =
    session.selected.length === 2
      ? session.exercises[session.selected[session.activeSlot === 0 ? 1 : 0]]
      : undefined
  const selected = selectedExercises(session)
  const setIndex = currentEx ? nextIncompleteSet(session.log, currentEx.id) : 0
  const currentSet = currentEx ? findExerciseLog(session.log, currentEx.id)?.sets[setIndex] : undefined
  return {
    v: 1,
    at: Date.now(),
    dateKey: session.dateKey,
    flow: session.flow,
    planName: session.planName,
    exerciseName: currentEx?.name,
    otherName: other?.name,
    setNumber: currentEx ? setIndex + 1 : undefined,
    totalRounds: currentEx
      ? findExerciseLog(session.log, currentEx.id)?.sets.length
      : undefined,
    remainingHint: remainingSetsHint(session.log, selected.length ? selected : session.exercises),
    remainingParts: remainingSetParts(session.log, selected.length ? selected : session.exercises),
    nextHint: session.restNext || undefined,
    restSeconds: session.restSeconds,
    restEndsAt: session.restEndsAt,
    remainingSets: currentEx
      ? findExerciseLog(session.log, currentEx.id)?.sets.filter((s) => !s.completed).length
      : undefined,
    weightKg: currentSet?.weightKg,
    activeSlot: session.activeSlot,
    pairChoices: session.selected.map((index, slot) => {
      const ex = session.exercises[index]
      const entry = ex ? findExerciseLog(session.log, ex.id) : undefined
      const left = entry?.sets.filter((s) => !s.completed).length ?? 0
      const nextSet = entry?.sets.find((s) => !s.completed)
      return {
        slot,
        name: ex?.name ?? `Harjutus ${slot + 1}`,
        left,
        weightKg: nextSet?.weightKg,
      }
    }),
    session,
  }
}

export type RankedSnapshot = {
  v?: number
  flow?: LiveSession['flow']
  dateKey?: string
  epoch?: number
  seq?: number
  at?: number
  session?: LiveSession
  pairChoices?: { slot: number; name: string; left: number; weightKg?: number }[]
}

function snapshotRev(snap: RankedSnapshot | null | undefined): number {
  return snap?.session?.rev ?? 0
}

function snapshotSets(snap: RankedSnapshot | null | undefined): number {
  return completedSetCount(snap?.session?.log)
}

function isWorkingFlow(flow?: LiveSession['flow']): boolean {
  return flow === 'ready' || flow === 'active' || flow === 'resting'
}

function openSelectionKey(
  snap: RankedSnapshot | null | undefined,
  logOverride?: DayLog,
): string {
  const session = snap?.session
  if (!session) {
    return (snap?.pairChoices ?? []).map((part) => `${part.slot}:${part.name}`).join('|')
  }
  return openSelectedIndexes({ ...session, log: logOverride ?? session.log }).join(',')
}

/** Telefoni värske toksamine uuele harjutusele võidab kella vana Starti; vana valikuekraan ei visake seeriat katki. */
export function incomingPickShouldTakeOver(
  incoming: RankedSnapshot | null | undefined,
  current: RankedSnapshot | null | undefined,
): boolean {
  if (!incoming || incoming.flow !== 'pick' || !isWorkingFlow(current?.flow)) return false
  const inOpen = openSelectionKey(incoming, current?.session?.log)
  if (!inOpen) return false
  if (inOpen === openSelectionKey(current)) return false
  const inAct = incoming.session?.actedAt ?? 0
  const curAct = current?.session?.actedAt ?? 0
  return inAct > curAct + 80
}

/** Telefoni uus harjutusvalik — mitte juba lõpetatud paar, mis veel ready'na tiksub. */
function incomingHasOpenSelection(incoming: RankedSnapshot, current: RankedSnapshot): boolean {
  return openSelectionCount(incoming, current.session?.log) > 0
}

function openSelectionCount(
  snap: RankedSnapshot | null | undefined,
  logOverride?: DayLog,
): number {
  const session = snap?.session
  if (session) {
    const log = logOverride ?? session.log
    return openSelectedIndexes({ ...session, log }).length
  }
  return snap?.pairChoices?.length ?? 0
}

/** YYYY-MM-DD: uus treeningpäev võidab vana, vana ei tohi uut üle kirjutada. */
export function snapshotDateRank(incoming?: string, current?: string): number {
  const a = incoming && /^\d{4}-\d{2}-\d{2}$/.test(incoming) ? incoming : ''
  const b = current && /^\d{4}-\d{2}-\d{2}$/.test(current) ? current : ''
  if (!a || !b || a === b) return 0
  return a > b ? 1 : -1
}

/**
 * Uus treeningpäev võidab alati. Sama päeva sees võidavad tehtud seeriad,
 * siis rev (käsud) — mitte teise seadme uus boot-epoch ega värskem timestamp vanal seisul.
 */
export function snapshotShouldReplace(
  incoming: RankedSnapshot | null | undefined,
  current: RankedSnapshot | null | undefined,
): boolean {
  if (!incoming || incoming.v !== 1) return false
  if (!current) return true
  const dayCmp = snapshotDateRank(incoming.dateKey, current.dateKey)
  if (dayCmp !== 0) return dayCmp > 0
  if (current.session && !incoming.session) return false
  if (
    current.flow === 'sauna' &&
    current.session?.log.finishedAt &&
    incoming.flow !== 'sauna' &&
    incoming.flow !== 'idle' &&
    snapshotSets(incoming) <= snapshotSets(current)
  ) {
    return false
  }
  if (
    incoming.flow === 'sauna' &&
    current.flow !== 'sauna' &&
    incoming.session &&
    !allExercisesDone(incoming.session.log, incoming.session.exercises) &&
    !incoming.session.log.finishedAt
  ) {
    return false
  }
  if (
    incoming.flow === 'pick' &&
    current.flow === 'pick' &&
    openSelectionCount(incoming, current.session?.log) === 0 &&
    openSelectionCount(current) > 0 &&
    snapshotSets(incoming) <= snapshotSets(current) &&
    snapshotRev(incoming) <= snapshotRev(current)
  ) {
    return false
  }
  const inSets = snapshotSets(incoming)
  const curSets = snapshotSets(current)
  if (incoming.flow === 'idle' && curSets > inSets) return false

  const sameDay = incoming.dateKey === current.dateKey
  if (inSets !== curSets) return inSets > curSets

  const inAct = incoming.session?.actedAt ?? 0
  const curAct = current.session?.actedAt ?? 0
  if (sameDay && (inAct > 0 || curAct > 0) && inAct !== curAct) {
    return inAct > curAct
  }

  if (sameDay && incoming.flow === 'pick' && isWorkingFlow(current.flow)) {
    return incomingPickShouldTakeOver(incoming, current)
  }

  const inRev = snapshotRev(incoming)
  const curRev = snapshotRev(current)
  if (
    sameDay &&
    current.flow === 'pick' &&
    isWorkingFlow(incoming.flow) &&
    incomingHasOpenSelection(incoming, current)
  ) {
    return true
  }
  if (inRev !== curRev) return inRev > curRev
  if (sameDay && current.flow === 'pick' && isWorkingFlow(incoming.flow) && !incomingHasOpenSelection(incoming, current)) {
    return false
  }

  const inEpoch = incoming.epoch ?? 0
  const curEpoch = current.epoch ?? 0
  if (inEpoch !== curEpoch) {
    if (sameDay && isWorkingFlow(current.flow) && !isWorkingFlow(incoming.flow) && incoming.flow !== 'sauna') {
      return false
    }
    if (
      sameDay &&
      incoming.flow === 'pick' &&
      current.flow === 'pick' &&
      openSelectionCount(current) > 0 &&
      openSelectionCount(incoming, current.session?.log) === 0
    ) {
      return false
    }
    return inEpoch > curEpoch
  }

  const dt = (incoming.at ?? 0) - (current.at ?? 0)
  if (dt > 80) return true
  if (dt < -80) return false

  const inSeq = incoming.seq ?? 0
  const curSeq = current.seq ?? 0
  if (inSeq !== curSeq) return inSeq > curSeq
  return dt >= 0
}

export function isPhoneLikelyAsleep(snap: { at: number } | null, now = Date.now()): boolean {
  if (!snap) return true
  return now - snap.at > 2200
}
