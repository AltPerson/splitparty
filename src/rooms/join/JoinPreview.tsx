import { useCopy } from '../../localization/language'
import { useId, useState } from 'react'
import { ParticipantNameField } from '../../shared/ui/ParticipantNameField'
import type { FormEvent, ReactNode } from 'react'
import type { InvitationPage } from '../../../domain/invitation-preview'
import { newParticipantName } from '../../../domain/room-names'
import { retainedRoomProfileLimit } from '../../../domain/room-capacity'
import type { OfferedProfile } from '../../transport/api'
import type { InvitationPreview, JoinIdentity } from '../api/join-room'
import welcome from '../../assets/art/room-welcome.webp'
import { Icon } from '../../shared/ui/Icon'

export function JoinPreviewLayout({ room, children }: {
  room?: { name: string; finalized?: boolean }
  children: ReactNode
}) {
  const copy = useCopy()
  return <div className="form-stack join-preview">
    <img className="entry-modal-hero" src={welcome} width="1152" height="648" alt="" />
    {room && <div className="join-room-title">
      <h2><bdi>{room.name}</bdi></h2>
      {room.finalized !== undefined && <span className="room-badge">{room.finalized ? copy("Пораховано", "Settled") : copy("Відкрита", "Open")}</span>}
    </div>}
    {children}
  </div>
}

export function JoinRoster({ count, children }: { count: number; children: ReactNode }) {
  const copy = useCopy()
  const title = useId()
  return <section className="surface panel form-stack" aria-labelledby={title}>
    <h2 id={title}>{copy("Уже в кімнаті ·", "Already in the room ·")} {count}</h2>
    {children}
  </section>
}

export function JoinProfileChip({ displayName, unclaimed }: { displayName: string; unclaimed?: boolean }) {
  const copy = useCopy()
  return <li>
    <span className="join-initial" aria-hidden="true">{Array.from(displayName)[0]?.toLocaleUpperCase('uk')}</span>
    <span><bdi>{displayName}</bdi>{unclaimed && <> <small className="muted">{copy("(вільний профіль)", "(available profile)")}</small></>}</span>
  </li>
}

