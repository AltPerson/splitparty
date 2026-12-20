import { useRef, useState } from 'react'

// One lock per open sheet. A successful write keeps it through the refresh
// and closing animation. A refusal releases it for an explicit retry.
export function useFinancialDialog<Action extends string>(onStart?: () => void) {
  const phase = useRef<'idle' | 'running' | 'closing'>('idle')
  const [pendingAction, setPendingAction] = useState<Action>()

  function isLocked() {
    return phase.current !== 'idle'
  }

  function holdUntilClose() {
    phase.current = 'closing'
  }

  async function run(action: Action, task: () => Promise<void>) {
    if (isLocked()) return
    phase.current = 'running'
    setPendingAction(action)
    try {
      onStart?.()
      await task()
    } finally {
      if (phase.current === 'running') {
        phase.current = 'idle'
        setPendingAction(undefined)
      }
    }
  }

  return { pendingAction, busy: pendingAction !== undefined, run, isLocked, holdUntilClose }
}
