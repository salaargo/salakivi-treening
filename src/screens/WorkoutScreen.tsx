import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AppState, DayLog, ExerciseLog, ExerciseTemplate, SetLog } from '../types'
import { formatDayMonth, parseDateKey, weekdayFull } from '../dates'
import {
  addMachineToExercise,
  getExercisesForDate,
  getPlanForDate,
  getPhaseProgress,
  isPlaceholderWorkout,
  lastWeightForMachine,
  weightForSelectedMachine,
} from '../storage'
import { isGenericStarterPlan, isUnnamedExerciseName, isUnnamedPlan } from '../seed/starterState'
import { createMachine, exerciseRounds, getMachine, getPrimaryMachine } from '../exercises'
import { suggestedWeight } from '../phases'
import { RestTimer } from '../components/RestTimer'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { afterSetAction } from '../workoutFlow'
import { publishSnapshot, pullRemoteSnapshot, subscribeCommands, subscribeSnapshot, snapshotIsAhead, getLatestLiveSnapshot, type LiveCommand } from '../live/remote'
import type { LiveSession } from '../live/sessionEngine'
import {
  completedSetCount,
  openSelectedIndexes,
  reopenIncompleteSession,
  sanitizeLiveSession,
  sessionToSnapshot,
} from '../live/sessionEngine'
import { isWatchMode, lockPortrait, useScreenWakeLock } from '../orientation'
import { clearRestSession, loadRestSession, saveRestSession } from '../restSession'
import { useWorkoutKeepAlive } from '../keepAlive'
import { bootWorkout, dayLogInProgress, mergeDayLogs } from '../workoutResume'

interface WorkoutScreenProps {
  state: AppState
  dateKey: string
  onBack: () => void
  onGoSettings?: (planId?: string) => void
  onFinish: () => void
  onUpdateLog: (log: DayLog) => void
  onChangeState: (next: AppState) => void
  onRegisterLiveLog?: (getter: (() => DayLog | null) | null) => void
  onRegisterStop?: (fn: (() => void) | null) => void
  compact?: boolean
}

interface AddPinkForm {
  exIndex: number
  setIndex: number
  name: string
  baseWeightKg: string
}

type Flow = 'pick' | 'ready' | 'active' | 'resting' | 'sauna'

function buildExerciseLog(
  ex: ExerciseTemplate,
  phase: AppState['phases'][number],
  state: AppState,
  dateKey: string,
): ExerciseLog {
  const machine = getPrimaryMachine(ex)
  return {
    exerciseId: ex.id,
    name: ex.name,
    sets: Array.from({ length: exerciseRounds(ex) }, () => ({
      machineId: machine.id,
      weightKg: weightForSelectedMachine(state, ex, machine.id, dateKey, phase),
      reps: phase.setsMin,
      completed: false,
    })),
  }
}

function logMatchesExercises(existing: DayLog, exercises: ExerciseTemplate[]): boolean {
  if (existing.exercises.length !== exercises.length) return false
  return exercises.every((ex, index) => existing.exercises[index]?.exerciseId === ex.id)
}

function findExerciseLog(log: DayLog, exerciseId: string): ExerciseLog | undefined {
  return log.exercises.find((entry) => entry.exerciseId === exerciseId)
}

function buildInitialLog(state: AppState, dateKey: string): DayLog | null {
  const plan = getPlanForDate(state, dateKey)
  if (!plan) return null
  const exercises = getExercisesForDate(state, dateKey)
  if (!exercises.length) return null

  const progress = getPhaseProgress(state, dateKey)
  const phase = progress.phase

  const existing = state.logs[dateKey]
  if (
    existing &&
    existing.planId === plan.id &&
    existing.phaseId === phase.id &&
    logMatchesExercises(existing, exercises)
  ) {
    return existing
  }

  return {
    dateKey,
    planId: plan.id,
    phaseId: phase.id,
    exercises: exercises.map((ex) => buildExerciseLog(ex, phase, state, dateKey)),
  }
}

function completedCount(log: DayLog, exerciseId: string): number {
  return findExerciseLog(log, exerciseId)?.sets.filter((s) => s.completed).length ?? 0
}

function isExerciseDone(log: DayLog, exerciseId: string): boolean {
  const entry = findExerciseLog(log, exerciseId)
  if (!entry) return false
  if (entry.finishedEarly) return true
  return Boolean(entry.sets.length && entry.sets.every((s) => s.completed))
}

function allExercisesDone(log: DayLog, exercises: ExerciseTemplate[]): boolean {
  if (!exercises.length) return false
  return exercises.every((ex) => isExerciseDone(log, ex.id))
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  if (h > 0) return `${h} h ${m} min ${String(s).padStart(2, '0')} s`
  if (m > 0) return `${m} min ${String(s).padStart(2, '0')} s`
  return `${s} s`
}

function workoutTotalMs(log: DayLog): number {
  if (log.startedAt && log.finishedAt) {
    const start = Date.parse(log.startedAt)
    const end = Date.parse(log.finishedAt)
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) return end - start
  }
  return Math.max(0, (log.workMs ?? 0) + (log.restMs ?? 0))
}

function nextIncompleteSet(log: DayLog, exerciseId: string): number {
  const sets = findExerciseLog(log, exerciseId)?.sets ?? []
  const idx = sets.findIndex((s) => !s.completed)
  return idx === -1 ? sets.length : idx
}

function remainingSetParts(
  log: DayLog,
  items: { id: string; name: string }[],
): { name: string; left: number }[] {
  return items
    .map((ex) => {
      if (isExerciseDone(log, ex.id)) return null
      const left = findExerciseLog(log, ex.id)?.sets.filter((s) => !s.completed).length ?? 0
      return left > 0 ? { name: ex.name, left } : null
    })
    .filter((part): part is { name: string; left: number } => part !== null)
}

function remainingSetsHint(
  log: DayLog,
  items: { id: string; name: string }[],
): string {
  const parts = remainingSetParts(log, items)
  if (parts.length === 0) return 'Seeriad tehtud'
  return parts
    .map((p) => `${p.name} · ${p.left} ${p.left === 1 ? 'seeria' : 'seeriat'}`)
    .join('\n')
}

