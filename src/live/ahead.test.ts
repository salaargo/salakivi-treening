import { describe, expect, it } from 'vitest'
import type { DayLog, ExerciseLog, SetLog } from '../types'
import { snapshotIsAhead } from './remote'
import { sessionToSnapshot, type LiveSession } from './sessionEngine'

function set(completed: boolean): SetLog {
  return { machineId: 'm', weightKg: 14, reps: 8, completed }
}

function exLog(id: string, done: number, total = 4): ExerciseLog {
  return {
    exerciseId: id,
    sets: Array.from({ length: total }, (_, i) => set(i < done)),
  }
}

const IDS = ['e0', 'e1']

function session(partial: Partial<LiveSession> = {}): LiveSession {
  const log: DayLog = {
    dateKey: '2026-11-30',
    planId: 'push',
    phaseId: 'start',
    startedAt: '2026-11-30T19:00:00.000Z',
    exercises: IDS.map((id) => exLog(id, 0)),
  }
  return {
    v: 2,
    dateKey: '2026-11-30',
    flow: 'pick',
    selected: [],
    activeSlot: 0,
    log,
    restSeconds: 60,
    restHint: '',
    restNext: '',
    pendingAfterRest: 'ready',
    sessionStartedAt: Date.parse('2026-11-30T19:00:00.000Z'),
    workMs: 0,
    restMs: 0,
    setStartedAt: null,
    lastTehtudAt: null,
    planName: 'Tõuge',
    rev: 4,
    exercises: IDS.map((id, i) => ({
      id,
      name: i === 0 ? 'Õlatõsted' : 'Press',
      restSeconds: 60,
    })),
    ...partial,
  }
}

describe('STOPP / tagasi ei tohi vanal Start-kuval kinni jääda', () => {
  it('vana ready ei kirjuta uuemat valikut üle', () => {
    const staleReady = sessionToSnapshot(session({ flow: 'ready', selected: [0], rev: 4 }))
    expect(snapshotIsAhead(staleReady, 6, 0, 'pick')).toBe(false)
  })

  it('kella uuem Start valikust tuleb ikka läbi', () => {
    const watchStart = sessionToSnapshot(session({ flow: 'ready', selected: [0], rev: 7 }))
    expect(snapshotIsAhead(watchStart, 6, 0, 'pick')).toBe(true)
  })

  it('valik ei ole seeriate tegemisest ees', () => {
    const pick = sessionToSnapshot(session({ flow: 'pick', selected: [], rev: 20 }))
    expect(snapshotIsAhead(pick, 10, 0, 'ready')).toBe(false)
    expect(snapshotIsAhead(pick, 10, 0, 'active')).toBe(false)
  })

  it('hiljem toksatud harjutus võidab kella vana Starti', () => {
    const pick = sessionToSnapshot(session({ flow: 'pick', selected: [1], rev: 5, actedAt: 9000 }))
    expect(
      snapshotIsAhead(pick, 8, 0, 'ready', { selected: [0], actedAt: 1000 }),
    ).toBe(true)
  })
})
