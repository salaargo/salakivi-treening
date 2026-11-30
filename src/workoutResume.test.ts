import { describe, expect, it } from 'vitest'
import type { DayLog, ExerciseLog, SetLog } from './types'
import { bootWorkout } from './workoutResume'

function set(completed: boolean): SetLog {
  return { machineId: 'm', weightKg: 20, reps: 8, completed }
}

function exLog(id: string, done: number, total = 4): ExerciseLog {
  return {
    exerciseId: id,
    sets: Array.from({ length: total }, (_, i) => set(i < done)),
  }
}

const IDS = ['e0', 'e1', 'e2', 'e3']

function dayLog(doneByIndex: number[], extra?: Partial<DayLog>): DayLog {
  return {
    dateKey: '2026-11-25',
    planId: 'pull',
    phaseId: 'start',
    startedAt: '2026-11-25T14:00:00.000Z',
    exercises: IDS.map((id, i) => exLog(id, doneByIndex[i] ?? 0)),
    ...extra,
  }
}

describe('bootWorkout lõpetatud päev', () => {
  it('lõpetatud päev ei ava valikut uuesti', () => {
    const log = dayLog([4, 4, 0, 0], { finishedAt: '2026-11-25T16:00:00.000Z' })
    const boot = bootWorkout({
      dateKey: '2026-11-25',
      log,
      exercises: IDS.map((id) => ({ id })),
      snap: null,
      rest: null,
    })
    expect(boot.flow).toBe('sauna')
    expect(boot.log?.finishedAt).toBe('2026-11-25T16:00:00.000Z')
  })

  it('kui kava harjutused on tehtud, jääb Sauna ka vanade logiridadega', () => {
    const log = dayLog([4, 4, 4, 4], {
      finishedAt: '2026-11-25T16:00:00.000Z',
      exercises: [...dayLog([4, 4, 4, 4]).exercises, exLog('ghost-old', 0)],
    })
    const boot = bootWorkout({
      dateKey: '2026-11-25',
      log,
      exercises: IDS.map((id) => ({ id })),
      snap: null,
      rest: null,
    })
    expect(boot.flow).toBe('sauna')
  })
})
