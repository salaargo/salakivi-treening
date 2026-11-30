import type {
  AppState,
  DayLog,
  ExerciseLog,
  ExerciseMachine,
  ExerciseTemplate,
  PhaseId,
  PhaseProgress,
  Weekday,
  WeekTemplate,
  WorkoutPlan,
} from './types'
import {
  addDays,
  createDefaultState,
  createEmptyWeekTemplate,
  parseDateKey,
  startOfWeekMonday,
  toDateKey,
  weekdayFull,
} from './dates'
import {
  cycleWeeks,
  DEFAULT_PHASES,
  DEFAULT_REST_SECONDS,
  buildPhaseDescription,
  getFirstCycleWeekOfPhase,
  getPhaseForCycleWeek,
  getWeekInPhase,
  suggestedWeight,
} from './phases'
import type { Phase } from './types'
import { exerciseRounds, getMachine, getPrimaryMachine } from './exercises'
import {
  hasCustomPlans,
  isGenericStarterNames,
  isGenericStarterPlan,
  isUnnamedExerciseName,
  isUnnamedPlan,
} from './seed/starterState'

const STORAGE_KEY = 'salakivi-treening-v9'
const PROGRAM_BACKUP_KEY = 'salakivi-program-backup-v1'
const WEEKLY_ARCHIVE_KEY = 'salakivi-weekly-archive-v1'
const MAX_WEEKLY_ARCHIVES = 8
const LEGACY_KEYS = [
  'salakivi-treening-v8',
  'salakivi-treening-v7',
  'salakivi-treening-v6',
  'salakivi-treening-v5',
  'salakivi-treening-v4',
  'salakivi-treening-v3',
  'salakivi-treening-v2',
  'salakivi-treening-v1',
]

const WEEK_ORDER: Weekday[] = [1, 2, 3, 4, 5, 6, 0]