export function JoinPreview({ preview, available, choice, choose, offered, blocked, loading, submitting, feedback, loadMore, join, cancel }: {
  preview: InvitationPreview
  available: boolean
  choice: string
  choose: (choice: string) => void
  offered?: OfferedProfile
  blocked: boolean
  loading?: InvitationPage['group'] | 'refresh'
  submitting: boolean
  feedback: ReactNode
  loadMore: (group: InvitationPage['group']) => void
  join: (identity: JoinIdentity) => Promise<void>
  cancel: () => void
}) {
  const copy = useCopy()
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const { claimedDisplayNames, claimedCount, unclaimedParticipants } = preview
  const unclaimedCount = preview.participantCount - claimedCount
  const free = offered ? unclaimedParticipants.some(({ id }) => id === offered.id)
    ? unclaimedParticipants.map((profile) => profile.id === offered.id ? offered : profile)
    : [...unclaimedParticipants, offered] : unclaimedParticipants
  const selected = free.find(({ id }) => id === choice)
  const canCreateProfile = !preview.finalized && (preview.retainedProfileCount ?? preview.participantCount) < retainedRoomProfileLimit
  const newProfile = canCreateProfile && (choice === 'new' || unclaimedCount === 0 && !offered)
  const singleProfile = unclaimedCount === 1 && free.length === 1
  const profiles = [
    ...claimedDisplayNames.map((displayName) => ({ key: `claimed-${displayName}`, displayName, unclaimed: false })),
    ...free.map(({ id, displayName }) => ({ key: id, displayName, unclaimed: true })),
  ]

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (blocked || loading || !available) return
    if (selected) void join({ participantId: selected.id,
      rosterVersion: selected.id === offered?.id ? offered.rosterVersion : preview.rosterVersion })
    else if (newProfile) {
      const profile = newParticipantName(name)
      if (!profile) { setError(copy("Введи ім’я до 80 символів.", "Enter a name of up to 80 characters.")); return }
      void join({ displayName: profile.display })
    }
  }
  function more(group: InvitationPage['group'], loaded: number, total: number) {
    return loaded < total && <button type="button" className="button soft" disabled={blocked || Boolean(loading)}
      aria-busy={loading === group || undefined}
      onClick={() => loadMore(group)} aria-label={group === 'claimed' ? copy("Показати ще учасників", "Show more participants") : copy("Показати ще вільні профілі", "Show more available profiles")}>
      {copy("Показати ще ·", "Show more ·")} {loaded} {copy("із", "of")} {total}
    </button>
  }
  return <JoinPreviewLayout room={available ? { name: preview.room.name, finalized: preview.finalized ?? false } : undefined}>
    {available && <JoinRoster count={preview.participantCount}>
      {profiles.length === 0 ? <p className="muted">{copy("Ще ніхто не приєднався.", "No one has joined yet.")}</p> :
        <ul className="join-names" role="list">{profiles.map(({ key, displayName, unclaimed }) =>
          <JoinProfileChip key={key} displayName={displayName} unclaimed={unclaimed} />)}</ul>}
      {more('claimed', claimedDisplayNames.length, claimedCount)}
    </JoinRoster>}
    <form className="surface panel form-stack" onSubmit={submit}>
      {available && <>
        {(unclaimedCount > 0 || offered) && <fieldset className="party-group join-options" disabled={blocked || Boolean(loading)}>
          <legend>{singleProfile ? copy("Є вільний профіль", "An available profile") : copy("Обери свій профіль", "Choose your profile")}</legend>
          <p className="muted">{copy("Хтось із кімнати міг підготувати твій профіль заздалегідь.", "Someone in the room may have created a profile for you.")}</p>
          {free.map(({ id, displayName }) => <label key={id} className="join-option">
            <input type="radio" name="profile" checked={choice === id} onChange={() => { choose(id); setError('') }} />
            <span dir="auto">{displayName}</span><small>{copy("Вільний", "Available")}</small>
          </label>)}
          {more('unclaimed', unclaimedParticipants.length, unclaimedCount)}
          {canCreateProfile && <label className="join-option join-new-profile"><input type="radio" name="profile" checked={choice === 'new'}
            onChange={() => { choose('new'); setError('') }} /><span>{copy("Створити свій профіль", "Create my profile")}</span></label>}
        </fieldset>}
        {newProfile && <ParticipantNameField own autoComplete="nickname" value={name} disabled={blocked || Boolean(loading)}
          onChange={(event) => { setName(event.target.value); setError('') }} />}
        {error && <p role="alert" className="field-error">{error}</p>}
        {!canCreateProfile && !preview.finalized && <p className="muted">{copy("Усі місця для нових профілів зайняті.", "All slots for new profiles are taken.")}</p>}
        {preview.finalized && unclaimedCount === 0 && <p className="muted">{copy("Підрахунок завершено. Вільних профілів немає.", "The room is settled and no profiles are available.")}</p>}
        {(canCreateProfile || unclaimedCount > 0 || offered) && <button type="submit" className="button primary" disabled={blocked || Boolean(loading) || !selected && !newProfile}
          aria-busy={submitting || undefined}>
          {selected ? <>{copy("Приєднатися як", "Join as")} <bdi>{selected.displayName}</bdi></> :
            newProfile ? copy("Приєднатися", "Join") : <>{copy("Продовжити", "Continue")} <Icon name="arrow" size={18} /></>}
        </button>}
      </>}
      {feedback}
      <button className="button quiet" type="button" onClick={cancel} disabled={submitting}>{copy("Скасувати", "Cancel")}</button>
    </form>
  </JoinPreviewLayout>
}
