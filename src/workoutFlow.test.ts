import { describe, expect, it } from 'vitest'
import { afterSetAction } from './workoutFlow'

describe('afterSetAction', () => {
  it('ühe harjutuse seeria järel jääb pausile, mitte valikusse', () => {
    expect(
      afterSetAction({
        selectedLength: 1,
        activeSlot: 0,
        otherSlot: 1,
        thisCompleted: 1,
        otherCompleted: 0,
        thisDone: false,
        otherStillOpen: false,
        allDone: false,
      }),
    ).toEqual({ kind: 'continue', nextSlot: 0, rest: true })
  })

  it('kui harjutus sai otsa, minnakse järgmise harjutuse valikusse', () => {
    expect(
      afterSetAction({
        selectedLength: 1,
        activeSlot: 0,
        otherSlot: 1,
        thisCompleted: 4,
        otherCompleted: 0,
        thisDone: true,
        otherStillOpen: false,
        allDone: false,
      }),
    ).toEqual({ kind: 'pick' })
  })
})
