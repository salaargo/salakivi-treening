import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Session } from '@supabase/supabase-js'
import type { AppState, DayLog, PhaseId, Screen } from './types'
import {
  loadState,
  saveState,
  getSpotlightProgress,
  getSpotlightPlan,
  startPhase,
  stopTodayWorkout,
  todayKey,
} from './storage'
import { isCloudEnabled, loadCloudState, loadMyProfile, saveCloudState, displayNameFromMetadata } from './cloud/sync'
import { isAdminEmail } from './admin'
import { getSupabase } from './lib/supabase'
import { HomeScreen } from './screens/HomeScreen'
import { AuthScreen } from './screens/AuthScreen'
import { TrainChoiceScreen } from './screens/TrainChoiceScreen'
import { TrainPhaseScreen } from './screens/TrainPhaseScreen'
import { WeekScreen } from './screens/WeekScreen'
import { WorkoutScreen } from './screens/WorkoutScreen'
import { SettingsScreen } from './screens/SettingsScreen'
import { StatsScreen } from './screens/StatsScreen'
import { StopWorkoutControl } from './components/StopWorkoutControl'
import { WatchRemoteScreen } from './screens/WatchRemoteScreen'
import { isWatchMode, lockPortrait, useViewport, watchFace } from './orientation'
import {
  connectLiveRemote,
  ingestLiveEnvelope,
  pullRemoteSnapshot,
  sendCommand,
  subscribeCommands,
  subscribeSnapshot,
  type LiveSnapshot,
} from './live/remote'
import { ensureWatchPairToken, startWatchPairBeacon, subscribeWatchRelay } from './watchPair'
import { loadWatchKind, saveWatchKind, type WatchKind } from './watchKind'

const SCREEN_KEY = 'salakivi-screen-v1'

function loadPersistedScreen(): Screen {
  try {
    const raw = localStorage.getItem(SCREEN_KEY)
    if (!raw) return { name: 'home' }
    const parsed = JSON.parse(raw) as Screen
    if (parsed?.name === 'workout' && typeof parsed.dateKey === 'string' && parsed.dateKey) {
      if (parsed.dateKey === todayKey()) return { name: 'workout', dateKey: parsed.dateKey }
      return { name: 'home' }
    }
    if (parsed?.name === 'week' || parsed?.name === 'train-choice') return parsed
    return { name: 'home' }
  } catch {
    return { name: 'home' }
  }
}

function persistScreen(next: Screen): void {
  try {
    localStorage.setItem(SCREEN_KEY, JSON.stringify(next))
  } catch {
    /* ignore */
  }
}