function newId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 9)}`
}

function defaultCycleStart(): string {
  return toDateKey(startOfWeekMonday(new Date()))
}

function emptyDays(): WeekTemplate['days'] {
  return { 0: null, 1: null, 2: null, 3: null, 4: null, 5: null, 6: null }
}

function normalizePlan(raw: Record<string, unknown>): WorkoutPlan | null {
  if (typeof raw.id !== 'string' || typeof raw.name !== 'string') return null
  const exercisesRaw = Array.isArray(raw.exercises) ? raw.exercises : []
  const seenIds = new Set<string>()
  const exercises = exercisesRaw
    .map((ex) => {
      if (!ex || typeof ex !== 'object') return null
      const e = ex as Record<string, unknown>
      if (typeof e.name !== 'string') return null
      let exId = typeof e.id === 'string' ? e.id : newId('ex')
      if (seenIds.has(exId)) exId = newId('ex')
      seenIds.add(exId)

      const restSeconds =
        typeof e.restSeconds === 'number' && Number.isFinite(e.restSeconds) && e.restSeconds >= 0
          ? e.restSeconds
          : DEFAULT_REST_SECONDS

      const rounds =
        typeof e.rounds === 'number' && Number.isFinite(e.rounds) && e.rounds > 0
          ? Math.round(e.rounds)
          : 4

      let machines: ExerciseMachine[] = []
      if (Array.isArray(e.machines) && e.machines.length > 0) {
        machines = e.machines
          .map((m) => {
            if (!m || typeof m !== 'object') return null
            const machine = m as Record<string, unknown>
            if (typeof machine.name !== 'string') return null
            return {
              id: typeof machine.id === 'string' ? machine.id : newId('m'),
              name: machine.name,
              baseWeightKg:
                typeof machine.baseWeightKg === 'number' ? machine.baseWeightKg : 20,
            }
          })
          .filter((m): m is ExerciseMachine => m !== null)
      }

      if (!machines.length) {
        const legacyBase = typeof e.baseWeightKg === 'number' ? e.baseWeightKg : 20
        machines = [
          {
            id: newId('m'),
            name: typeof e.pinkName === 'string' ? e.pinkName : 'Pink 1',
            baseWeightKg: legacyBase,
          },
        ]
      }

      return {
        id: exId,
        name: e.name,
        rounds,
        restSeconds,
        machines,
      }
    })
    .filter((ex): ex is ExerciseTemplate => ex !== null)

  return {
    id: raw.id,
    name: raw.name,
    exercises,
  }
}

/** Migreeri vanad groupId-päevad → planId (grupi esimene kava). */
function normalizeWeekDays(
  raw: unknown,
  validPlanIds: Set<string>,
  groupToPlan: Map<string, string>,
): WeekTemplate['days'] {
  const days = emptyDays()
  if (!raw || typeof raw !== 'object') return days
  const data = raw as Record<string, unknown>
  for (let day = 0; day <= 6; day++) {
    const value = data[String(day)]
    if (value === null) {
      days[day as Weekday] = null
    } else if (typeof value === 'string') {
      if (validPlanIds.has(value)) days[day as Weekday] = value
      else if (groupToPlan.has(value)) days[day as Weekday] = groupToPlan.get(value)!
      else days[day as Weekday] = null
    }
  }
  return days
}

function normalizeWeeks(
  data: Record<string, unknown>,
  plans: WorkoutPlan[],
  groupToPlan: Map<string, string>,
): WeekTemplate[] {
  const validPlanIds = new Set(plans.map((p) => p.id))

  if (Array.isArray(data.weeks) && data.weeks.length > 0) {
    const weeks = data.weeks
      .map((w, index) => {
        if (!w || typeof w !== 'object') return null
        const item = w as Record<string, unknown>
        return {
          id: typeof item.id === 'string' ? item.id : newId('week'),
          name: typeof item.name === 'string' ? item.name : `Nädal ${index + 1}`,
          days: normalizeWeekDays(item.days, validPlanIds, groupToPlan),
        } satisfies WeekTemplate
      })
      .filter((w): w is WeekTemplate => w !== null)

    if (!weeks.length) {
      weeks.push(createEmptyWeekTemplate('Nädal 1'))
    }
    return weeks
  }

  const legacyDays = normalizeWeekDays(data.calendar, validPlanIds, groupToPlan)
  return [
    { id: newId('week'), name: 'Nädal 1', days: { ...legacyDays } },
    { id: newId('week'), name: 'Nädal 2', days: { ...legacyDays } },
  ]
}

function isPhaseId(value: unknown): value is PhaseId {
  return typeof value === 'string' && value.trim().length > 0
}

function parsePhase(item: unknown): Phase | null {
  if (!item || typeof item !== 'object') return null
  const p = item as Record<string, unknown>
  if (!isPhaseId(p.id)) return null
  const weeks = typeof p.weeks === 'number' && p.weeks > 0 ? Math.round(p.weeks) : 1
  let setsMin =
    typeof p.setsMin === 'number' && p.setsMin > 0
      ? Math.round(p.setsMin)
      : typeof p.repsMin === 'number'
        ? Math.round(p.repsMin)
        : 6
  let setsMax =
    typeof p.setsMax === 'number' && p.setsMax > 0
      ? Math.round(p.setsMax)
      : typeof p.repsMax === 'number'
        ? Math.round(p.repsMax)
        : typeof p.sets === 'number'
          ? Math.round(p.sets)
          : setsMin
  if (setsMax < setsMin) setsMax = setsMin
  const weightMultiplier =
    typeof p.weightMultiplier === 'number' && p.weightMultiplier > 0 ? p.weightMultiplier : 1
  const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : p.id
  const phase: Phase = {
    id: p.id.trim(),
    name,
    weeks,
    setsMin,
    setsMax,
    weightMultiplier,
    description: '',
  }
  phase.description = buildPhaseDescription(phase)
  return phase
}

function normalizePhases(raw: unknown): Phase[] {
  if (Array.isArray(raw)) {
    const seen = new Set<string>()
    const parsed: Phase[] = []
    for (const item of raw) {
      const phase = parsePhase(item)
      if (!phase || seen.has(phase.id)) continue
      seen.add(phase.id)
      parsed.push(phase)
    }
    if (parsed.length > 0) return parsed
  }
  return DEFAULT_PHASES.map((def) => ({ ...def }))
}

function normalizeLogs(
  raw: unknown,
  plans: WorkoutPlan[],
  groupToPlan: Map<string, string>,
): AppState['logs'] {
  if (!raw || typeof raw !== 'object') return {}
  const validPlanIds = new Set(plans.map((p) => p.id))
  const exerciseMachines = new Map<string, string>()
  for (const plan of plans) {
    for (const ex of plan.exercises) {
      exerciseMachines.set(ex.id, ex.machines[0]?.id ?? newId('m'))
    }
  }

  const out: AppState['logs'] = {}
  for (const [dateKey, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue
    const log = entry as Record<string, unknown>
    if (!isPhaseId(log.phaseId) || !Array.isArray(log.exercises)) continue

    let planId: string | null = null
    if (typeof log.planId === 'string' && log.planId) {
      planId = log.planId
    } else if (typeof log.groupId === 'string') {
      if (validPlanIds.has(log.groupId)) planId = log.groupId
      else planId = groupToPlan.get(log.groupId) ?? null
    }
    if (!planId) planId = plans[0]?.id ?? null
    if (!planId) continue

    const exercises = log.exercises
      .map((item) => {
        if (!item || typeof item !== 'object') return null
        const ex = item as Record<string, unknown>
        if (typeof ex.exerciseId !== 'string' || !Array.isArray(ex.sets)) return null
        const fallbackMachine =
          typeof ex.machineId === 'string'
            ? ex.machineId
            : exerciseMachines.get(ex.exerciseId) ?? newId('m')

        const sets = ex.sets
          .map((set) => {
            if (!set || typeof set !== 'object') return null
            const s = set as Record<string, unknown>
            return {
              machineId:
                typeof s.machineId === 'string' ? s.machineId : fallbackMachine,
              weightKg: typeof s.weightKg === 'number' ? s.weightKg : 0,
              reps: typeof s.reps === 'number' ? s.reps : 0,
              completed: Boolean(s.completed),
            }
          })
          .filter((s): s is AppState['logs'][string]['exercises'][number]['sets'][number] => s !== null)

        if (!sets.length) return null
        const logged: ExerciseLog = {
          exerciseId: ex.exerciseId,
          sets,
        }
        if (typeof ex.name === 'string' && ex.name.trim()) logged.name = ex.name.trim()
        if (ex.finishedEarly) logged.finishedEarly = true
        return logged
      })
      .filter((ex): ex is ExerciseLog => ex !== null)

    if (!exercises.length) continue
    out[dateKey] = {
      dateKey,
      planId,
      phaseId: log.phaseId,
      exercises,
      startedAt: typeof log.startedAt === 'string' ? log.startedAt : undefined,
      finishedAt: typeof log.finishedAt === 'string' ? log.finishedAt : undefined,
      workMs: typeof log.workMs === 'number' && log.workMs >= 0 ? log.workMs : undefined,
      restMs: typeof log.restMs === 'number' && log.restMs >= 0 ? log.restMs : undefined,
      stoppedEarly: Boolean(log.stoppedEarly),
    }
  }
  return out
}

function normalizeState(raw: unknown): AppState | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as Record<string, unknown>
  const fallbackStart = defaultCycleStart()
  const phases = normalizePhases(data.phases)

  // Legacy groups → map groupId → first plan id
  const groupToPlan = new Map<string, string>()
  let cycleStartDate = fallbackStart
  if (typeof data.cycleStartDate === 'string') {
    cycleStartDate = data.cycleStartDate
  }

  if (Array.isArray(data.groups)) {
    for (const g of data.groups) {
      if (!g || typeof g !== 'object') continue
      const item = g as Record<string, unknown>
      if (typeof item.id !== 'string') continue
      if (typeof item.cycleStartDate === 'string' && !data.cycleStartDate) {
        cycleStartDate = item.cycleStartDate
      }
    }
  }

  const plansRaw = Array.isArray(data.plans) ? data.plans : []
  const plans = plansRaw
    .map((p) => (p && typeof p === 'object' ? normalizePlan(p as Record<string, unknown>) : null))
    .filter((p): p is WorkoutPlan => p !== null)

  if (!plans.length) return null

  // Build group → plan from legacy plan.groupId
  for (const p of plansRaw) {
    if (!p || typeof p !== 'object') continue
    const item = p as Record<string, unknown>
    if (typeof item.id !== 'string' || typeof item.groupId !== 'string') continue
    if (!groupToPlan.has(item.groupId)) groupToPlan.set(item.groupId, item.id)
  }
  if (Array.isArray(data.groups)) {
    for (const g of data.groups) {
      if (!g || typeof g !== 'object') continue
      const item = g as Record<string, unknown>
      if (typeof item.id !== 'string') continue
      if (!groupToPlan.has(item.id) && plans[0]) groupToPlan.set(item.id, plans[0].id)
    }
  }

  const weeks = normalizeWeeks(data, plans, groupToPlan)
  const logs = normalizeLogs(data.logs, plans, groupToPlan)

  const useRotatingWeeks = data.useRotatingWeeks === true

  return { phases, plans, weeks, logs, cycleStartDate, useRotatingWeeks }
}

export function parseAppState(raw: unknown): AppState {
  const normalized = normalizeState(raw)
  if (normalized) {
    return recoverOverwrittenProgram(discardUnstartedStarterLogs(normalized), { raw })
  }
  const recovered = recoverOverwrittenProgram(createDefaultState(), { raw })
  if (hasCustomPlans(recovered.plans) || Object.keys(recovered.logs).length > 0) return recovered
  return createDefaultState()
}

export function lastSameWeekdayLog(state: AppState, dateKey: string): DayLog | null {
  const weekday = parseDateKey(dateKey).getDay()
  const dates = Object.keys(state.logs)
    .filter((key) => key < dateKey)
    .sort()
    .reverse()
  for (const key of dates) {
    if (parseDateKey(key).getDay() !== weekday) continue
    const log = state.logs[key]
    if (!log?.exercises.length) continue
    if (isGenericStarterLog(state, log)) continue
    return log
  }
  return null
}

export function isGenericStarterLog(state: AppState, log: DayLog): boolean {
  const names = log.exercises.map((entry) => {
    if (entry.name?.trim()) return entry.name.trim()
    return findExerciseTemplate(state, entry.exerciseId)?.name ?? ''
  })
  if (names.every(Boolean) && isGenericStarterNames(names)) return true
  for (const plan of state.plans) {
    if (!isGenericStarterPlan(plan)) continue
    const ids = new Set(plan.exercises.map((ex) => ex.id))
    if (log.exercises.length && log.exercises.every((entry) => ids.has(entry.exerciseId))) {
      return true
    }
  }
  return false
}

export function exercisesFromDayLog(state: AppState, log: DayLog): ExerciseTemplate[] {
  const result: ExerciseTemplate[] = []
  for (const entry of log.exercises) {
    const found = findExerciseTemplate(state, entry.exerciseId)
    if (found) {
      result.push(found)
      continue
    }
    const name = entry.name?.trim()
    if (!name) return []
    const first = entry.sets[0]
    result.push({
      id: entry.exerciseId,
      name,
      rounds: Math.max(1, entry.sets.length),
      restSeconds: DEFAULT_REST_SECONDS,
      machines: [
        {
          id: first?.machineId ?? `m-${entry.exerciseId}`,
          name: 'Pink 1',
          baseWeightKg: first?.weightKg ?? 20,
        },
      ],
    })
  }
  return result
}

function logHasCompletedWork(log: DayLog): boolean {
  return log.exercises.some((entry) => entry.sets.some((set) => set.completed) || entry.finishedEarly)
}

export function discardUnstartedStarterLogs(state: AppState): AppState {
  let changed = false
  const logs: AppState['logs'] = {}
  for (const [dateKey, log] of Object.entries(state.logs)) {
    const started = Boolean(log.startedAt) || logHasCompletedWork(log)
    if (!started && isGenericStarterLog(state, log)) {
      changed = true
      continue
    }
    logs[dateKey] = log
  }
  return changed ? { ...state, logs } : state
}

export function rehydratePlansFromLogs(state: AppState): AppState {
  let changed = false
  const plans = state.plans.map((plan) => {
    if (!isGenericStarterPlan(plan)) return plan
    const assignedWeekdays = new Set<number>()
    for (const week of state.weeks) {
      for (const [day, id] of Object.entries(week.days)) {
        if (id === plan.id) assignedWeekdays.add(Number(day))
      }
    }
    const dates = Object.keys(state.logs).sort().reverse()
    for (const dateKey of dates) {
      if (assignedWeekdays.size && !assignedWeekdays.has(parseDateKey(dateKey).getDay())) continue
      const log = state.logs[dateKey]
      if (!log || isGenericStarterLog(state, log)) continue
      const recovered = exercisesFromDayLog(state, log)
      if (!recovered.length || isGenericStarterNames(recovered.map((ex) => ex.name))) continue
      changed = true
      return { ...plan, exercises: recovered }
    }
    return plan
  })
  return changed ? { ...state, plans } : state
}

export function isPlaceholderWorkout(state: AppState, dateKey: string): boolean {
  const exercises = getExercisesForDate(state, dateKey)
  if (!isGenericStarterNames(exercises.map((ex) => ex.name))) return false
  const previous = lastSameWeekdayLog(state, dateKey)
  return Boolean(previous && logHasCompletedWork(previous))
}

export interface ProgramBackup {
  plans: WorkoutPlan[]
  weeks: WeekTemplate[]
  useRotatingWeeks: boolean
  cycleStartDate: string
  logs?: AppState['logs']
  savedAt: string
}

export function programBackupFromState(state: AppState): ProgramBackup {
  return {
    plans: state.plans,
    weeks: state.weeks,
    useRotatingWeeks: state.useRotatingWeeks,
    cycleStartDate: state.cycleStartDate,
    logs: state.logs,
    savedAt: new Date().toISOString(),
  }
}

export function saveLocalProgramBackup(state: AppState): void {
  if (!hasCustomPlans(state.plans)) return
  try {
    localStorage.setItem(PROGRAM_BACKUP_KEY, JSON.stringify(programBackupFromState(state)))
  } catch {
    /* ignore */
  }
}

export function loadLocalProgramBackup(): ProgramBackup | null {
  try {
    const raw = localStorage.getItem(PROGRAM_BACKUP_KEY)
    if (!raw) return null
    return programBackupFromUnknown(JSON.parse(raw))
  } catch {
    return null
  }
}

export interface WeeklyArchiveEntry {
  weekStart: string
  savedAt: string
  label: string
  plans: WorkoutPlan[]
  weeks: WeekTemplate[]
  useRotatingWeeks: boolean
  cycleStartDate: string
}

export function weekStartKey(dateKey: string = todayKey()): string {
  return toDateKey(startOfWeekMonday(parseDateKey(dateKey)))
}

export function weeklyArchiveLabel(weekStart: string): string {
  const start = parseDateKey(weekStart)
  const end = addDays(start, 6)
  const startText = start.toLocaleDateString('et-EE', { day: 'numeric', month: 'short' })
  const endText = end.toLocaleDateString('et-EE', { day: 'numeric', month: 'short', year: 'numeric' })
  return `${startText} – ${endText}`
}

function weeklyArchiveFromUnknown(raw: unknown): WeeklyArchiveEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as Record<string, unknown>
  const weekStart = typeof data.weekStart === 'string' ? data.weekStart : ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) return null
  const backup = programBackupFromUnknown({
    plans: data.plans,
    weeks: data.weeks,
    useRotatingWeeks: data.useRotatingWeeks,
    cycleStartDate: data.cycleStartDate,
    phases: DEFAULT_PHASES,
    logs: {},
  })
  if (!backup) return null
  return {
    weekStart,
    savedAt: typeof data.savedAt === 'string' ? data.savedAt : new Date().toISOString(),
    label:
      typeof data.label === 'string' && data.label.trim()
        ? data.label.trim()
        : weeklyArchiveLabel(weekStart),
    plans: backup.plans,
    weeks: backup.weeks,
    useRotatingWeeks: backup.useRotatingWeeks,
    cycleStartDate: backup.cycleStartDate,
  }
}

export function mergeWeeklyArchives(...lists: WeeklyArchiveEntry[][]): WeeklyArchiveEntry[] {
  const byWeek = new Map<string, WeeklyArchiveEntry>()
  for (const list of lists) {
    for (const entry of list) {
      const prev = byWeek.get(entry.weekStart)
      if (!prev || entry.savedAt >= prev.savedAt) byWeek.set(entry.weekStart, entry)
    }
  }
  return [...byWeek.values()]
    .sort((a, b) => b.weekStart.localeCompare(a.weekStart))
    .slice(0, MAX_WEEKLY_ARCHIVES)
}

function loadLocalWeeklyArchives(): WeeklyArchiveEntry[] {
  try {
    const raw = localStorage.getItem(WEEKLY_ARCHIVE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .map((item) => weeklyArchiveFromUnknown(item))
      .filter((item): item is WeeklyArchiveEntry => Boolean(item))
  } catch {
    return []
  }
}

function persistLocalWeeklyArchives(entries: WeeklyArchiveEntry[]): void {
  try {
    localStorage.setItem(WEEKLY_ARCHIVE_KEY, JSON.stringify(entries))
  } catch {
    /* ignore */
  }
}

export function weeklyArchivesFromUnknown(raw: unknown): WeeklyArchiveEntry[] {
  if (!raw || typeof raw !== 'object') return []
  const data = raw as Record<string, unknown>
  const list = Array.isArray(data.__weeklyArchive)
    ? data.__weeklyArchive
    : Array.isArray(data)
      ? data
      : []
  return list
    .map((item) => weeklyArchiveFromUnknown(item))
    .filter((item): item is WeeklyArchiveEntry => Boolean(item))
}

export function listWeeklyArchives(raw?: unknown): WeeklyArchiveEntry[] {
  return mergeWeeklyArchives(weeklyArchivesFromUnknown(raw), loadLocalWeeklyArchives())
}

export function ingestWeeklyArchives(raw?: unknown): WeeklyArchiveEntry[] {
  const merged = listWeeklyArchives(raw)
  persistLocalWeeklyArchives(merged)
  return merged
}

export function upsertWeeklyArchive(state: AppState, existingRaw?: unknown): WeeklyArchiveEntry[] {
  const existing = ingestWeeklyArchives(existingRaw)
  if (!hasCustomPlans(state.plans)) return existing
  const weekStart = weekStartKey()
  const entry: WeeklyArchiveEntry = {
    weekStart,
    savedAt: new Date().toISOString(),
    label: weeklyArchiveLabel(weekStart),
    plans: state.plans,
    weeks: state.weeks,
    useRotatingWeeks: state.useRotatingWeeks,
    cycleStartDate: state.cycleStartDate,
  }
  const next = mergeWeeklyArchives([entry], existing)
  persistLocalWeeklyArchives(next)
  return next
}

export function previousWeekArchive(
  archives?: WeeklyArchiveEntry[],
  dateKey: string = todayKey(),
): WeeklyArchiveEntry | null {
  const list = archives ?? listWeeklyArchives()
  const thisWeek = weekStartKey(dateKey)
  return list.find((entry) => entry.weekStart < thisWeek) ?? null
}

export function restoreFromWeeklyArchive(
  state: AppState,
  weekStart: string,
  archives?: WeeklyArchiveEntry[],
): AppState {
  const current = upsertWeeklyArchive(state)
  const list = archives?.length ? mergeWeeklyArchives(archives, current) : current
  const entry = list.find((item) => item.weekStart === weekStart)
  if (!entry) return state
  return {
    ...state,
    plans: entry.plans,
    weeks: entry.weeks.length ? entry.weeks : state.weeks,
    useRotatingWeeks: entry.useRotatingWeeks,
    cycleStartDate: entry.cycleStartDate || state.cycleStartDate,
  }
}

export function applyForeignProgram(target: AppState, source: AppState): AppState {
  upsertWeeklyArchive(target)
  if (!hasCustomPlans(source.plans)) return target
  return {
    ...target,
    plans: source.plans,
    weeks: source.weeks.length ? source.weeks : target.weeks,
    useRotatingWeeks: source.useRotatingWeeks,
    cycleStartDate: source.cycleStartDate || target.cycleStartDate,
    phases: source.phases.length ? source.phases : target.phases,
  }
}

function programBackupFromUnknown(raw: unknown): ProgramBackup | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as Record<string, unknown>
  const source = data.__programBackup && typeof data.__programBackup === 'object' ? data.__programBackup : data
  const parsed = normalizeState({
    ...(source as Record<string, unknown>),
    phases: Array.isArray((source as Record<string, unknown>).phases)
      ? (source as Record<string, unknown>).phases
      : DEFAULT_PHASES,
    logs:
      source && typeof source === 'object' && (source as Record<string, unknown>).logs
        ? (source as Record<string, unknown>).logs
        : {},
  })
  if (!parsed || !hasCustomPlans(parsed.plans)) return null
  return programBackupFromState(parsed)
}

export function collectExerciseNames(
  state: AppState,
  liveExercises?: { id: string; name: string }[],
): Map<string, string> {
  const names = new Map<string, string>()
  const remember = (id: string, name?: string) => {
    const trimmed = name?.trim()
    if (!id || !trimmed || names.has(id)) return
    if (isUnnamedExerciseName(trimmed) || isGenericStarterNames([trimmed])) return
    names.set(id, trimmed)
  }
  for (const plan of state.plans) {
    if (isGenericStarterPlan(plan)) continue
    for (const ex of plan.exercises) remember(ex.id, ex.name)
  }
  for (const log of Object.values(state.logs)) {
    for (const entry of log.exercises) remember(entry.exerciseId, entry.name)
  }
  if (liveExercises) {
    for (const ex of liveExercises) remember(ex.id, ex.name)
  }
  return names
}

function stampLogNames(state: AppState, names: Map<string, string>): AppState {
  if (names.size === 0) return state
  let changed = false
  const logs: AppState['logs'] = {}
  for (const [dateKey, log] of Object.entries(state.logs)) {
    const exercises = log.exercises.map((entry) => {
      if (entry.name?.trim()) return entry
      const name = names.get(entry.exerciseId)
      if (!name) return entry
      changed = true
      return { ...entry, name }
    })
    logs[dateKey] = { ...log, exercises }
  }
  return changed ? { ...state, logs } : state
}

function templatesFromLog(
  state: AppState,
  log: DayLog,
  names: Map<string, string>,
  allowFallbackName: boolean,
): ExerciseTemplate[] {
  const result: ExerciseTemplate[] = []
  for (const [index, entry] of log.exercises.entries()) {
    const found = findExerciseTemplate(state, entry.exerciseId)
    const customFound = found && !isGenericStarterNames([found.name]) ? found : undefined
    const name =
      entry.name?.trim() ||
      names.get(entry.exerciseId) ||
      customFound?.name ||
      (allowFallbackName ? `Harjutus ${index + 1}` : '')
    if (!name) return []
    const first = entry.sets[0]
    const lastDone = [...entry.sets].reverse().find((set) => set.completed) ?? first
    result.push({
      id: entry.exerciseId,
      name,
      rounds: Math.max(1, entry.sets.length),
      restSeconds: customFound?.restSeconds ?? DEFAULT_REST_SECONDS,
      machines:
        customFound?.machines.length
          ? customFound.machines
          : [
              {
                id: first?.machineId ?? `m-${entry.exerciseId}`,
                name: 'Pink 1',
                baseWeightKg: lastDone?.weightKg ?? 20,
              },
            ],
    })
  }
  return result
}

export function hasCompletedHistory(state: AppState): boolean {
  return Object.values(state.logs).some((log) => logHasCompletedWork(log))
}

/** Pane näidiskava asemele eelmiste treeningute harjutused (nimed, raskused, nädalapäevad). */
export function rebuildProgramFromHistory(
  state: AppState,
  names?: Map<string, string>,
): AppState {
  const nameMap = names ?? collectExerciseNames(state)
  const byWeekday = new Map<number, DayLog>()
  for (const dateKey of Object.keys(state.logs).sort().reverse()) {
    const log = state.logs[dateKey]
    if (!log || isGenericStarterLog(state, log) || !logHasCompletedWork(log)) continue
    const weekday = parseDateKey(dateKey).getDay()
    if (byWeekday.has(weekday)) continue
    byWeekday.set(weekday, log)
  }
  if (byWeekday.size === 0) return state

  const plans = state.plans.map((plan) => ({ ...plan, exercises: plan.exercises.map((ex) => ({ ...ex })) }))
  const weeks = state.weeks.map((week) => ({ ...week, days: { ...week.days } }))
  let changed = false

  for (const [weekday, log] of byWeekday) {
    const recovered = templatesFromLog(state, log, nameMap, true)
    if (!recovered.length || isGenericStarterNames(recovered.map((ex) => ex.name))) continue
    const day = weekday as Weekday
    const assignedId = weeks[0]?.days[day]
    const planIndex = assignedId ? plans.findIndex((plan) => plan.id === assignedId) : -1
    if (planIndex >= 0) {
      if (isGenericStarterPlan(plans[planIndex]) || isUnnamedPlan(plans[planIndex])) {
        plans[planIndex] = { ...plans[planIndex], exercises: recovered }
        changed = true
      }
      continue
    }
    const newPlan: WorkoutPlan = {
      id: log.planId || newId('plan'),
      name: weekdayFull(weekday),
      exercises: recovered,
    }
    plans.push(newPlan)
    if (weeks[0]) weeks[0].days[day] = newPlan.id
    changed = true
  }

  return changed ? { ...state, plans, weeks } : state
}

function readAllSalakiviRecords(): unknown[] {
  if (typeof localStorage === 'undefined') return []
  const out: unknown[] = []
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (!key || !key.startsWith('salakivi')) continue
    try {
      const raw = localStorage.getItem(key)
      if (raw) out.push(JSON.parse(raw))
    } catch {
      /* ignore */
    }
  }
  return out
}

function namedPlansFromRecord(raw: unknown): WorkoutPlan[] {
  if (!raw || typeof raw !== 'object') return []
  const data = raw as Record<string, unknown>
  const chunks: unknown[] = [data, data.__programBackup, data.state]
  const plans: WorkoutPlan[] = []
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== 'object') continue
    const record = chunk as Record<string, unknown>
    const parsed = normalizeState({
      ...record,
      phases: Array.isArray(record.phases) ? record.phases : DEFAULT_PHASES,
      logs: record.logs && typeof record.logs === 'object' ? record.logs : {},
    })
    if (!parsed) continue
    for (const plan of parsed.plans) {
      if (isGenericStarterPlan(plan) || isUnnamedPlan(plan) || !plan.exercises.length) continue
      plans.push(plan)
    }
  }
  const live = data.__live
  if (live && typeof live === 'object') {
    const snap = live as Record<string, unknown>
    const session = snap.session && typeof snap.session === 'object' ? (snap.session as Record<string, unknown>) : null
    const sessionExercises = Array.isArray(session?.exercises) ? session.exercises : []
    const names = sessionExercises
      .map((item) =>
        item && typeof item === 'object' && typeof (item as { name?: string }).name === 'string'
          ? (item as { name: string }).name.trim()
          : '',
      )
      .filter(Boolean)
    if (names.length && !isGenericStarterNames(names) && !names.every((name) => isUnnamedExerciseName(name))) {
      const planName = typeof snap.planName === 'string' ? snap.planName : 'Kava'
      plans.push({
        id: newId('live'),
        name: planName,
        exercises: names.map((name, index) => {
          const row = sessionExercises[index] as { id?: string; restSeconds?: number } | undefined
          return {
            id: typeof row?.id === 'string' ? row.id : `live-${index}`,
            name,
            rounds: 4,
            restSeconds: typeof row?.restSeconds === 'number' ? row.restSeconds : DEFAULT_REST_SECONDS,
            machines: [{ id: `m-live-${index}`, name: 'Pink 1', baseWeightKg: 20 }],
          }
        }),
      })
    }
  }
  return plans
}

function applyNamedPlansByOrder(state: AppState, namedPlans: WorkoutPlan[]): AppState {
  if (!namedPlans.length) return state
  let changed = false
  const plans = state.plans.map((plan) => {
    if (!isGenericStarterPlan(plan) && !isUnnamedPlan(plan)) return plan
    const match =
      namedPlans.find((item) => item.name === plan.name && item.exercises.length === plan.exercises.length) ??
      namedPlans.find((item) => item.name === plan.name) ??
      namedPlans.find((item) => item.exercises.length === plan.exercises.length)
    if (!match) return plan
    changed = true
    return {
      ...plan,
      exercises: plan.exercises.map((ex, index) => {
        const named = match.exercises[index]
        if (!named || isUnnamedExerciseName(named.name) || isGenericStarterNames([named.name])) return ex
        return {
          ...ex,
          name: named.name,
          restSeconds: named.restSeconds || ex.restSeconds,
          machines: named.machines.length ? named.machines : ex.machines,
        }
      }),
    }
  })
  return changed ? { ...state, plans } : state
}

export function recoverOverwrittenProgram(
  state: AppState,
  extras?: { raw?: unknown; liveExercises?: { id: string; name: string }[] },
): AppState {
  const storedNamed = [extras?.raw, ...readAllSalakiviRecords()].flatMap((raw) => namedPlansFromRecord(raw))
  const fromBackup = programBackupFromUnknown(extras?.raw) ?? loadLocalProgramBackup()
  let next = state
  if (!hasCustomPlans(next.plans) && fromBackup && hasCustomPlans(fromBackup.plans)) {
    next = {
      ...next,
      plans: fromBackup.plans,
      weeks: fromBackup.weeks.length ? fromBackup.weeks : next.weeks,
      useRotatingWeeks: fromBackup.useRotatingWeeks,
      cycleStartDate: fromBackup.cycleStartDate || next.cycleStartDate,
      logs: Object.keys(next.logs).length ? next.logs : fromBackup.logs ?? next.logs,
    }
  }
  const names = collectExerciseNames(next, extras?.liveExercises)
  for (const plan of storedNamed) {
    for (const ex of plan.exercises) {
      if (!names.has(ex.id) && !isUnnamedExerciseName(ex.name)) names.set(ex.id, ex.name)
    }
  }
  next = stampLogNames(next, names)
  next = rebuildProgramFromHistory(next, names)
  next = applyNamedPlansByOrder(next, storedNamed)
  if (hasCustomPlans(next.plans)) saveLocalProgramBackup(next)
  ingestWeeklyArchives(extras?.raw)
  if (hasCustomPlans(next.plans)) upsertWeeklyArchive(next, extras?.raw)
  return next
}

export function cloudStatePayload(
  state: AppState,
  existing: Record<string, unknown>,
  live?: unknown,
): Record<string, unknown> {
  const backup =
    (hasCustomPlans(state.plans) ? programBackupFromState(state) : null) ??
    programBackupFromUnknown(existing) ??
    loadLocalProgramBackup()
  if (backup && hasCustomPlans(backup.plans)) {
    try {
      localStorage.setItem(PROGRAM_BACKUP_KEY, JSON.stringify(backup))
    } catch {
      /* ignore */
    }
  }
  const payload: Record<string, unknown> = {
    ...existing,
    ...state,
  }
  if (live) payload.__live = live
  else if (existing.__live) payload.__live = existing.__live
  if (backup && hasCustomPlans(backup.plans)) payload.__programBackup = backup
  else if (existing.__programBackup) payload.__programBackup = existing.__programBackup
  const archive = upsertWeeklyArchive(state, existing)
  if (archive.length) payload.__weeklyArchive = archive
  else if (existing.__weeklyArchive) payload.__weeklyArchive = existing.__weeklyArchive
  return payload
}

function findExerciseTemplate(state: AppState, exerciseId: string): ExerciseTemplate | undefined {
  for (const plan of state.plans) {
    const found = plan.exercises.find((ex) => ex.id === exerciseId)
    if (found) return found
  }
  return undefined
}

function preferCustomSameName(state: AppState, assigned: WorkoutPlan): WorkoutPlan {
  if (!isGenericStarterPlan(assigned)) return assigned
  const custom = state.plans.find(
    (plan) => plan.id !== assigned.id && plan.name === assigned.name && !isGenericStarterPlan(plan),
  )
  return custom ?? assigned
}

export function loadState(): AppState {
  try {
    let raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) {
      for (const key of LEGACY_KEYS) {
        raw = localStorage.getItem(key)
        if (raw) break
      }
    }
    if (!raw) return createDefaultState()
    return parseAppState(JSON.parse(raw))
  } catch {
    return createDefaultState()
  }
}

export function saveState(state: AppState): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
}

export function getWeekTemplateIndex(state: AppState, dateKey: string): number {
  if (!state.useRotatingWeeks) return 0
  const anchor = state.cycleStartDate || defaultCycleStart()
  const startMonday = startOfWeekMonday(parseDateKey(anchor))
  const dateMonday = startOfWeekMonday(parseDateKey(dateKey))
  const days = Math.round((dateMonday.getTime() - startMonday.getTime()) / (1000 * 60 * 60 * 24))
  const weeks = Math.floor(days / 7)
  const len = Math.max(1, state.weeks.length)
  return ((weeks % len) + len) % len
}

export function getWeekTemplateForDate(state: AppState, dateKey: string): WeekTemplate {
  const index = getWeekTemplateIndex(state, dateKey)
  return state.weeks[index] ?? state.weeks[0]
}

export function getPlan(state: AppState, planId: string): WorkoutPlan | null {
  return state.plans.find((p) => p.id === planId) ?? null
}

export function getPlanForDate(state: AppState, dateKey: string): WorkoutPlan | null {
  const template = getWeekTemplateForDate(state, dateKey)
  const weekday = parseDateKey(dateKey).getDay() as Weekday
  const planId = template.days[weekday] ?? null
  const assigned = planId ? getPlan(state, planId) : null
  const chosen = assigned ? preferCustomSameName(state, assigned) : null
  const previous = lastSameWeekdayLog(state, dateKey)
  const previousPlan = previous ? getPlan(state, previous.planId) : null
  const recovered = previous ? exercisesFromDayLog(state, previous) : []
  const recoveredCustom =
    recovered.length > 0 && !isGenericStarterNames(recovered.map((ex) => ex.name))
  if (recoveredCustom && (!chosen || isGenericStarterPlan(chosen))) {
    if (previousPlan && !isGenericStarterPlan(previousPlan)) {
      return { ...previousPlan, exercises: recovered }
    }
    if (chosen) return { ...chosen, exercises: recovered }
    return {
      id: previous?.planId ?? 'recovered',
      name: 'Kava',
      exercises: recovered,
    }
  }
  if (previousPlan && !isGenericStarterPlan(previousPlan) && (!chosen || isGenericStarterPlan(chosen))) {
    return previousPlan
  }
  return chosen
}

export function getExercisesForPlan(state: AppState, planId: string): ExerciseTemplate[] {
  return getPlan(state, planId)?.exercises ?? []
}

export function getExercisesForDate(state: AppState, dateKey: string): ExerciseTemplate[] {
  const plan = getPlanForDate(state, dateKey)
  if (plan?.exercises.length) return plan.exercises
  const previous = lastSameWeekdayLog(state, dateKey)
  if (!previous) return []
  return exercisesFromDayLog(state, previous)
}

function programRank(plans: { name: string; exercises: { name: string }[] }[]): number {
  if (hasCustomPlans(plans)) return 2
  if (plans.some((plan) => plan.exercises.length > 0 && !isGenericStarterPlan(plan))) return 1
  return 0
}

/** Ära lase näidiskaval kirjutada üle telefonis olevat isiklikku kava. */
export function preferExistingProgram(cloud: AppState, local: AppState): AppState {
  if (programRank(local.plans) > programRank(cloud.plans)) {
    return {
      ...cloud,
      plans: local.plans,
      weeks: local.weeks.length ? local.weeks : cloud.weeks,
      useRotatingWeeks: local.useRotatingWeeks,
      cycleStartDate: local.cycleStartDate || cloud.cycleStartDate,
    }
  }
  return cloud
}

export function getCalendarCycleWeekIndex(
  cycleStartDate: string,
  dateKey: string,
  phases: Phase[],
): number {
  const total = cycleWeeks(phases)
  const startMonday = startOfWeekMonday(parseDateKey(cycleStartDate))
  const dateMonday = startOfWeekMonday(parseDateKey(dateKey))
  const days = Math.round((dateMonday.getTime() - startMonday.getTime()) / (1000 * 60 * 60 * 24))
  const weeks = Math.floor(days / 7)
  return ((weeks % total) + total) % total
}

export function getPhaseProgress(
  state: AppState,
  dateKey: string = todayKey(),
): PhaseProgress {
  const cycleStart = state.cycleStartDate || defaultCycleStart()
  const cycleWeekIndex = getCalendarCycleWeekIndex(cycleStart, dateKey, state.phases)
  return {
    phase: getPhaseForCycleWeek(state.phases, cycleWeekIndex),
    cycleWeekIndex,
    weekInPhase: getWeekInPhase(state.phases, cycleWeekIndex),
  }
}

export function cycleStartDateForPhase(
  phases: Phase[],
  phaseId: PhaseId,
  fromDate: Date = new Date(),
): string {
  const monday = startOfWeekMonday(fromDate)
  const weekIndex = getFirstCycleWeekOfPhase(phases, phaseId)
  return toDateKey(addDays(monday, -weekIndex * 7))
}

export function startPhase(state: AppState, phaseId: PhaseId): AppState {
  return {
    ...state,
    cycleStartDate: cycleStartDateForPhase(state.phases, phaseId),
  }
}

export function getPhaseForDate(state: AppState, dateKey: string): Phase | null {
  if (!getPlanForDate(state, dateKey)) return null
  return getPhaseProgress(state, dateKey).phase
}

export function getSpotlightPlan(state: AppState): WorkoutPlan | null {
  const today = todayKey()
  const todayPlan = getPlanForDate(state, today)
  if (todayPlan) return todayPlan

  for (let i = 1; i <= 14; i++) {
    const d = new Date()
    d.setDate(d.getDate() + i)
    const plan = getPlanForDate(state, toDateKey(d))
    if (plan) return plan
  }

  return state.plans[0] ?? null
}

export function getSpotlightProgress(state: AppState): {
  plan: WorkoutPlan
  progress: PhaseProgress
} | null {
  const plan = getSpotlightPlan(state)
  if (!plan) return null
  return { plan, progress: getPhaseProgress(state) }
}

export function todayKey(): string {
  return toDateKey(new Date())
}

export function addMachineToExercise(
  state: AppState,
  exerciseId: string,
  machine: ExerciseMachine,
): AppState {
  return {
    ...state,
    plans: state.plans.map((p) => ({
      ...p,
      exercises: p.exercises.map((ex) =>
        ex.id === exerciseId ? { ...ex, machines: [...ex.machines, machine] } : ex,
      ),
    })),
  }
}

function buildExerciseLogSkeleton(
  ex: ExerciseTemplate,
  phase: Phase,
  state?: AppState,
  dateKey?: string,
): ExerciseLog {
  const machine = getPrimaryMachine(ex)
  const weight =
    state && dateKey
      ? weightForSelectedMachine(state, ex, machine.id, dateKey, phase)
      : suggestedWeight(machine.baseWeightKg, phase.weightMultiplier)
  return {
    exerciseId: ex.id,
    name: ex.name,
    sets: Array.from({ length: exerciseRounds(ex) }, () => ({
      machineId: machine.id,
      weightKg: weight,
      reps: phase.setsMin,
      completed: false,
    })),
  }
}

/** Viimati sellel pingil tehtud raskus (eelmine treening, mitte tänane). */
export function lastWeightForMachine(
  state: AppState,
  exercise: ExerciseTemplate,
  machineId: string,
  beforeDateKey: string,
): number | null {
  const machine = getMachine(exercise, machineId) ?? getPrimaryMachine(exercise)
  const namesMatch = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
  const dates = Object.keys(state.logs)
    .filter((key) => key < beforeDateKey)
    .sort()
    .reverse()

  for (const dateKey of dates) {
    const log = state.logs[dateKey]
    const plan = getPlan(state, log.planId)
    for (const entry of log.exercises) {
      const template =
        plan?.exercises.find((item) => item.id === entry.exerciseId) ??
        state.plans.flatMap((p) => p.exercises).find((item) => item.id === entry.exerciseId)
      const sameExercise =
        entry.exerciseId === exercise.id ||
        Boolean(template && namesMatch(template.name, exercise.name))
      if (!sameExercise) continue
      const completed = entry.sets.filter((set) => {
        if (!set.completed) return false
        if (set.machineId === machine.id) return true
        const setMachine = template ? getMachine(template, set.machineId) : undefined
        return Boolean(setMachine && namesMatch(setMachine.name, machine.name))
      })
      if (completed.length) return completed[completed.length - 1].weightKg
    }
  }
  return null
}

export function weightForSelectedMachine(
  state: AppState,
  exercise: ExerciseTemplate,
  machineId: string,
  dateKey: string,
  phase: Phase,
): number {
  const last = lastWeightForMachine(state, exercise, machineId, dateKey)
  if (last != null) return last
  const machine = getMachine(exercise, machineId) ?? getPrimaryMachine(exercise)
  return suggestedWeight(machine.baseWeightKg, phase.weightMultiplier)
}

export interface HistoryRow {
  dateKey: string
  planName: string
  exerciseName: string
  machineName: string
  setNumber: number
  weightKg: number
  reps: number
  completed: boolean
}

export function buildHistoryRows(state: AppState): HistoryRow[] {
  const rows: HistoryRow[] = []
  const dates = Object.keys(state.logs).sort().reverse()
  for (const dateKey of dates) {
    const log = state.logs[dateKey]
    const plan = getPlan(state, log.planId)
    for (const entry of log.exercises) {
      const ex =
        plan?.exercises.find((item) => item.id === entry.exerciseId) ??
        state.plans.flatMap((p) => p.exercises).find((item) => item.id === entry.exerciseId)
      entry.sets.forEach((set, index) => {
        const machine = ex ? getMachine(ex, set.machineId) : undefined
        rows.push({
          dateKey,
          planName: plan?.name ?? 'Kava',
          exerciseName: ex?.name ?? entry.name ?? 'Harjutus',
          machineName: machine?.name ?? 'Pink',
          setNumber: index + 1,
          weightKg: set.weightKg,
          reps: set.reps,
          completed: set.completed,
        })
      })
    }
  }
  return rows
}

export function isExerciseLogDone(log: DayLog, exerciseId: string): boolean {
  const entry = log.exercises.find((e) => e.exerciseId === exerciseId)
  if (!entry) return false
  if (entry.finishedEarly) return true
  return Boolean(entry.sets.length && entry.sets.every((s) => s.completed))
}

export function dayLogHasIncomplete(log: DayLog): boolean {
  return log.exercises.some((ex) => !isExerciseLogDone(log, ex.exerciseId))
}

export function ensureDayLog(state: AppState, dateKey: string): DayLog | null {
  const plan = getPlanForDate(state, dateKey)
  if (!plan || !plan.exercises.length) return null
  const phase = getPhaseProgress(state, dateKey).phase
  const existing = state.logs[dateKey]
  if (existing && existing.planId === plan.id && existing.phaseId === phase.id) {
    return existing
  }
  return {
    dateKey,
    planId: plan.id,
    phaseId: phase.id,
    exercises: plan.exercises.map((ex) => buildExerciseLogSkeleton(ex, phase, state, dateKey)),
  }
}

export function stopTodayWorkout(
  state: AppState,
  liveLog?: DayLog | null,
): { state: AppState; log: DayLog | null; error?: string } {
  const dateKey = todayKey()
  const base = liveLog?.dateKey === dateKey ? liveLog : ensureDayLog(state, dateKey)
  if (!base) {
    return { state, log: null, error: 'Täna pole treeningpäeva või kava puudub.' }
  }

  const now = new Date().toISOString()
  const log: DayLog = {
    ...base,
    startedAt: base.startedAt ?? now,
    finishedAt: undefined,
    stoppedEarly: undefined,
    workMs: base.workMs ?? 0,
    restMs: base.restMs ?? 0,
  }

  return {
    state: {
      ...state,
      logs: { ...state.logs, [dateKey]: log },
    },
    log,
  }
}

export { WEEK_ORDER }
