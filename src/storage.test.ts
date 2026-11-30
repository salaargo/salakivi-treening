import { describe, expect, it } from 'vitest'
import { createStarterState, isGenericStarterPlan } from './seed/starterState'
import {
  applyForeignProgram,
  getExercisesForDate,
  getPlanForDate,
  isPlaceholderWorkout,
  lastSameWeekdayLog,
  mergeWeeklyArchives,
  parseAppState,
  preferExistingProgram,
  previousWeekArchive,
  rebuildProgramFromHistory,
  recoverOverwrittenProgram,
  restoreFromWeeklyArchive,
  type WeeklyArchiveEntry,
} from './storage'
import { hasCustomPlans, isUnnamedPlan } from './seed/starterState'
import type { AppState, DayLog, ExerciseTemplate, WorkoutPlan } from './types'

function plan(id: string, name: string, exercises: ExerciseTemplate[]): WorkoutPlan {
  return { id, name, exercises }
}

function ex(id: string, name: string): ExerciseTemplate {
  return {
    id,
    name,
    rounds: 4,
    restSeconds: 90,
    machines: [{ id: `m-${id}`, name: 'Pink', baseWeightKg: 20 }],
  }
}

function log(dateKey: string, planId: string, exerciseIds: string[]): DayLog {
  return {
    dateKey,
    planId,
    phaseId: 'start',
    startedAt: `${dateKey}T14:00:00.000Z`,
    exercises: exerciseIds.map((id) => ({
      exerciseId: id,
      name: id,
      sets: [{ machineId: `m-${id}`, weightKg: 30, reps: 8, completed: true }],
    })),
  }
}

