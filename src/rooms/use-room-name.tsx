import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { newRoomLabel } from '../../domain/room-names'
import { ApiError, isAmbiguousWrite } from '../transport/api'
import type { Membership, RefreshOverview, RoomDetails } from '../transport/api'
import { guestSession } from '../identity/guest-session'
import { useApiCopy, useCopy } from '../localization/language'
import { renameRoom } from './api/rename-room'

type Draft = { previous: string; value: string; actorVersion: number; nameRevision: number }

function draftFrom(room: Membership): Draft | undefined {
  if (room.membershipVersion === undefined || room.nameRevision === undefined) return
  return { previous: room.name, value: room.name, actorVersion: room.membershipVersion, nameRevision: room.nameRevision }
}

function isRenameConflict(error: unknown) {
  return error instanceof ApiError &&
    ['room_name_changed', 'membership_changed', 'room_closed', 'room_not_found'].includes(error.code)
}

type RoomNameOptions = {
  guest: string
  room: Membership
  refresh: RefreshOverview
  refreshAfterWrite: () => Promise<RoomDetails>
  roomReadVersion: () => number
}

// The heading and the separate saved-but-stale notice share a focus target and a read generation.
export function useRoomName({ guest, room, refresh, refreshAfterWrite, roomReadVersion }: RoomNameOptions) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const [draft, setDraft] = useState<Draft>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const locked = useRef(false)
  const [failedRefreshVersion, setFailedRefreshVersion] = useState<number>()
  const refreshPending = failedRefreshVersion !== undefined && failedRefreshVersion === roomReadVersion()

  const heading = useRef<HTMLHeadingElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)

  function focusTitle() {
    (trigger.current ?? heading.current)?.focus({ preventScroll: true })
  }

  useEffect(() => { heading.current?.focus({ preventScroll: true }) }, [])
  useLayoutEffect(() => {
    if (draft || !restoreFocus.current) return
    restoreFocus.current = false
    if (document.activeElement === document.body) focusTitle()
  }, [draft])

  async function retryRead(button: HTMLButtonElement) {
    const hadFocus = document.activeElement === button
    try { await refresh() }
    catch { return }
    if (hadFocus) requestAnimationFrame(() => {
      if (document.activeElement === button || document.activeElement === document.body) focusTitle()
    })
  }

  function closeEditor(returnFocus: boolean) {
    restoreFocus.current = returnFocus
    setDraft(undefined)
  }

  async function recoverRename(failure: unknown, submitted: { name: string; actorVersion: number }, returnFocus: boolean) {
    const uncertain = isAmbiguousWrite(failure)
    if (!uncertain && !isRenameConflict(failure)) {
      setError(apiMessage(failure))
      return
    }

    const latest = await refreshAfterWrite().catch(() => undefined)
    if (latest) {
      const current = latest.room
      const cannotContinue = current.closedAt !== null || current.membershipVersion !== submitted.actorVersion
      const confirmedByRead = uncertain && current.name === submitted.name
      if (cannotContinue || confirmedByRead) return closeEditor(returnFocus)
      setDraft(draftFrom(current))
    }
    setError(apiMessage(failure))
  }

  async function saveName(source: 'enter' | 'blur') {
    const returnFocus = source === 'enter'
    if (!draft || locked.current || room.closedAt !== null) return
    // An unchanged legacy title need not pass the current input rules.
    if (draft.value === draft.previous) return closeEditor(returnFocus)
    const name = newRoomLabel(draft.value)
    if (!name) {
      setError(copy('Введи назву кімнати до 80 символів.', 'Enter a room name of up to 80 characters.'))
      return
    }
    if (name === draft.previous) return closeEditor(returnFocus)

    const change = { roomId: room.id, name, actorVersion: draft.actorVersion, nameRevision: draft.nameRevision }
    locked.current = true
    setSaving(true)
    setError('')
    try {
      await guestSession.scoped(guest, actor => renameRoom(actor, change))
      // A receipt confirms the write. Only a fresh snapshot can supply the latest title.
      const versionAtReceipt = roomReadVersion()
      try { await refreshAfterWrite() }
      catch { setFailedRefreshVersion(versionAtReceipt) }
      closeEditor(returnFocus)
    } catch (failure) {
      await recoverRename(failure, change, returnFocus)
    } finally {
      locked.current = false
      setSaving(false)
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape' && !locked.current) {
      setError('')
      closeEditor(true)
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      void saveName('enter')
    }
  }

  function renderTitle() {
    const initial = room.closedAt === null ? draftFrom(room) : undefined
    if (!initial) return <bdi>{room.name}</bdi>
    if (!draft) return <button ref={trigger} className="room-name-trigger" type="button"
      title={copy('Перейменувати кімнату', 'Rename room')}
      onClick={() => { setError(''); setDraft(initial) }}><bdi>{room.name}</bdi></button>

    return <input className="room-name-input" aria-label={copy('Назва кімнати', 'Room name')} value={draft.value}
      maxLength={80} readOnly={saving} aria-busy={saving || undefined} aria-invalid={Boolean(error)} autoFocus
      onChange={event => { setDraft({ ...draft, value: event.target.value }); setError('') }}
      onBlur={() => void saveName('blur')} onKeyDown={handleKeyDown} />
  }

  return { heading: <h1 ref={heading} tabIndex={-1}>{renderTitle()}</h1>, error, refreshPending, retryRead }
}
