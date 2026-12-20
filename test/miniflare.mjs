import process from 'node:process'

// Miniflare's signal handlers call process.exit before the runner can await
// disposal. Keep its exit hook and all handlers installed before construction.
export function createMiniflare(Miniflare, options) {
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  const existing = signals.map(name => process.listeners(name))
  try {
    return new Miniflare(options)
  } finally {
    for (const [index, name] of signals.entries()) {
      for (const listener of process.listeners(name)) {
        if (!existing[index].includes(listener)) process.off(name, listener)
      }
    }
  }
}