export function WorkoutScreen({
  state,
  dateKey,
  onBack,
  onGoSettings,
  onFinish,
  onUpdateLog,
  onChangeState,
  onRegisterLiveLog,
  onRegisterStop,
  compact = false,
}: WorkoutScreenProps) {
  const date = parseDateKey(dateKey)
  const weekday = date.getDay() as 0 | 1 | 2 | 3 | 4 | 5 | 6
  const plan = getPlanForDate(state, dateKey)
  const progress = plan ? getPhaseProgress(state, dateKey) : null
  const phase = progress?.phase ?? null
  const liveExercises = useMemo(
    () => getExercisesForDate(state, dateKey),
    [state, dateKey],
  )

  const restoredRest = loadRestSession(dateKey)
  const [boot] = useState(() =>
    bootWorkout({
      dateKey,
      log: buildInitialLog(state, dateKey),
      exercises: getExercisesForDate(state, dateKey),
      snap: getLatestLiveSnapshot(),
      rest: restoredRest,
    }),
  )
  const [log, setLog] = useState<DayLog | null>(() => boot.log)
  const [flow, setFlow] = useState<Flow>(() => boot.flow)
  const [selected, setSelected] = useState<number[]>(() => boot.selected)
  const [activeSlot, setActiveSlot] = useState(() => boot.activeSlot)
  const [restSeconds, setRestSeconds] = useState(boot.restSeconds)
  const [restHint, setRestHint] = useState(boot.restHint)
  const [restNext, setRestNext] = useState(boot.restNext)
  const [restEndsAt, setRestEndsAt] = useState<number | null>(boot.restEndsAt)
  const [showSetMenu, setShowSetMenu] = useState(false)
  const [addPink, setAddPink] = useState<AddPinkForm | null>(null)
  const [confirm, setConfirm] = useState<null | 'abort-set' | 'abort-exercise'>(null)
  const keepAlive = Boolean(
    plan && (flow === 'pick' || flow === 'ready' || flow === 'active' || flow === 'resting'),
  )
  useScreenWakeLock(keepAlive)
  useWorkoutKeepAlive(keepAlive)

  useLayoutEffect(() => {
    void lockPortrait()
    return () => {
      try {
        screen.orientation?.unlock?.()
      } catch {
        /* ignore */
      }
    }
  }, [])

  const publishNowRef = useRef<() => void>(() => {})

  const longPressTimer = useRef<number | null>(null)
  const longPressFired = useRef(false)
  const tehtudArmed = useRef(false)
  const pendingAfterRest = useRef<'ready' | 'pick'>(boot.pendingAfterRest)
  const sessionStartedAt = useRef<number | null>(boot.sessionStartedAt)
  const setStartedAt = useRef<number | null>(boot.setStartedAt)
  const lastTehtudAt = useRef<number | null>(boot.lastTehtudAt)
  const lastPublishAt = useRef(0)
  const liveEpochRef = useRef(boot.epoch)
  const sessionRevRef = useRef(boot.rev)
  const flowRef = useRef(flow)
  const logRef = useRef(log)
  const selectedRef = useRef(selected)
  const activeSlotRef = useRef(activeSlot)
  flowRef.current = flow
  logRef.current = log
  selectedRef.current = selected
  activeSlotRef.current = activeSlot
  const workMsAcc = useRef(boot.workMs)
  const restMsAcc = useRef(boot.restMs)
  const commandRef = useRef({
    flow: 'pick' as Flow,
    onStart: () => {},
    onBeginStart: () => false as boolean,
    onTehtud: () => {},
    onSkipRest: () => {},
    onFinishEarly: () => {},
    onSelectSlot: (_slot: number) => {},
    onPickIndex: (_index: number) => {},
  })
  const pauseWorkoutRef = useRef<() => void>(() => {})
  const pickHoldUntil = useRef(0)

  const commitLog = useCallback(
    (next: DayLog) => {
      setLog(next)
      onUpdateLog(next)
    },
    [onUpdateLog],
  )

  const hydrateSession = useCallback(
    (s: LiveSession, epoch?: number) => {
      const incoming = sanitizeLiveSession(reopenIncompleteSession(s))
      const local = logRef.current
      const logToUse = local ? mergeDayLogs(local, incoming.log) : incoming.log
      const cleaned = sanitizeLiveSession({ ...incoming, log: logToUse })
      const localWorking =
        flowRef.current === 'ready' || flowRef.current === 'active' || flowRef.current === 'resting'
      if (
        localWorking &&
        (cleaned.flow === 'pick' || cleaned.flow === 'idle') &&
        completedSetCount(logToUse) <= completedSetCount(local)
      ) {
        return
      }
      sessionRevRef.current = Math.max(incoming.rev ?? 0, sessionRevRef.current)
      if (epoch != null) liveEpochRef.current = epoch
      commitLog(logToUse)
      let nextFlow: Flow = cleaned.flow === 'idle' ? 'pick' : cleaned.flow
      let nextRestEnds = cleaned.restEndsAt ?? null
      let nextSelected = cleaned.selected
      let nextSlot = cleaned.activeSlot
      const localOpen = openSelectedIndexes({
        ...cleaned,
        selected: selectedRef.current,
        log: logToUse,
      })
      if (nextFlow === 'pick' && nextSelected.length === 0 && localOpen.length > 0 && flowRef.current === 'pick') {
        nextSelected = localOpen
        nextSlot = activeSlotRef.current < localOpen.length ? activeSlotRef.current : 0
      }
      if (nextFlow === 'sauna' && !allExercisesDone(logToUse, liveExercises) && !logToUse.finishedAt) {
        nextFlow = 'pick'
        nextSelected = []
        nextSlot = 0
      }
      if (nextFlow === 'resting' && (!nextRestEnds || nextRestEnds <= Date.now())) {
        nextFlow = cleaned.pendingAfterRest === 'pick' ? 'pick' : 'ready'
        nextRestEnds = null
        if (nextFlow === 'pick') {
          nextSelected = []
          nextSlot = 0
        }
      }
      setFlow(nextFlow)
      setSelected(nextSelected)
      setActiveSlot(nextSlot)
      setRestSeconds(cleaned.restSeconds)
      setRestHint(cleaned.restHint)
      setRestNext(cleaned.restNext)
      setRestEndsAt(nextRestEnds)
      pendingAfterRest.current = cleaned.pendingAfterRest
      sessionStartedAt.current = cleaned.sessionStartedAt
      workMsAcc.current = cleaned.workMs
      restMsAcc.current = cleaned.restMs
      setStartedAt.current = cleaned.setStartedAt
      lastTehtudAt.current = cleaned.lastTehtudAt
    },
    [commitLog, liveExercises],
  )

  function bumpSessionRev() {
    sessionRevRef.current += 1
  }

  const onBackRef = useRef(onBack)
  onBackRef.current = onBack

  useEffect(() => {
    window.history.pushState({ salakiviWorkout: dateKey }, '')
    const onPop = () => {
      pauseWorkoutRef.current()
      onBackRef.current()
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [dateKey])

  function handleLeave() {
    pauseWorkoutRef.current()
    if (
      window.history.state &&
      (window.history.state as { salakiviWorkout?: string }).salakiviWorkout === dateKey
    ) {
      window.history.replaceState(null, '')
    }
    onBackRef.current()
  }

  useEffect(() => {
    if (boot.log && (dayLogInProgress(boot.log) || boot.log.finishedAt)) {
      onUpdateLog(boot.log)
    }
    if (boot.flow === 'resting' && boot.restEndsAt) {
      saveRestSession({
        dateKey,
        endsAt: boot.restEndsAt,
        durationSeconds: boot.restSeconds,
        hint: boot.restHint,
        next: boot.restNext,
        pending: boot.pendingAfterRest,
        selected: boot.selected,
        activeSlot: boot.activeSlot,
      })
    }
    // Ainult esimesel avamisel — taasta pilve/kella seanss App state'i.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!onRegisterLiveLog) return
    onRegisterLiveLog(() => {
      if (!log) return null
      const now = Date.now()
      let workMs = workMsAcc.current
      let restMs = restMsAcc.current
      if (setStartedAt.current !== null) {
        workMs += now - setStartedAt.current
      }
      if (lastTehtudAt.current !== null) {
        restMs += now - lastTehtudAt.current
      }
      const started =
        sessionStartedAt.current !== null
          ? new Date(sessionStartedAt.current).toISOString()
          : log.startedAt ?? new Date(now).toISOString()
      return {
        ...log,
        startedAt: started,
        finishedAt: undefined,
        stoppedEarly: undefined,
        workMs,
        restMs,
      }
    })
    return () => onRegisterLiveLog(null)
  }, [log, onRegisterLiveLog])

  useEffect(() => {
    if (!onRegisterStop) return
    const started = Boolean(log?.startedAt) || completedSetCount(log) > 0
    if (flow === 'sauna' || (flow === 'pick' && !started)) {
      onRegisterStop(null)
      return
    }
    onRegisterStop(() => pauseWorkoutRef.current())
    return () => onRegisterStop(null)
  }, [flow, log, onRegisterStop])

  useEffect(() => {
    const rebuilt = buildInitialLog(state, dateKey)
    if (!rebuilt || !log) return
    if (!logMatchesExercises(log, liveExercises)) {
      commitLog({
        ...rebuilt,
        startedAt: log.startedAt ?? rebuilt.startedAt,
        workMs: log.workMs ?? rebuilt.workMs,
        restMs: log.restMs ?? rebuilt.restMs,
        exercises: rebuilt.exercises.map((ex) => {
          const prev = log.exercises.find((entry) => entry.exerciseId === ex.exerciseId)
          return prev ?? ex
        }),
      })
    }
  }, [state, dateKey, liveExercises, log, commitLog])

  const endRest = useCallback(() => {
    sessionRevRef.current += 1
    clearRestSession()
    setRestEndsAt(null)
    if (pendingAfterRest.current === 'pick') {
      setSelected([])
      setActiveSlot(0)
      setFlow('pick')
      return
    }
    setFlow('ready')
  }, [])

  useEffect(() => {
    if (restEndsAt && restEndsAt <= Date.now() && flow === 'resting') endRest()
  }, [endRest, flow, restEndsAt])

  useEffect(() => {
    const onWake = () => {
      if (document.visibilityState === 'hidden') return
      void lockPortrait()
      const remote = getLatestLiveSnapshot()
      if (
        snapshotIsAhead(
          remote,
          sessionRevRef.current,
          completedSetCount(logRef.current),
          flowRef.current,
        )
      ) {
        return
      }
      const saved = loadRestSession(dateKey)
      if (!saved) return
      setRestEndsAt(saved.endsAt)
      setRestSeconds(saved.durationSeconds)
      setRestHint(saved.hint)
      setRestNext(saved.next)
      pendingAfterRest.current = saved.pending
      setSelected(saved.selected)
      setActiveSlot(saved.activeSlot)
      if (saved.endsAt <= Date.now()) endRest()
      else setFlow('resting')
    }
    document.addEventListener('visibilitychange', onWake)
    window.addEventListener('focus', onWake)
    window.addEventListener('pageshow', onWake)
    window.addEventListener('online', onWake)
    return () => {
      document.removeEventListener('visibilitychange', onWake)
      window.removeEventListener('focus', onWake)
      window.removeEventListener('pageshow', onWake)
      window.removeEventListener('online', onWake)
    }
  }, [dateKey, endRest])

  useEffect(() => {
    if (isWatchMode()) return
    return subscribeSnapshot((snap) => {
      if (
        Date.now() < pickHoldUntil.current &&
        flowRef.current === 'pick' &&
        (snap.flow === 'ready' || snap.flow === 'active' || snap.flow === 'resting') &&
        (snap.session?.rev ?? 0) <= sessionRevRef.current
      ) {
        return
      }
      if (
        Date.now() < pickHoldUntil.current &&
        flowRef.current === 'pick' &&
        snap.flow === 'pick' &&
        (snap.session?.selected.length ?? 0) === 0 &&
        selectedRef.current.length > 0
      ) {
        return
      }
      if (
        snapshotIsAhead(
          snap,
          sessionRevRef.current,
          completedSetCount(logRef.current),
          flowRef.current,
        )
      ) {
        if (snap.dateKey && snap.dateKey !== dateKey) return
        hydrateSession(snap.session!, snap.epoch)
      }
    })
  }, [dateKey, hydrateSession])

  useEffect(() => {
    if (isWatchMode()) return
    let cancelled = false
    void pullRemoteSnapshot().then((snap) => {
      if (cancelled) return
      if (snap?.dateKey === dateKey) {
        if (snap.epoch) liveEpochRef.current = snap.epoch
        if (
          snap.session &&
          snapshotIsAhead(
            snap,
            sessionRevRef.current,
            completedSetCount(logRef.current),
            flowRef.current,
          )
        ) {
          hydrateSession(snap.session, snap.epoch)
        }
      }
    })
    return () => {
      cancelled = true
    }
  }, [dateKey, hydrateSession])

  function extendRest(seconds: number) {
    setRestEndsAt((t) => {
      const next = (t ?? Date.now()) + seconds * 1000
      const session = loadRestSession(dateKey)
      if (session) saveRestSession({ ...session, endsAt: next, durationSeconds: session.durationSeconds + seconds })
      return next
    })
    setRestSeconds((s) => s + seconds)
  }

  const currentExIndex = selected[activeSlot] ?? selected[0]
  const currentEx: ExerciseTemplate | undefined =
    currentExIndex !== undefined ? liveExercises[currentExIndex] : undefined
  const currentLog = currentEx && log ? findExerciseLog(log, currentEx.id) : undefined
  const setIndex = currentEx && log ? nextIncompleteSet(log, currentEx.id) : 0
  const currentSet: SetLog | undefined = currentLog?.sets[setIndex]
  const setNumber = setIndex + 1
  const currentMachine =
    currentEx && currentSet
      ? getMachine(currentEx, currentSet.machineId) ?? getPrimaryMachine(currentEx)
      : null
  const totalRounds = currentEx ? exerciseRounds(currentEx) : 0

  const remainingExercises = useMemo(() => {
    if (!log) return []
    return liveExercises
      .map((ex, index) => ({ ex, index }))
      .filter(({ ex }) => !isExerciseDone(log, ex.id))
  }, [log, liveExercises])

  const selectedExercises = useMemo(
    () =>
      selected
        .map((index) => liveExercises[index])
        .filter((ex): ex is ExerciseTemplate => Boolean(ex)),
    [selected, liveExercises],
  )

  useEffect(() => {
    if (isWatchMode()) return
    const publish = (_evenIfHidden = false) => {
      if (!log) return
      const session = sanitizeLiveSession({
        v: 2,
        dateKey,
        flow,
        selected,
        activeSlot,
        log,
        restEndsAt: restEndsAt ?? undefined,
        restSeconds,
        restHint,
        restNext,
        pendingAfterRest: pendingAfterRest.current,
        sessionStartedAt: sessionStartedAt.current,
        workMs: workMsAcc.current,
        restMs: restMsAcc.current,
        setStartedAt: setStartedAt.current,
        lastTehtudAt: lastTehtudAt.current,
        planName: plan?.name ?? '',
        rev: sessionRevRef.current,
        exercises: liveExercises.map((e) => ({
          id: e.id,
          name: e.name,
          restSeconds: e.restSeconds,
        })),
      })
      lastPublishAt.current = Date.now()
      const published = sessionToSnapshot(session) as import('../live/remote').LiveSnapshot
      published.epoch = liveEpochRef.current
      published.machineName = currentMachine?.name
      publishSnapshot(published)
    }
    publishNowRef.current = publish
    publish()
    const id = window.setInterval(publish, 400)
    const catchUpFromWatch = () => {
      void pullRemoteSnapshot().then((snap) => {
        if (snap?.dateKey === dateKey && snap.epoch) liveEpochRef.current = snap.epoch
        if (
          snap?.dateKey === dateKey &&
          snap.session &&
          snapshotIsAhead(
            snap,
            sessionRevRef.current,
            completedSetCount(logRef.current),
            flowRef.current,
          )
        ) {
          hydrateSession(snap.session, snap.epoch)
        }
      })
    }
    catchUpFromWatch()
    const catchId = window.setInterval(catchUpFromWatch, 600)
    const onWake = () => {
      if (document.visibilityState === 'hidden') return
      catchUpFromWatch()
    }
    const flushPublish = () => publish(true)
    const onHide = () => {
      if (document.visibilityState === 'hidden') flushPublish()
    }
    document.addEventListener('visibilitychange', onWake)
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('focus', onWake)
    window.addEventListener('pageshow', onWake)
    window.addEventListener('pagehide', flushPublish)
    return () => {
      window.clearInterval(id)
      window.clearInterval(catchId)
      document.removeEventListener('visibilitychange', onWake)
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('focus', onWake)
      window.removeEventListener('pageshow', onWake)
      window.removeEventListener('pagehide', flushPublish)
    }
  }, [
    flow,
    dateKey,
    selected,
    activeSlot,
    log,
    restSeconds,
    restEndsAt,
    restNext,
    currentMachine?.name,
    restHint,
    liveExercises,
    hydrateSession,
  ])

  useEffect(() => {
    return () => {
      if (isWatchMode()) return
      if (flowRef.current === 'sauna') {
        publishSnapshot({ v: 1, at: Date.now(), epoch: Date.now(), dateKey, flow: 'idle' })
      }
    }
  }, [dateKey])

  useEffect(() => {
    const hydrateFromCloud = () => {
      void pullRemoteSnapshot().then((snap) => {
        if (
          snap?.dateKey === dateKey &&
          snap.session &&
          snapshotIsAhead(
            snap,
            sessionRevRef.current,
            completedSetCount(logRef.current),
            flowRef.current,
          )
        ) {
          hydrateSession(snap.session, snap.epoch)
        }
      })
    }
    return subscribeCommands((cmd: LiveCommand) => {
      const handlers = commandRef.current
      if (cmd.rev != null && sessionRevRef.current >= cmd.rev) return
      if (cmd.type === 'sync') {
        const remote = getLatestLiveSnapshot()
        if (
          snapshotIsAhead(
            remote,
            sessionRevRef.current,
            completedSetCount(logRef.current),
            flowRef.current,
          )
        ) {
          if (remote?.session) hydrateSession(remote.session, remote.epoch)
          return
        }
        publishNowRef.current()
        return
      }
      const remote = getLatestLiveSnapshot()
      if (cmd.rev != null && remote?.session && (remote.session.rev ?? 0) >= cmd.rev) {
        if (
          snapshotIsAhead(
            remote,
            sessionRevRef.current,
            completedSetCount(logRef.current),
            flowRef.current,
          )
        ) {
          hydrateSession(remote.session, remote.epoch)
          return
        }
      }
      let applied = false
      if (cmd.type === 'start' && handlers.flow === 'pick') {
        applied = handlers.onBeginStart()
      }
      if (cmd.type === 'start' && (handlers.flow === 'ready' || handlers.flow === 'resting')) {
        handlers.onStart()
        applied = true
      }
      if (cmd.type === 'tehtud' && handlers.flow === 'active') {
        handlers.onTehtud()
        applied = true
      }
      if (cmd.type === 'skip-rest' && handlers.flow === 'resting') {
        handlers.onSkipRest()
        applied = true
      }
      if (cmd.type === 'select-slot' && (cmd.slot === 0 || cmd.slot === 1)) {
        handlers.onSelectSlot(cmd.slot)
        applied = true
      }
      if (cmd.type === 'pick-index' && cmd.index != null) {
        handlers.onPickIndex(cmd.index)
        applied = true
      }
      if (cmd.type === 'finish-exercise' && (handlers.flow === 'ready' || handlers.flow === 'active')) {
        handlers.onFinishEarly()
        applied = true
      }
      if (!applied) hydrateFromCloud()
    })
  }, [dateKey, hydrateSession])

  if (!plan || !phase || !progress || !log || !liveExercises.length) {
    return (
      <div className="screen">
        <header className="topbar">
          <button type="button" className="btn btn-ghost" onClick={handleLeave} aria-label="Tagasi nädalasse">
            ← Nädal
          </button>
          <h2>Puhkepäev</h2>
        </header>
        <p className="muted pad">
          {!plan
            ? 'Sellel päeval pole treeningkava.'
            : 'Kaval puuduvad harjutused — lisa need seadetes.'}
        </p>
        <button type="button" className="btn btn-secondary full" onClick={handleLeave}>
          Tagasi nädalasse
        </button>
        {onGoSettings && (
          <button type="button" className="btn btn-primary full" onClick={() => onGoSettings(plan?.id)}>
            Ava seaded
          </button>
        )}
      </div>
    )
  }

  const dayLog = log
  const workoutHasWork = completedSetCount(dayLog) > 0

  function toggleSelect(index: number) {
    const exercise = liveExercises[index]
    if (!exercise || isExerciseDone(dayLog, exercise.id)) return
    pickHoldUntil.current = Date.now() + 12000
    bumpSessionRev()
    setSelected((prev) => {
      if (prev.includes(index)) return prev.filter((i) => i !== index)
      if (prev.length >= 2) return [prev[1], index]
      return [...prev, index]
    })
  }

  function openSelectedFromLog(): number[] {
    return selected.filter((index) => {
      const exercise = liveExercises[index]
      return Boolean(exercise && !isExerciseDone(dayLog, exercise.id))
    })
  }

  function beginSelected() {
    let nextSelected = openSelectedFromLog()
    if (nextSelected.length === 0) {
      if (workoutHasWork) return
      const next = remainingExercises[0]
      if (!next) return
      nextSelected = [next.index]
    }
    setSelected(nextSelected)
    pickHoldUntil.current = Date.now() + 12000
    bumpSessionRev()
    setActiveSlot(0)
    setFlow('ready')
  }

  function beginAndStartFromWatch(): boolean {
    let nextSelected = openSelectedFromLog()
    if (nextSelected.length === 0) {
      if (workoutHasWork) return false
      const next = remainingExercises[0]
      if (!next) return false
      nextSelected = [next.index]
    }
    setSelected(nextSelected)
    bumpSessionRev()
    setActiveSlot(0)
    recordStart()
    setFlow('active')
    return true
  }

  function finishDay() {
    bumpSessionRev()
    commitLog(withFinishStats(dayLog))
    setSelected([])
    setActiveSlot(0)
    setFlow('sauna')
  }

  function recordStart() {
    bumpSessionRev()
    const now = Date.now()
    if (sessionStartedAt.current === null) sessionStartedAt.current = now
    if (lastTehtudAt.current !== null) {
      restMsAcc.current += now - lastTehtudAt.current
      lastTehtudAt.current = null
    }
    setStartedAt.current = now
    if (!dayLog.startedAt) {
      commitLog({ ...dayLog, startedAt: new Date(sessionStartedAt.current).toISOString() })
    }
  }

  function recordTehtud() {
    const now = Date.now()
    if (setStartedAt.current !== null) {
      workMsAcc.current += now - setStartedAt.current
      setStartedAt.current = null
    }
    lastTehtudAt.current = now
  }

  function withFinishStats(next: DayLog): DayLog {
    const now = Date.now()
    if (setStartedAt.current !== null) {
      workMsAcc.current += now - setStartedAt.current
      setStartedAt.current = null
    }
    if (lastTehtudAt.current !== null) {
      restMsAcc.current += now - lastTehtudAt.current
      lastTehtudAt.current = null
    }
    const started =
      sessionStartedAt.current !== null
        ? new Date(sessionStartedAt.current).toISOString()
        : next.startedAt ?? new Date(now).toISOString()
    if (sessionStartedAt.current === null) sessionStartedAt.current = now
    return {
      ...next,
      startedAt: started,
      finishedAt: new Date(now).toISOString(),
      workMs: workMsAcc.current,
      restMs: restMsAcc.current,
    }
  }

  function abortCurrentSet() {
    bumpSessionRev()
    setStartedAt.current = null
    setConfirm(null)
    setFlow('ready')
  }

  function abortExerciseToPicker() {
    if (allExercisesDone(dayLog, liveExercises)) {
      bumpSessionRev()
      const finished = withFinishStats(dayLog)
      commitLog(finished)
      setConfirm(null)
      setShowSetMenu(false)
      setFlow('sauna')
      publishFlowNow('sauna', finished)
      return
    }
    forcePicker(dayLog)
  }

  function publishFlowNow(nextFlow: Flow, nextLog: DayLog, nextSelected: number[] = []) {
    const session = sanitizeLiveSession({
      v: 2,
      dateKey,
      flow: nextFlow,
      selected: nextSelected,
      activeSlot: 0,
      log: nextLog,
      restEndsAt: undefined,
      restSeconds,
      restHint: '',
      restNext: '',
      pendingAfterRest: 'ready',
      sessionStartedAt: sessionStartedAt.current,
      workMs: workMsAcc.current,
      restMs: restMsAcc.current,
      setStartedAt: null,
      lastTehtudAt: lastTehtudAt.current,
      planName: plan?.name ?? '',
      rev: sessionRevRef.current,
      exercises: liveExercises.map((e) => ({
        id: e.id,
        name: e.name,
        restSeconds: e.restSeconds,
      })),
    })
    const published = sessionToSnapshot(session) as import('../live/remote').LiveSnapshot
    published.epoch = liveEpochRef.current
    publishSnapshot(published)
  }

  function forcePicker(nextLog: DayLog) {
    bumpSessionRev()
    pickHoldUntil.current = Date.now() + 20000
    setStartedAt.current = null
    lastTehtudAt.current = null
    setConfirm(null)
    setShowSetMenu(false)
    clearRestSession()
    setRestEndsAt(null)
    setSelected([])
    setActiveSlot(0)
    commitLog(nextLog)
    setFlow('pick')
    publishFlowNow('pick', nextLog)
  }

  function pauseWorkout() {
    const next: DayLog = {
      ...dayLog,
      finishedAt: undefined,
      stoppedEarly: undefined,
      workMs: workMsAcc.current,
      restMs: restMsAcc.current,
    }
    if (allExercisesDone(next, liveExercises)) {
      bumpSessionRev()
      const finished = withFinishStats(next)
      commitLog(finished)
      setFlow('sauna')
      publishFlowNow('sauna', finished)
      return
    }
    forcePicker(next)
  }
  pauseWorkoutRef.current = pauseWorkout

  function goToPicker() {
    if (flow === 'active') {
      setConfirm('abort-set')
      return
    }
    if (allExercisesDone(dayLog, liveExercises)) {
      bumpSessionRev()
      const finished = withFinishStats(dayLog)
      commitLog(finished)
      setFlow('sauna')
      publishFlowNow('sauna', finished)
      return
    }
    forcePicker({
      ...dayLog,
      finishedAt: undefined,
      stoppedEarly: undefined,
      workMs: workMsAcc.current,
      restMs: restMsAcc.current,
    })
  }

  function handleFinishEarly() {
    setConfirm('abort-exercise')
  }

  function markSetComplete(exerciseId: string, si: number, next: DayLog): DayLog {
    return {
      ...next,
      exercises: next.exercises.map((ex) =>
        ex.exerciseId !== exerciseId
          ? ex
          : {
              ...ex,
              sets: ex.sets.map((s, i) => (i === si ? { ...s, completed: true } : s)),
            },
      ),
    }
  }

  function startRest(pause: number, nextLog: DayLog, nextSlot: number) {
    const nextEx = liveExercises[selected[nextSlot]]
    const hint = remainingSetsHint(nextLog, selectedExercises)
    const nextName = nextEx?.name ?? currentEx?.name ?? ''
    const nextHint = nextName ? `Järgmisena: ${nextName}` : ''
    const endsAt = Date.now() + pause * 1000
    setRestSeconds(pause)
    setRestHint(hint)
    setRestNext(nextHint)
    setRestEndsAt(endsAt)
    pendingAfterRest.current = 'ready'
    setActiveSlot(nextSlot)
    saveRestSession({
      dateKey,
      endsAt,
      durationSeconds: pause,
      hint,
      next: nextHint,
      pending: 'ready',
      selected,
      activeSlot: nextSlot,
    })
    setFlow('resting')
  }

  function handleTehtud() {
    if (!currentEx || !currentSet) {
      bumpSessionRev()
      const stillOpen = openSelectedFromLog().filter((index) => index !== currentExIndex)
      if (stillOpen.length > 0) {
        setSelected(stillOpen)
        setActiveSlot(0)
        setFlow('ready')
        return
      }
      setSelected([])
      setActiveSlot(0)
      setFlow(allExercisesDone(dayLog, liveExercises) ? 'sauna' : 'pick')
      return
    }
    bumpSessionRev()

    recordTehtud()
    const next = markSetComplete(currentEx.id, setIndex, dayLog)
    const pause = Math.max(0, currentEx.restSeconds)
    const thisDone = isExerciseDone(next, currentEx.id)
    const otherSlot = activeSlot === 0 ? 1 : 0
    const otherExercise = selected.length === 2 ? liveExercises[selected[otherSlot]] : undefined
    const otherStillOpen = otherExercise ? !isExerciseDone(next, otherExercise.id) : false
    const thisCompleted = findExerciseLog(next, currentEx.id)?.sets.filter((s) => s.completed).length ?? 0
    const otherCompleted = otherExercise
      ? findExerciseLog(next, otherExercise.id)?.sets.filter((s) => s.completed).length ?? 0
      : 0
    const action = afterSetAction({
      selectedLength: selected.length,
      activeSlot,
      otherSlot,
      thisCompleted,
      otherCompleted,
      thisDone,
      otherStillOpen,
      allDone: allExercisesDone(next, liveExercises),
    })

    if (action.kind === 'sauna' && allExercisesDone(next, liveExercises)) {
      commitLog(withFinishStats(next))
      setFlow('sauna')
      return
    }

    commitLog(next)

    if (action.kind !== 'continue') {
      setSelected([])
      setActiveSlot(0)
      setFlow('pick')
      return
    }

    if (!action.rest || pause <= 0) {
      setActiveSlot(action.nextSlot)
      setFlow('ready')
      return
    }

    startRest(pause, next, action.nextSlot)
  }

  function jumpToSet(n: number) {
    if (!currentEx) return
    const logged = findExerciseLog(dayLog, currentEx.id)
    if (!logged) return
    const targetIndex = Math.max(0, Math.min(n - 1, logged.sets.length - 1))
    const next: DayLog = {
      ...dayLog,
      exercises: dayLog.exercises.map((ex) =>
        ex.exerciseId !== currentEx.id
          ? ex
          : {
              ...ex,
              sets: ex.sets.map((s, i) => ({
                ...s,
                completed: i < targetIndex,
              })),
              finishedEarly: false,
            },
      ),
    }
    commitLog(next)
    setShowSetMenu(false)
    setFlow('ready')
  }

  function patchSet(exerciseId: string, si: number, patch: Partial<SetLog>) {
    const next: DayLog = {
      ...dayLog,
      exercises: dayLog.exercises.map((ex) =>
        ex.exerciseId !== exerciseId
          ? ex
          : {
              ...ex,
              sets: ex.sets.map((s, i) => {
                if (i === si) return { ...s, ...patch }
                if (i > si && !s.completed) return { ...s, ...patch }
                return s
              }),
            },
      ),
    }
    commitLog(next)
  }

  function switchSetMachine(exerciseId: string, si: number, machineId: string) {
    if (!phase) return
    const ex = liveExercises.find((item) => item.id === exerciseId)
    if (!ex) return
    if (machineId === '__add__') {
      const exIndex = liveExercises.findIndex((item) => item.id === exerciseId)
      setAddPink({ exIndex, setIndex: si, name: '', baseWeightKg: '' })
      return
    }
    const m = getMachine(ex, machineId) ?? getPrimaryMachine(ex)
    const weight = weightForSelectedMachine(state, ex, m.id, dateKey, phase)
    patchSet(exerciseId, si, { machineId: m.id, weightKg: weight })
  }

  function saveNewPink() {
    if (!addPink || !phase) return
    const name = addPink.name.trim()
    const base = Number(addPink.baseWeightKg)
    if (!name || !Number.isFinite(base) || base < 0) return
    const ex = liveExercises[addPink.exIndex]
    if (!ex) return
    const m = createMachine(name, base)
    onChangeState(addMachineToExercise(state, ex.id, m))
    const weight = suggestedWeight(m.baseWeightKg, phase.weightMultiplier)
    patchSet(ex.id, addPink.setIndex, { machineId: m.id, weightKg: weight })
    setAddPink(null)
  }

  function clearLongPress() {
    if (longPressTimer.current !== null) {
      window.clearTimeout(longPressTimer.current)
      longPressTimer.current = null
    }
  }

  function onStartPointerDown() {
    longPressFired.current = false
    tehtudArmed.current = false
    longPressTimer.current = window.setTimeout(() => {
      longPressFired.current = true
      setShowSetMenu(true)
    }, 550)
  }

  function onStartPointerUp() {
    clearLongPress()
    if (longPressFired.current) return
    if (flow !== 'ready' && flow !== 'resting') return
    const open = openSelectedFromLog()
    if (open.length === 0) {
      beginAndStartFromWatch()
      return
    }
    if (open.length !== selected.length || open.some((value, i) => value !== selected[i])) {
      setSelected(open)
      setActiveSlot(0)
    }
    if (flow === 'resting') {
      clearRestSession()
      setRestEndsAt(null)
      pendingAfterRest.current = 'ready'
    }
    recordStart()
    tehtudArmed.current = false
    setFlow('active')
  }

  function onTehtudPointerDown() {
    tehtudArmed.current = true
  }

  function onTehtudPointerUp() {
    if (!tehtudArmed.current) return
    tehtudArmed.current = false
    if (flow !== 'active') return
    handleTehtud()
  }

  function onTehtudPointerCancel() {
    tehtudArmed.current = false
  }

  commandRef.current = {
    flow,
    onStart: onStartPointerUp,
    onBeginStart: beginAndStartFromWatch,
    onTehtud: handleTehtud,
    onSkipRest: endRest,
    onFinishEarly: handleFinishEarly,
    onSelectSlot: (slot: number) => {
      if (flow === 'active') return
      if (flow === 'resting') endRest()
      else bumpSessionRev()
      setActiveSlot(slot)
    },
    onPickIndex: (index: number) => {
      const exercise = liveExercises[index]
      if (!exercise || isExerciseDone(dayLog, exercise.id)) return
      if (flow !== 'pick') return
      bumpSessionRev()
      setSelected((prev) => {
        const open = prev.filter((i) => {
          if (i === index) return false
          const item = liveExercises[i]
          return Boolean(item && !isExerciseDone(dayLog, item.id))
        })
        const kept = open.length >= 2 ? open.slice(-1) : open
        if (kept.includes(index)) return kept
        return [...kept, index]
      })
      setActiveSlot(0)
      setFlow('pick')
    },
  }

  if (flow === 'sauna') {
    const totalMs = workoutTotalMs(dayLog)
    const workMs = dayLog.workMs ?? 0
    const restMs = Math.max(0, totalMs - workMs)
    const missed = liveExercises.filter((ex) => !isExerciseDone(dayLog, ex.id))
    return (
      <div className="screen sauna-screen">
        <header className="topbar">
          <button type="button" className="btn btn-ghost" onClick={handleLeave} aria-label="Tagasi nädalasse">
            ← Nädal
          </button>
          <h2>{plan.name}</h2>
        </header>
        <div className="sauna-hero">
          <p className="sauna-word">{missed.length ? 'Peatatud' : 'Sauna!'}</p>
          <p className="muted">
            {missed.length
              ? 'Tänane treening on lõpetatud. Tegemata harjutused on logis punased.'
              : 'Selle päeva treeningud on läbi.'}
          </p>

          {missed.length > 0 && (
            <ul className="missed-list">
              {missed.map((ex) => {
                const doneSets = completedCount(dayLog, ex.id)
                const total = findExerciseLog(dayLog, ex.id)?.sets.length ?? exerciseRounds(ex)
                return (
                  <li key={ex.id} className="missed-row">
                    <span className="missed-mark">✕</span>
                    <div>
                      <p className="plan-name">{ex.name}</p>
                      <p className="muted small">
                        Tegemata · {doneSets}/{total} seeriat
                      </p>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}

          <div className="sauna-stats">
            <div className="sauna-stat-row">
              <span className="muted">Kogu trenn</span>
              <strong>{formatDuration(totalMs)}</strong>
            </div>
            <div className="sauna-stat-row">
              <span className="muted">Harjutused</span>
              <strong>{formatDuration(workMs)}</strong>
            </div>
            <div className="sauna-stat-row">
              <span className="muted">Pausid</span>
              <strong>{formatDuration(restMs)}</strong>
            </div>
          </div>

          {missed.length > 0 && (
            <button
              type="button"
              className="btn btn-primary full"
              onClick={() => {
                bumpSessionRev()
                commitLog({ ...dayLog, finishedAt: undefined, stoppedEarly: undefined })
                setSelected([])
                setActiveSlot(0)
                setFlow('pick')
              }}
            >
              Jätka treeningut
            </button>
          )}
          <button
            type="button"
            className="btn btn-hero"
            onClick={() => {
              if (!dayLog.finishedAt) commitLog(withFinishStats(dayLog))
              onFinish()
            }}
          >
            Valmis
          </button>
        </div>
      </div>
    )
  }

  if (flow === 'pick') {
    const placeholder = isPlaceholderWorkout(state, dateKey)
    const needsNames = isUnnamedPlan(plan)
    return (
      <div className="screen workout-screen">
        <header className="topbar">
          <button type="button" className="btn btn-ghost btn-back" onClick={handleLeave} aria-label="Tagasi nädalasse">
            ← Nädal
          </button>
          <div className="topbar-title">
            <h2>{plan.name}</h2>
            <p className="muted small">
              {weekdayFull(weekday)} · {formatDayMonth(date)}
            </p>
          </div>
        </header>

        {needsNames ? (
          <div className="wrong-plan-banner">
            <p className="plan-name">Nimed kadusid, kava struktuur on alles</p>
            <p className="muted small">
              Eelmise kolmapäeva {liveExercises.length} harjutust on logis, aga nimed kirjutati üle.
              Ava Seaded → {plan.name} ja kirjuta nimed. All on eelmise trenni raskused.
            </p>
          </div>
        ) : placeholder ? (
          <div className="wrong-plan-banner">
            <p className="plan-name">Need ei ole sinu harjutused</p>
            <p className="muted small">
              See on näidiskava (Maastõste, Lat-tõmme…). Eelmise nädala kava võetakse tagasi, kui see on
              ajaloos olemas. Muidu pane harjutused Seadetes ise tagasi.
            </p>
          </div>
        ) : (
          <p className="muted pad">
            {workoutHasWork
              ? 'Vali ise järgmine harjutus, siis Start. Programm ei vali järgmist automaatselt.'
              : 'Toksa Starti, et alustada. Kui tahad kaks harjutust segamini, vali need enne.'}
          </p>
        )}

        {!placeholder && (
          <ul className="pick-list">
            {liveExercises.map((ex, index) => {
              const logged = findExerciseLog(dayLog, ex.id)
              const done = isExerciseDone(dayLog, ex.id)
              const doneSets = completedCount(dayLog, ex.id)
              const total = logged?.sets.length ?? exerciseRounds(ex)
              const isOn = selected.includes(index)
              const finishedEarly = Boolean(logged?.finishedEarly) && !done
              const earlyDone = Boolean(logged?.finishedEarly)
              const unnamed = isUnnamedExerciseName(ex.name)
              const machine = getPrimaryMachine(ex)
              const lastKg = lastWeightForMachine(state, ex, machine.id, dateKey)
              const title = unnamed
                ? lastKg != null
                  ? `Eelmine ${lastKg} kg`
                  : 'Nimeta harjutus'
                : ex.name
              return (
                <li key={ex.id}>
                  <button
                    type="button"
                    className={`pick-row ${isOn ? 'is-selected' : ''} ${done ? 'is-done' : ''} ${finishedEarly ? 'is-missed' : ''}`}
                    onClick={() => toggleSelect(index)}
                    disabled={done || needsNames}
                  >
                    <span className={`pick-check ${finishedEarly ? 'is-missed' : ''}`}>
                      {done ? '✓' : finishedEarly ? '✕' : isOn ? '●' : '○'}
                    </span>
                    <div>
                      <p className="plan-name">{title}</p>
                      <p className="muted small">
                        {unnamed
                          ? 'Pane nimi Seadetes'
                          : done
                            ? earlyDone
                              ? `Tehtud · ${doneSets}/${total} seeriat`
                              : 'Tehtud'
                            : `${doneSets}/${total} seeriat`}
                        {isOn && selected.length === 2
                          ? ` · segamini #${selected.indexOf(index) + 1}`
                          : ''}
                      </p>
                    </div>
                  </button>
                </li>
              )
            })}
          </ul>
        )}

        {remainingExercises.length === 0 && !placeholder && (
          <button type="button" className="btn btn-primary full" onClick={finishDay}>
            Lõpeta → Sauna!
          </button>
        )}
        {workoutHasWork && remainingExercises.length > 0 && !placeholder && !needsNames && (
          <button type="button" className="btn btn-secondary full" onClick={finishDay}>
            Lõpeta päev
          </button>
        )}

        <div className="tehtud-dock">
          <button type="button" className="btn btn-secondary full btn-exit-workout" onClick={handleLeave}>
            Tagasi nädalasse
          </button>
          {onGoSettings && (placeholder || needsNames || isGenericStarterPlan(plan)) && (
            <button type="button" className="btn btn-primary full" onClick={() => onGoSettings(plan.id)}>
              Ava seaded
            </button>
          )}
          {remainingExercises.length > 0 &&
            !placeholder &&
            !needsNames &&
            (selected.length > 0 || !workoutHasWork) && (
            <button type="button" className="btn btn-tehtud-lg watch-start" onClick={beginSelected}>
              {selected.length === 0
                ? `Start · ${remainingExercises[0].ex.name}`
                : selected.length === 2
                  ? 'Start · segamini'
                  : `Start · ${liveExercises[selected[0]]?.name ?? remainingExercises[0].ex.name}`}
            </button>
          )}
        </div>
      </div>
    )
  }

  const setsToShow =
    compact && currentLog
      ? currentLog.sets
          .map((set, si) => ({ set, si }))
          .filter(({ si }) => si === setIndex)
      : currentLog
        ? currentLog.sets.map((set, si) => ({ set, si }))
        : []

  return (
    <div className="screen workout-screen guided-workout">
      {(flow === 'ready' || flow === 'active' || flow === 'resting') && (
        <button
          type="button"
          className="btn-workout-abort"
          onClick={() => (flow === 'active' ? setConfirm('abort-exercise') : goToPicker())}
        >
          Katkesta
        </button>
      )}
      <header className="topbar">
        <button type="button" className="btn btn-ghost btn-back" onClick={handleLeave} aria-label="Tagasi nädalasse">
          ← Nädal
        </button>
        <div className="topbar-title">
          <h2>{currentEx?.name ?? plan.name}</h2>
          <p className="muted small">
            Seeria <strong>{setNumber}</strong> / {totalRounds}
            {selected.length === 2 ? ' · segamini' : ''}
          </p>
        </div>
      </header>

      {currentEx && currentLog && (
        <div className="guided-card">
          {selected.length === 2 && (
            <div className="mix-tabs">
              {selected.map((ei, slot) => (
                <button
                  key={ei}
                  type="button"
                  className={`mix-tab ${slot === activeSlot ? 'is-on' : ''}`}
                  onClick={() => {
                    if (flow === 'active') return
                    if (flow === 'resting') endRest()
                    else if (slot !== activeSlot) bumpSessionRev()
                    setActiveSlot(slot)
                  }}
                  disabled={flow === 'active'}
                >
                  {liveExercises[ei]?.name}
                </button>
              ))}
            </div>
          )}

          <h3 className="guided-title">{currentEx.name}</h3>

          {currentSet && currentMachine && (
            <div className="workout-now">
              <div className="workout-now-row">
                <span className="muted">Pink</span>
                <strong>
                  {currentMachine.name} ({currentMachine.baseWeightKg} kg baas)
                </strong>
              </div>
              <div className="workout-now-row">
                <span className="muted">Raskus</span>
                <strong>{currentSet.weightKg} kg</strong>
              </div>
              <div className="workout-now-row">
                <span className="muted">Seeria</span>
                <strong>
                  {setNumber} / {totalRounds}
                </strong>
              </div>
              <div className="workout-now-row">
                <span className="muted">Kordust korraga</span>
                <strong>
                  {phase.setsMin}–{phase.setsMax}
                </strong>
              </div>
              <div className="workout-now-row">
                <span className="muted">Paus</span>
                <strong>
                  {selected.length === 2 ? 'pärast 2. harjutust · ' : ''}
                  {currentEx.restSeconds}s
                </strong>
              </div>
            </div>
          )}

          <p className="muted small">
            Pink ja raskus esimesel seerial lähevad automaatselt ka järgmistesse. Hoia Starti, et
            hüpata seeriale.
          </p>

          <div className="set-list">
            {setsToShow.map(({ set, si }) => {
              const rowMachine =
                getMachine(currentEx, set.machineId) ?? getPrimaryMachine(currentEx)
              const targetKg = suggestedWeight(rowMachine.baseWeightKg, phase.weightMultiplier)
              const isCurrent = si === setIndex && !set.completed
              const pinkId = `pink-${currentEx.id}-${si}`
              const kgId = `kg-${currentEx.id}-${si}`
              return (
                <div
                  key={si}
                  className={`set-row ${set.completed ? 'is-done' : ''} ${isCurrent ? 'is-current' : ''}`}
                >
                  <div className="field set-pink-field">
                    <label htmlFor={pinkId}>Pink</label>
                    <select
                      id={pinkId}
                      value={set.machineId}
                      onChange={(e) => switchSetMachine(currentEx.id, si, e.target.value)}
                      disabled={set.completed}
                    >
                      {currentEx.machines.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                      <option value="__add__">+ Lisa pink…</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor={kgId}>kg</label>
                    <input
                      id={kgId}
                      type="number"
                      inputMode="decimal"
                      step="0.5"
                      value={set.weightKg}
                      onChange={(e) =>
                        patchSet(currentEx.id, si, {
                          weightKg: Number(e.target.value) || 0,
                        })
                      }
                      disabled={set.completed}
                    />
                  </div>
                  <div className="field set-round-field">
                    <label>Seeria</label>
                    <span className="set-round-num">{si + 1}</span>
                  </div>
                  <span className="set-status" aria-hidden>
                    {set.completed ? '✓' : isCurrent ? '→' : ''}
                  </span>
                  {!set.completed && isCurrent && (
                    <span className="muted small set-hint">
                      {lastWeightForMachine(state, currentEx, rowMachine.id, dateKey) != null
                        ? `eelmine ${lastWeightForMachine(state, currentEx, rowMachine.id, dateKey)} kg`
                        : `soovitus ${targetKg} kg`}
                    </span>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {flow === 'resting' && restEndsAt != null && restEndsAt > Date.now() && (
        <RestTimer
          layout="banner"
          endsAt={restEndsAt}
          durationSeconds={Math.max(1, restSeconds)}
          remainingHint={restHint}
          nextHint={restNext}
          onComplete={endRest}
          onSkip={endRest}
          onExtend={extendRest}
        />
      )}

      <div className="tehtud-dock">
        <button type="button" className="btn btn-secondary full btn-exit-workout" onClick={handleLeave}>
          Tagasi nädalasse
        </button>
        {flow === 'ready' && (
          <button
            type="button"
            className="btn btn-tehtud-lg watch-start"
            onPointerDown={onStartPointerDown}
            onPointerUp={onStartPointerUp}
            onPointerLeave={clearLongPress}
            onPointerCancel={clearLongPress}
            onContextMenu={(e) => e.preventDefault()}
          >
            Start
          </button>
        )}
        {flow === 'active' && (
          <button
            type="button"
            className="btn btn-tehtud-lg"
            onPointerDown={onTehtudPointerDown}
            onPointerUp={onTehtudPointerUp}
            onPointerLeave={onTehtudPointerCancel}
            onPointerCancel={onTehtudPointerCancel}
            onClick={(e) => e.preventDefault()}
          >
            Tehtud
          </button>
        )}
      </div>

      {confirm === 'abort-set' && (
        <ConfirmDialog
          title="Katkesta sooritus?"
          text="Seeria jääb tegemata. Saad raskust või pinki muuta ja uuesti Startida."
          confirmLabel="Katkesta"
          cancelLabel="Tagasi"
          onCancel={() => setConfirm(null)}
          onConfirm={abortCurrentSet}
        />
      )}
      {confirm === 'abort-exercise' && (
        <ConfirmDialog
          title="Katkesta harjutus?"
          text="Tehtud seeriad jäävad alles. Saad sama harjutuse valikust hiljem pooleli jätkata. Trenni lõpetamist see ei keela — lõpus märgitakse tegemata harjutused."
          confirmLabel="Katkesta"
          cancelLabel="Tagasi"
          onCancel={() => setConfirm(null)}
          onConfirm={abortExerciseToPicker}
        />
      )}

      {showSetMenu && currentLog && (
        <div className="timer-overlay" role="dialog" aria-label="Muuda seeriat">
          <div className="timer-card add-pink-card">
            <p className="timer-label">Seeria</p>
            <p className="muted small">Vali, mitmenda seeriaga jätkad, või lõpeta harjutus varem.</p>
            <div className="set-jump-grid">
              {currentLog.sets.map((_, i) => (
                <button
                  key={i}
                  type="button"
                  className={`btn btn-secondary set-jump ${i + 1 === setNumber ? 'is-current' : ''}`}
                  onClick={() => jumpToSet(i + 1)}
                >
                  {i + 1}
                </button>
              ))}
            </div>
            <button type="button" className="btn btn-primary full" onClick={() => setConfirm('abort-exercise')}>
              Katkesta harjutus
            </button>
            <button type="button" className="btn btn-ghost full" onClick={() => setShowSetMenu(false)}>
              Tagasi
            </button>
          </div>
        </div>
      )}

      {addPink && (
        <div className="timer-overlay" role="dialog" aria-label="Lisa pink">
          <div className="timer-card add-pink-card">
            <p className="timer-label">Uus pink</p>
            <div className="field block">
              <label htmlFor="new-pink-name">Pink</label>
              <input
                id="new-pink-name"
                type="text"
                value={addPink.name}
                onChange={(e) => setAddPink({ ...addPink, name: e.target.value })}
              />
            </div>
            <div className="field block">
              <label htmlFor="new-pink-kg">Baas kg</label>
              <input
                id="new-pink-kg"
                type="number"
                step="0.5"
                value={addPink.baseWeightKg}
                onChange={(e) => setAddPink({ ...addPink, baseWeightKg: e.target.value })}
              />
            </div>
            <div className="timer-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setAddPink(null)}>
                Tagasi
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={saveNewPink}
                disabled={!addPink.name.trim() || addPink.baseWeightKg === ''}
              >
                Salvesta
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