export default function App() {
  const cloud = isCloudEnabled()
  const watchMode = isWatchMode()
  const face = watchFace()
  const viewport = useViewport()
  const [authReady, setAuthReady] = useState(!cloud)
  const [session, setSession] = useState<Session | null>(null)
  const [state, setState] = useState<AppState>(() => loadState())
  const [screen, setScreen] = useState<Screen>(() => loadPersistedScreen())
  const [weekOffset, setWeekOffset] = useState(0)
  const [bootError, setBootError] = useState<string | null>(null)
  const [cloudStatus, setCloudStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const [passwordRecovery, setPasswordRecovery] = useState(false)
  const [remoteSnap, setRemoteSnap] = useState<LiveSnapshot | null>(null)
  const skipCloudSave = useRef(true)
  const persistTimerRef = useRef<number | null>(null)
  const stateRef = useRef(state)
  stateRef.current = state
  const userIdRef = useRef<string | null>(null)
  const liveWorkoutLogRef = useRef<(() => DayLog | null) | null>(null)
  const registerLiveWorkoutLog = useCallback((getter: (() => DayLog | null) | null) => {
    liveWorkoutLogRef.current = getter
  }, [])
  const workoutStopRef = useRef<(() => void) | null>(null)
  const [stopVisible, setStopVisible] = useState(false)
  const registerWorkoutStop = useCallback((fn: (() => void) | null) => {
    workoutStopRef.current = fn
    setStopVisible(Boolean(fn))
  }, [])

  const userId = session?.user.id ?? null
  userIdRef.current = userId
  const userEmail = session?.user.email ?? ''
  const [displayName, setDisplayName] = useState('')
  const [watchPin, setWatchPin] = useState('')
  const [watchKind, setWatchKind] = useState<WatchKind | null>(() => loadWatchKind())

  useEffect(() => {
    if (!cloud) return

    const supabase = getSupabase()

    async function bootstrap() {
      const { data, error } = await supabase.auth.getSession()
      if (error) {
        setBootError(error.message)
        setAuthReady(true)
        return
      }

      const current = data.session
      setSession(current)
      if (current?.user) {
        try {
          if (!watchMode) {
            const loaded = await loadCloudState(current.user.id)
            setState(loaded)
            skipCloudSave.current = true
            const meta = displayNameFromMetadata(current.user.user_metadata as Record<string, unknown>)
            const profile = await loadMyProfile(current.user.id)
            setDisplayName(profile?.display_name || meta)
          }
        } catch (err) {
          setBootError(err instanceof Error ? err.message : 'Pilve andmete laadimine ebaõnnestus.')
        }
      }
      setAuthReady(true)
    }

    void bootstrap()

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, nextSession) => {
      if (event === 'PASSWORD_RECOVERY') {
        setPasswordRecovery(true)
      }
      setSession(nextSession)
      if (!nextSession) {
        setPasswordRecovery(false)
        setState(loadState())
        setScreen({ name: 'home' })
        setDisplayName('')
        skipCloudSave.current = true
      }
    })

    return () => subscription.unsubscribe()
  }, [cloud])

  const flushCloudSave = useCallback(() => {
    saveState(stateRef.current)
    if (persistTimerRef.current != null) {
      window.clearTimeout(persistTimerRef.current)
      persistTimerRef.current = null
    }
    const uid = userIdRef.current
    if (!cloud || !uid || skipCloudSave.current) return
    void saveCloudState(uid, stateRef.current)
      .then(() => setCloudStatus('saved'))
      .catch(() => setCloudStatus('error'))
  }, [cloud])

  useEffect(() => {
    saveState(state)
    if (!cloud || !userId) return
    if (skipCloudSave.current) {
      skipCloudSave.current = false
      return
    }

    setCloudStatus('saving')
    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = null
      void saveCloudState(userId, state)
        .then(() => setCloudStatus('saved'))
        .catch(() => setCloudStatus('error'))
    }, 700)

    return () => {
      if (persistTimerRef.current != null) {
        window.clearTimeout(persistTimerRef.current)
        persistTimerRef.current = null
        if (document.visibilityState === 'hidden') {
          void saveCloudState(userId, state).catch(() => setCloudStatus('error'))
        }
      }
    }
  }, [state, userId, cloud])

  useEffect(() => {
    persistScreen(screen)
  }, [screen])

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') flushCloudSave()
    }
    window.addEventListener('pagehide', flushCloudSave)
    window.addEventListener('beforeunload', flushCloudSave)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      window.removeEventListener('pagehide', flushCloudSave)
      window.removeEventListener('beforeunload', flushCloudSave)
      document.removeEventListener('visibilitychange', onHide)
    }
  }, [flushCloudSave])

  useEffect(() => {
    if (watchMode) return
    const lock = () => void lockPortrait()
    lock()
    window.addEventListener('orientationchange', lock)
    window.addEventListener('resize', lock)
    return () => {
      window.removeEventListener('orientationchange', lock)
      window.removeEventListener('resize', lock)
    }
  }, [watchMode])

  useEffect(() => {
    void connectLiveRemote(userId)
  }, [userId])

  useEffect(() => {
    if (!cloud || !userId || watchMode) {
      return
    }
    void ensureWatchPairToken(userId).then((row) => setWatchPin(row.token))
    const stopBeacon = startWatchPairBeacon(userId)
    const stopRelay = subscribeWatchRelay((env) => ingestLiveEnvelope(env))
    return () => {
      stopBeacon()
      stopRelay()
    }
  }, [cloud, userId, watchMode])

  useEffect(() => {
    if (!watchMode) return
    return subscribeSnapshot((snap) => setRemoteSnap(snap))
  }, [watchMode])

  useEffect(() => {
    if (!watchMode) return
    void pullRemoteSnapshot(userId)
    sendCommand('sync')
    const id = window.setInterval(() => {
      void pullRemoteSnapshot(userId)
    }, 600)
    return () => window.clearInterval(id)
  }, [watchMode, userId])

  useEffect(() => {
    if (watchMode || !userId) return
    const id = window.setInterval(() => {
      void pullRemoteSnapshot(userId)
    }, 700)
    return () => window.clearInterval(id)
  }, [watchMode, userId])

  const stopTodayRef = useRef<() => void>(() => {})

  useEffect(() => {
    return subscribeCommands((cmd) => {
      if (cmd.type === 'stop') stopTodayRef.current()
    })
  }, [])

  const spotlight = useMemo(() => getSpotlightProgress(state), [state])

  const handleSignedIn = useCallback(async () => {
    const supabase = getSupabase()
    const { data, error } = await supabase.auth.getSession()
    if (error || !data.session?.user) return
    setSession(data.session)
    if (!watchMode) {
      const loaded = await loadCloudState(data.session.user.id)
      setState(loaded)
      skipCloudSave.current = true
      const meta = displayNameFromMetadata(data.session.user.user_metadata as Record<string, unknown>)
      try {
        const profile = await loadMyProfile(data.session.user.id)
        setDisplayName(profile?.display_name || meta)
      } catch {
        setDisplayName(meta)
      }
      setScreen(loadPersistedScreen())
    }
  }, [watchMode])

  async function handleLogout() {
    const supabase = getSupabase()
    await supabase.auth.signOut()
    setSession(null)
    setState(loadState())
    setDisplayName('')
    skipCloudSave.current = true
    setScreen({ name: 'home' })
  }

  function updateLog(log: DayLog) {
    setState((prev) => ({
      ...prev,
      logs: { ...prev.logs, [log.dateKey]: log },
    }))
  }

  function goToWeek() {
    setWeekOffset(0)
    setScreen({ name: 'week' })
  }

  function handleStartPhase(phaseId: PhaseId) {
    if (!getSpotlightPlan(state)) {
      goToWeek()
      return
    }
    setState((prev) => startPhase(prev, phaseId))
    goToWeek()
  }

  function handleConfirmStopToday() {
    if (workoutStopRef.current) {
      workoutStopRef.current()
      return
    }
    const live =
      screen.name === 'workout' && screen.dateKey === todayKey()
        ? liveWorkoutLogRef.current?.() ?? null
        : null
    const result = stopTodayWorkout(state, live)
    if (result.error || !result.log) {
      window.alert(result.error ?? 'Tänast treeningut ei saanud peatada.')
      return
    }
    setState(result.state)
    skipCloudSave.current = false
    setScreen({ name: 'workout', dateKey: todayKey() })
  }

  stopTodayRef.current = handleConfirmStopToday

  const shellClass = [
    'app-shell',
    watchMode ? 'watch-mode' : '',
    viewport.isDesktop ? 'is-desktop-shell' : '',
    viewport.isPhone ? 'is-phone-shell' : '',
  ]
    .filter(Boolean)
    .join(' ')

  if (watchMode) {
    return (
      <div className={shellClass}>
        <WatchRemoteScreen
          snap={remoteSnap}
          face={face}
          needsLogin={Boolean(cloud && authReady && !userId)}
          onLogin={() => void handleSignedIn()}
        />
      </div>
    )
  }

  if (!authReady) {
    return (
      <div className={shellClass}>
        <p className="muted pad">Laen…</p>
      </div>
    )
  }

  if (cloud && passwordRecovery) {
    return (
      <div className="app-shell">
        <AuthScreen
          recoveryMode
          onSignedIn={() => void handleSignedIn()}
          onPasswordUpdated={() => setPasswordRecovery(false)}
        />
      </div>
    )
  }

  if (cloud && !userId) {
    return (
      <div className="app-shell">
        {bootError && <p className="auth-error pad">{bootError}</p>}
        <AuthScreen onSignedIn={() => void handleSignedIn()} />
      </div>
    )
  }

  return (
    <div className={shellClass}>
      <div className="rotate-lock" role="dialog" aria-label="Pööra telefon püsti">
        <p className="rotate-lock-title">Pööra telefon püstiasendisse</p>
        <p className="muted small">Treeningäpp on lukustatud püstivaatesse.</p>
      </div>

      {screen.name === 'workout' && stopVisible && (
        <StopWorkoutControl onConfirmStop={handleConfirmStopToday} />
      )}

      {cloud && cloudStatus === 'error' && (
        <p className="cloud-banner error">Pilve salvestamine ebaõnnestus. Proovi uuesti.</p>
      )}

      {cloud && watchPin && screen.name !== 'home' && screen.name !== 'settings' && (
        <p className="app-watch-pin" role="status">
          Kella kood <strong>{watchPin}</strong>
        </p>
      )}

      {screen.name === 'home' && (
        <HomeScreen
          planName={spotlight?.plan.name ?? 'Kava'}
          phaseName={spotlight?.progress.phase.name ?? '—'}
          phaseHint={
            spotlight
              ? `${spotlight.progress.phase.description} · nädal ${spotlight.progress.weekInPhase}/${spotlight.progress.phase.weeks}`
              : 'Lisa kavad ja pane need nädalapäevadele.'
          }
          userName={cloud ? displayName || undefined : undefined}
          watchPin={cloud && watchPin ? watchPin : undefined}
          watchPinLabel={
            watchKind === 'galaxy' ? 'Galaxy Watch kood' : watchKind === 'apple' ? 'Apple Watch kood' : 'Kella kood'
          }
          onTrain={() => setScreen({ name: 'train-choice' })}
          onSettings={() => setScreen({ name: 'settings' })}
          onStats={viewport.isDesktop ? () => setScreen({ name: 'stats' }) : undefined}
        />
      )}

      {screen.name === 'train-choice' && (
        <TrainChoiceScreen
          planName={spotlight?.plan.name ?? 'Kava'}
          phaseName={spotlight?.progress.phase.name ?? '—'}
          phaseHint={
            spotlight
              ? `${spotlight.progress.phase.description} · nädal ${spotlight.progress.weekInPhase}/${spotlight.progress.phase.weeks}`
              : 'Faas jookseb kalendri järgi.'
          }
          onContinue={goToWeek}
          onStartNewPhase={() => setScreen({ name: 'train-phase' })}
          onBack={() => setScreen({ name: 'home' })}
        />
      )}

      {screen.name === 'train-phase' && (
        <TrainPhaseScreen
          planName={spotlight?.plan.name ?? 'Kava'}
          phases={state.phases}
          onSelectPhase={handleStartPhase}
          onBack={() => setScreen({ name: 'train-choice' })}
        />
      )}

      {screen.name === 'week' && (
        <WeekScreen
          state={state}
          weekOffset={weekOffset}
          onWeekOffset={setWeekOffset}
          onBack={() => setScreen({ name: 'train-choice' })}
          onSelectDay={(dateKey) => setScreen({ name: 'workout', dateKey })}
        />
      )}

      {screen.name === 'workout' && (
        <WorkoutScreen
          state={state}
          dateKey={screen.dateKey}
          onBack={() => setScreen({ name: 'week' })}
          onGoSettings={(planId) => setScreen({ name: 'settings', planId })}
          onFinish={() => setScreen({ name: 'home' })}
          onUpdateLog={updateLog}
          onChangeState={setState}
          onRegisterLiveLog={registerLiveWorkoutLog}
          onRegisterStop={registerWorkoutStop}
        />
      )}

      {screen.name === 'settings' && (
        <SettingsScreen
          state={state}
          onChange={setState}
          onBack={() => setScreen({ name: 'home' })}
          initialPlanId={screen.planId}
          userEmail={cloud ? userEmail : undefined}
          userId={cloud ? userId ?? undefined : undefined}
          displayName={cloud ? displayName : undefined}
          onDisplayNameChange={setDisplayName}
          onLogout={cloud ? () => void handleLogout() : undefined}
          isAdmin={cloud && isAdminEmail(userEmail)}
          onStats={() => setScreen({ name: 'stats' })}
          watchKind={watchKind}
          watchPin={cloud && watchPin ? watchPin : undefined}
          onWatchKindChange={(kind) => {
            saveWatchKind(kind)
            setWatchKind(kind)
          }}
        />
      )}

      {screen.name === 'stats' && <StatsScreen state={state} onBack={() => setScreen({ name: 'home' })} />}
    </div>
  )
}
