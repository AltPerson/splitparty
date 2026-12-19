export type WorkerEnv = {
  DB: D1Database
  ROOM_SYNC?: DurableObjectNamespace
  ALLOW_LOCAL_HTTP?: string
  SESSION_IDLE_SECONDS?: string
  SESSION_ABSOLUTE_SECONDS?: string
  RECOVERY_TTL_SECONDS?: string
  ROOM_DAILY_CREATION_LIMIT?: string
}
