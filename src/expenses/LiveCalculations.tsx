import { readCalculation } from './api/calculations'
import { useState } from 'react'
import { useApiCopy, useCopy } from '../localization/language'
import { useQuery } from '@tanstack/react-query'
import { ApiError, roomReadRetryAt } from '../transport/api'
import type { Calculation, Membership } from '../transport/api'
import { CalculationResults } from './CalculationResults'
import { guestSession, personalFinanceKey, queryClient } from '../identity/guest-session'
import { ListSkeleton } from '../shared/ui/ListSkeleton'
import { Icon } from '../shared/ui/Icon'
import { Sheet } from '../shared/ui/Sheet'
import { RoomSyncNotice, useRoomSync } from '../realtime/use-room-sync'
import { RoomCurrencyContext, useRoomCurrency } from '../localization/room-currency'

export type RoomCalculations = {
  data?: Calculation; busy: boolean; error: unknown; show: (open: boolean) => void
}

export function LiveCalculations({guest,room,direct,live,realtime=false}:{
  guest:string; room:Membership | {id:string}; direct?:()=>void; live?:RoomCalculations; realtime?:boolean
}) {
  const roomCurrency = useRoomCurrency()
  const { apiMessage } = useApiCopy()
  const copy = useCopy()
  const [open,setOpen]=useState(Boolean(direct))
  const key=personalFinanceKey(guest,room.id)
  const viewer='participantId' in room ? room.participantId : undefined
  const refreshOnWake=()=>roomReadRetryAt(guest,room.id)===undefined
  const query=useQuery({
    queryKey:key,enabled:open&&!live,
    queryFn:({signal})=>guestSession.scoped(guest,async (actor)=>{
      const next=await readCalculation({ guest: actor, room: room.id, signal, viewer, cached: queryClient.getQueryData<Calculation>(key) })
      const previous=queryClient.getQueryData<Calculation>(key)
      if (previous && (next.revision<previous.revision || next.participantId!==previous.participantId
        || (next.rosterVersion!==undefined && previous.rosterVersion!==undefined && next.rosterVersion<previous.rosterVersion))) {
        throw new ApiError(409,'financial_state_changed')
      }
      return next
    },signal),
    refetchOnWindowFocus:refreshOnWake,refetchOnReconnect:refreshOnWake,retry:false,
  })
  // A direct calculation can belong to a former member. Only a verified active
  // membership permits this room subscription; nested dialogs reuse RealRoom's channel.
  const sync=useRoomSync(guest,room.id,Boolean(direct&&realtime&&open),true)
  const data=live ? live.data : query.data
  const failure=live ? live.error : query.error
  const loading=live ? live.busy || !data && !failure : query.isFetching
  const retry=() => { if(live) live.show(true); else void query.refetch() }
  const closePanel=() => {
    setOpen(false)
    live?.show(false)
  }
  return <>
    {!direct && <button className="button navigation-action room-destination calculations-entry" type="button" aria-haspopup="dialog"
      aria-expanded={open} onClick={()=>{setOpen(true);retry()}}>
      <span className="item-icon tone-lavender"><Icon name="wallet" /></span>
      <span>{copy('Мої розрахунки', 'My balances')}</span>
    </button>}
    {open && <Sheet title={copy('Мої розрахунки', 'My balances')} variant="room-detail"
      blurBackdrop={Boolean(direct)} onClose={direct??closePanel}>
      {(close)=><div className="form-stack">
        <RoomSyncNotice {...sync} />
        {loading && <ListSkeleton label={copy("Завантажуємо розрахунки…", "Loading balances…")} />}
        {Boolean(failure) && !loading && <><p className="field-error" role="alert">{apiMessage(failure)}</p>
          <button className="button soft" type="button" onClick={retry}>{copy("Оновити розрахунки", "Refresh balances")}</button></>}
        {data && !failure && !loading && <RoomCurrencyContext.Provider value={data.room.currency ?? roomCurrency}>
          <CalculationResults pairs={data.pairs}
            hasFinalized={data.hasFinalized} pending={data.pendingInvolvement} closed={data.room.closedAt!==null} close={close} />
        </RoomCurrencyContext.Provider>}
      </div>}
    </Sheet>}
  </>
}