describe('eelmise nädala kava, mitte näidise Tõmme', () => {
  it('tunneb näidiskava Tõmme harjutused ära', () => {
    const starter = createStarterState()
    const tomme = starter.plans.find((item) => item.name === 'Tõmme')
    expect(tomme && isGenericStarterPlan(tomme)).toBe(true)
  })

  it('vahelduvad nädalad on vaikimisi väljas', () => {
    const parsed = parseAppState({
      phases: createStarterState().phases,
      plans: createStarterState().plans,
      weeks: createStarterState().weeks,
      logs: {},
      cycleStartDate: '2026-10-05',
    })
    expect(parsed.useRotatingWeeks).toBe(false)
  })

  it('kolmapäeval võtab eelmise nädala oma kava, mitte malliharjutusi', () => {
    const starter = createStarterState()
    const customPull = plan('plan-custom-pull', 'Tõmme', [
      ex('ex-row', 'Kangi rida'),
      ex('ex-face', 'Face pull'),
      ex('ex-curl', 'Haamer-curl'),
    ])
    const state: AppState = {
      ...starter,
      plans: [...starter.plans, customPull],
      logs: {
        '2026-11-18': log('2026-11-18', 'plan-custom-pull', ['ex-row', 'ex-face', 'ex-curl']),
      },
    }
    const chosen = getPlanForDate(state, '2026-11-25')
    expect(chosen?.id).toBe('plan-custom-pull')
    expect(getExercisesForDate(state, '2026-11-25').map((item) => item.name)).toEqual([
      'Kangi rida',
      'Face pull',
      'Haamer-curl',
    ])
    expect(lastSameWeekdayLog(state, '2026-11-25')?.dateKey).toBe('2026-11-18')
  })

  it('ei kirjuta telefoni isiklikku kava näidiskavaga üle', () => {
    const starter = createStarterState()
    const local: AppState = {
      ...starter,
      plans: [
        plan('mine', 'Tõmme', [ex('a', 'Kangi rida'), ex('b', 'Face pull')]),
      ],
    }
    const merged = preferExistingProgram(starter, local)
    expect(merged.plans[0]?.exercises.map((item) => item.name)).toEqual(['Kangi rida', 'Face pull'])
  })

  it('taastab eelmise kolmapäeva nimed, kui kava id-d on üle kirjutatud', () => {
    const starter = createStarterState()
    const state: AppState = {
      ...starter,
      logs: {
        '2026-11-18': {
          dateKey: '2026-11-18',
          planId: 'old-pull',
          phaseId: 'start',
          startedAt: '2026-11-18T14:00:00.000Z',
          exercises: [
            {
              exerciseId: 'old-1',
              name: 'Kangi rida',
              sets: [{ machineId: 'm1', weightKg: 40, reps: 8, completed: true }],
            },
            {
              exerciseId: 'old-2',
              name: 'Face pull',
              sets: [{ machineId: 'm2', weightKg: 12, reps: 10, completed: true }],
            },
            {
              exerciseId: 'old-3',
              name: 'Haamer-curl',
              sets: [{ machineId: 'm3', weightKg: 14, reps: 10, completed: true }],
            },
          ],
        },
      },
    }
    expect(getExercisesForDate(state, '2026-11-25').map((item) => item.name)).toEqual([
      'Kangi rida',
      'Face pull',
      'Haamer-curl',
    ])
    expect(isPlaceholderWorkout(state, '2026-11-25')).toBe(false)
  })

  it('jätab alustamata näidise logi vahele ja ei lukusta näidiskavaga', () => {
    const starter = createStarterState()
    const tomme = starter.plans.find((item) => item.name === 'Tõmme')
    const state: AppState = {
      ...starter,
      logs: {
        '2026-11-18': {
          dateKey: '2026-11-18',
          planId: 'old-pull',
          phaseId: 'start',
          startedAt: '2026-11-18T14:00:00.000Z',
          exercises: [
            {
              exerciseId: 'old-1',
              name: 'Kangi rida',
              sets: [{ machineId: 'm1', weightKg: 40, reps: 8, completed: true }],
            },
          ],
        },
        '2026-11-25': {
          dateKey: '2026-11-25',
          planId: tomme?.id ?? 'x',
          phaseId: 'start',
          exercises: (tomme?.exercises ?? []).map((item) => ({
            exerciseId: item.id,
            name: item.name,
            sets: [{ machineId: item.machines[0]?.id ?? 'm', weightKg: 10, reps: 8, completed: false }],
          })),
        },
      },
    }
    expect(lastSameWeekdayLog(state, '2026-11-25')?.dateKey).toBe('2026-11-18')
    const parsed = parseAppState(state)
    const tommeAfter = parsed.plans.find((item) => item.name === 'Tõmme')
    expect(tommeAfter?.exercises.map((item) => item.name)).toEqual(['Kangi rida'])
    expect(parsed.logs['2026-11-25']).toBeUndefined()
  })

  it('näitab näidise asemel hoiatust, kui ajaloo nimed puuduvad', () => {
    const starter = createStarterState()
    const state: AppState = {
      ...starter,
      logs: {
        '2026-11-18': {
          dateKey: '2026-11-18',
          planId: 'old-pull',
          phaseId: 'start',
          startedAt: '2026-11-18T14:00:00.000Z',
          exercises: [
            {
              exerciseId: 'old-1',
              sets: [{ machineId: 'm1', weightKg: 40, reps: 8, completed: true }],
            },
          ],
        },
      },
    }
    expect(isPlaceholderWorkout(state, '2026-11-25')).toBe(true)
    expect(getPlanForDate(state, '2026-11-25')?.name).toBe('Tõmme')
  })

  it('taastab kogu nädala kava treeningajaloost, kui näidis on üle kirjutanud', () => {
    const starter = createStarterState()
    const state: AppState = {
      ...starter,
      logs: {
        '2026-11-16': {
          dateKey: '2026-11-16',
          planId: 'old-push',
          phaseId: 'start',
          startedAt: '2026-11-16T16:00:00.000Z',
          exercises: [
            {
              exerciseId: 'p1',
              name: 'Kaldpress',
              sets: [{ machineId: 'm1', weightKg: 45, reps: 8, completed: true }],
            },
            {
              exerciseId: 'p2',
              name: 'Dipid',
              sets: [{ machineId: 'm2', weightKg: 20, reps: 8, completed: true }],
            },
          ],
        },
        '2026-11-18': {
          dateKey: '2026-11-18',
          planId: 'old-pull',
          phaseId: 'start',
          startedAt: '2026-11-18T16:00:00.000Z',
          exercises: [
            {
              exerciseId: 'r1',
              name: 'Kangi rida',
              sets: [{ machineId: 'm3', weightKg: 50, reps: 8, completed: true }],
            },
            {
              exerciseId: 'r2',
              name: 'Face pull',
              sets: [{ machineId: 'm4', weightKg: 12, reps: 12, completed: true }],
            },
          ],
        },
        '2026-11-20': {
          dateKey: '2026-11-20',
          planId: 'old-legs',
          phaseId: 'start',
          startedAt: '2026-11-20T16:00:00.000Z',
          exercises: [
            {
              exerciseId: 'l1',
              name: 'Hack-kükk',
              sets: [{ machineId: 'm5', weightKg: 80, reps: 8, completed: true }],
            },
          ],
        },
      },
    }
    const restored = rebuildProgramFromHistory(state)
    expect(hasCustomPlans(restored.plans)).toBe(true)
    expect(getExercisesForDate(restored, '2026-11-23').map((item) => item.name)).toEqual([
      'Kaldpress',
      'Dipid',
    ])
    expect(getExercisesForDate(restored, '2026-11-25').map((item) => item.name)).toEqual([
      'Kangi rida',
      'Face pull',
    ])
    expect(getExercisesForDate(restored, '2026-11-27').map((item) => item.name)).toEqual(['Hack-kükk'])
  })

  it('võtab kava tagasi varukoopiast, kui näidis kirjutas plaanid üle', () => {
    const starter = createStarterState()
    const raw = {
      ...starter,
      logs: {},
      __programBackup: {
        plans: [plan('mine', 'Tõmme', [ex('a', 'Kangi rida'), ex('b', 'Face pull')])],
        weeks: starter.weeks,
        useRotatingWeeks: false,
        cycleStartDate: starter.cycleStartDate,
        logs: {},
        savedAt: '2026-11-18T10:00:00.000Z',
      },
    }
    const parsed = parseAppState(raw)
    expect(parsed.plans.some((item) => item.exercises.some((ex) => ex.name === 'Kangi rida'))).toBe(
      true,
    )
  })

  it('ei pea Harjutus 1–5 päris kavaks', () => {
    const unnamed = plan('pull', 'Tõmme', [
      ex('u1', 'Harjutus 1'),
      ex('u2', 'Harjutus 2'),
      ex('u3', 'Harjutus 3'),
      ex('u4', 'Harjutus 4'),
      ex('u5', 'Harjutus 5'),
    ])
    expect(isUnnamedPlan(unnamed)).toBe(true)
    expect(hasCustomPlans([unnamed])).toBe(false)
  })

  it('paneb kella/varukoopia nimed järjekorras nimeta Tõmme harjutustele', () => {
    const starter = createStarterState()
    const unnamedPull = plan('pull', 'Tõmme', [
      ex('u1', 'Harjutus 1'),
      ex('u2', 'Harjutus 2'),
      ex('u3', 'Harjutus 3'),
      ex('u4', 'Harjutus 4'),
      ex('u5', 'Harjutus 5'),
    ])
    const state: AppState = {
      ...starter,
      plans: starter.plans.map((item) => (item.name === 'Tõmme' ? unnamedPull : item)),
    }
    const recovered = recoverOverwrittenProgram(state, {
      raw: {
        __live: {
          planName: 'Tõmme',
          session: {
            exercises: [
              { id: 'a', name: 'Kangi rida', restSeconds: 90 },
              { id: 'b', name: 'Face pull', restSeconds: 90 },
              { id: 'c', name: 'Haamer-curl', restSeconds: 90 },
              { id: 'd', name: 'Lat-tõmme kitsas', restSeconds: 90 },
              { id: 'e', name: 'Seljatoe rida', restSeconds: 90 },
            ],
          },
        },
      },
    })
    const tomme = recovered.plans.find((item) => item.name === 'Tõmme')
    expect(tomme?.exercises.map((item) => item.name)).toEqual([
      'Kangi rida',
      'Face pull',
      'Haamer-curl',
      'Lat-tõmme kitsas',
      'Seljatoe rida',
    ])
  })

  it('taastab eelmise nädala kava arhiivist ja jätab logid alles', () => {
    const starter = createStarterState()
    const oldPlans = [plan('mine', 'Tõmme', [ex('a', 'Kangi rida'), ex('b', 'Face pull')])]
    const currentPlans = [plan('hand', 'Tõmme', [ex('x', 'Uus rida'), ex('y', 'Uus curl')])]
    const archive: WeeklyArchiveEntry = {
      weekStart: '2026-11-16',
      savedAt: '2026-11-22T10:00:00.000Z',
      label: '16. nov – 22. nov 2026',
      plans: oldPlans,
      weeks: starter.weeks,
      useRotatingWeeks: false,
      cycleStartDate: starter.cycleStartDate,
    }
    const state: AppState = {
      ...starter,
      plans: currentPlans,
      logs: {
        '2026-11-30': log('2026-11-30', 'hand', ['x']),
      },
    }
    const restored = restoreFromWeeklyArchive(state, '2026-11-16', [archive])
    expect(restored.plans[0]?.exercises.map((item) => item.name)).toEqual(['Kangi rida', 'Face pull'])
    expect(restored.logs['2026-11-30']?.planId).toBe('hand')
    expect(previousWeekArchive([archive], '2026-11-30')?.weekStart).toBe('2026-11-16')
    expect(mergeWeeklyArchives([archive], [archive])).toHaveLength(1)
  })

  it('võtab teise kasutaja kava, logid jäävad', () => {
    const starter = createStarterState()
    const ardo: AppState = {
      ...starter,
      plans: [plan('ardo-pull', 'Tõmme', [ex('a', 'Kangi rida'), ex('b', 'Face pull')])],
    }
    const argo: AppState = {
      ...starter,
      plans: [plan('hand', 'Tõmme', [ex('x', 'Uus rida')])],
      logs: { '2026-11-30': log('2026-11-30', 'hand', ['x']) },
    }
    const next = applyForeignProgram(argo, ardo)
    expect(next.plans[0]?.exercises.map((item) => item.name)).toEqual(['Kangi rida', 'Face pull'])
    expect(next.logs['2026-11-30']?.exercises[0]?.exerciseId).toBe('x')
  })
})
