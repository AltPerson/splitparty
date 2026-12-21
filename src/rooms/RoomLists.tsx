import { Link, useNavigate } from 'react-router'
import { useEffect, useRef } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { formerRoomsKey, guestSession } from '../identity/guest-session'
import { useCopy } from '../localization/language'
import { RoomParticipantIcons } from './RoomParticipantIcons'
import { QueryProblem } from '../shared/feedback/route-failure'
import { Icon } from '../shared/ui/Icon'
import { listFormerRooms } from './api/room-lists'
import type { FormerRoom, FormerRoomPage, ListedMembership } from './api/room-lists'
import { MembershipControl } from './MembershipControl'
import { financePath, recordRoomActivity, returnPath, roomPath } from './navigation'
import { DeleteRoomButton } from './RoomDeletion'

interface RoomListProps {
  guest: string
}

interface MembershipsProps extends RoomListProps {
  rooms: ListedMembership[]
  focus: boolean
}

export function Memberships({ rooms, focus, guest }: MembershipsProps) {
  const navigate = useNavigate()
  const copy = useCopy()
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (focus) heading.current?.focus()
  }, [focus])

  function status(room: ListedMembership) {
    if (room.finalized) return copy('Пораховано', 'Settled')
    return room.closedAt === null ? copy('Відкрита', 'Open') : copy('Закрита', 'Closed')
  }

  return <section className="surface panel form-stack" aria-labelledby="my-rooms">
    <h2 id="my-rooms" tabIndex={-1} ref={heading}>{copy('Мої кімнати', 'My rooms')}</h2>
    <ul className="list roster membership-list">
      {rooms.map((room) => <li key={room.id}>
        <div className="membership-title">
          <strong><bdi>{room.name}</bdi></strong>
          <span id={`membership-status-${room.id}`} className={room.closedAt === null ? 'room-badge' : 'room-badge room-badge-closed'}>
            {status(room)}
          </span>
        </div>
        <RoomParticipantIcons count={room.participantCount} names={room.participantPreview} />
        <div className="membership-actions">
          <Link className="icon-button membership-enter" onClick={recordRoomActivity} to={roomPath(room.id)} title={copy('Увійти до кімнати', 'Enter room')}
            aria-label={copy(`Увійти до кімнати: ${room.name}`, `Enter room: ${room.name}`)} aria-describedby={`membership-status-${room.id}`}>
            <Icon name="enter" />
          </Link>
          <DeleteRoomButton room={room} />
          <MembershipControl guest={guest} room={room} finished={(action, unfinished) => {
            if (action === 'leave' && unfinished) void navigate(financePath(room.id))
            else heading.current?.focus({ preventScroll: true })
          }} />
        </div>
      </li>)}
    </ul>
  </section>
}

function useFormerRooms(guest: string) {
  const query = useInfiniteQuery({
    queryKey: formerRoomsKey(guest),
    initialPageParam: null as string | null,
    getNextPageParam: (page: FormerRoomPage) => page.nextAfter ?? undefined,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    gcTime: 0,
    queryFn: ({ signal, pageParam }) =>
      guestSession.scoped(guest, actor => listFormerRooms(actor, pageParam, signal), signal),
  })
  const { hasNextPage, isFetching, isError, fetchNextPage } = query
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError) void fetchNextPage()
  }, [hasNextPage, isFetching, isError, fetchNextPage])
  return query
}

export function FormerRooms({ guest }: RoomListProps) {
  const copy = useCopy()
  const query = useFormerRooms(guest)
  if (query.isError) return <QueryProblem error={query.error} retry={() => void query.refetch()} busy={query.isFetching} />
  const loading = <p className="sr-only" role="status">{copy('Перевіряємо доступні розрахунки…', 'Checking available balances…')}</p>
  if (query.isPending) return loading

  // Pages may overlap. Keep the first position and the latest permissions.
  const rooms = new Map<string, FormerRoom>()
  for (const page of query.data.pages) {
    for (const room of page.rooms) rooms.set(room.id, room)
  }
  if (!rooms.size) return query.hasNextPage ? loading : null
  return <section className="surface panel form-stack" aria-labelledby="former-rooms">
    <h2 id="former-rooms">{copy('Розрахунки з попередніх кімнат', 'Balances from previous rooms')}</h2>
    <ul className="list roster membership-list">
      {[...rooms.values()].map(({ id, name, pending, finalized, participantCount, participantPreview, canReturn }) => <li key={id}>
        <div className="membership-title">
          <strong><bdi>{name}</bdi></strong>
          {finalized && <span className="room-badge">{copy('Пораховано', 'Settled')}</span>}
          {pending && <span className="room-badge room-badge-closed">{copy('Є непораховані витрати', 'Unsettled expenses')}</span>}
        </div>
        {participantCount !== undefined && <RoomParticipantIcons count={participantCount} names={participantPreview} />}
        <div className="membership-actions">
          <Link className="icon-button former-room-calculations" to={financePath(id)} onClick={recordRoomActivity}
            title={copy('Переглянути розрахунки', 'View balances')}
            aria-label={copy(`Переглянути розрахунки: ${name}`, `View balances: ${name}`)}>
            <Icon name="wallet" />
          </Link>
          {canReturn && <Link className="icon-button membership-enter" to={returnPath(id)} onClick={recordRoomActivity}
            title={copy('Повернутися до кімнати', 'Return to room')}
            aria-label={copy(`Повернутися до кімнати: ${name}`, `Return to room: ${name}`)}
            aria-haspopup="dialog">
            <Icon name="enter" />
          </Link>}
        </div>
      </li>)}
    </ul>
  </section>
}
