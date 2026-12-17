export const roomPath = (id: string) => `/rooms/${id}`
export const returnPath = (id: string) => `/#return-${id}`
export const financePath = (id: string) => `/#calculations-${id}`
export type Navigate = (path: string, replace?: boolean) => void
