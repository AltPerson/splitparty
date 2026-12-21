import { useLayoutEffect, useRef } from 'react'

// A pending request can outlive the screen in a same-document navigation.
export function useMounted() {
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  return mounted
}
