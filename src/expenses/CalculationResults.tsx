import { useState } from 'react'
import { useCopy } from '../localization/language'
import type { CalculationPair } from '../transport/api'
import emptySettlements from '../assets/art/empty-settlements.svg'
import { useRoomMoney } from '../localization/room-currency'
import { Empty } from './Empty'
import { Icon } from '../shared/ui/Icon'

export function CalculationResults({pairs,hasFinalized,pending,closed,close}:{
  pairs:CalculationPair[];hasFinalized:boolean;pending:boolean;closed:boolean;close:()=>void
}) {
  const money = useRoomMoney()
  const copy = useCopy()
  if (!hasFinalized) return <Empty image={emptySettlements} title={copy("Ще немає підтверджених сум", "No confirmed balances yet")}>
    <p>{closed ? copy("У цій кімнаті немає витрат для підрахунку", "There are no expenses to settle in this room") : pending ? copy("Є витрати з твоєю участю, які ще не порахували.", "You’re included in expenses that haven’t been settled yet.") : copy("Розрахунки з’являться після підтвердження витрат організатором.", "Your balances will appear when the organizer confirms the settlement.")}</p>
    <button className="button quiet" type="button" onClick={close}>{copy("До витрат", "Back to expenses")} <Icon name="chevron" size={17} /></button>
  </Empty>
  return <div className="form-stack debts">
    {(['outgoing','incoming'] as const).map((direction)=>{
      const outgoing=direction==='outgoing'
      const visible=pairs.filter((pair)=>pair[direction]>0)
      const total=visible.reduce((sum,pair)=>sum+pair[direction],0)
      const heading = <>
        <span className="item-icon"><Icon name={outgoing ? 'outgoing' : 'incoming'} /></span>
        <span className="transfer-heading-title">{outgoing ? copy("Мені переказати", "I owe") : copy("Мені мають переказати", "Owed to me")}</span>
        <strong className="money transfer-total">{money(total)}</strong>
      </>
      const sectionClass = `transfer-section transfer-section-${direction}`
      if (total === 0) return <div key={direction} className={sectionClass}>
        <div className="transfer-heading transfer-heading-static">{heading}</div>
      </div>
      return <details key={direction} open className={`transfer-disclosure ${sectionClass}`}>
        <summary className="transfer-heading disclosure-action">{heading}<Icon name="down" size={17} /></summary>
        <div className="transfer-groups">{visible.map((pair)=><Pair key={pair.peer.id} pair={pair} amount={pair[direction]} />)}</div>
      </details>
    })}
    {pairs.some(({outgoing,incoming})=>!outgoing&&!incoming) && <details>
      <summary>{copy("Пари з нульовою сумою", "Zero balances")}</summary>
      {pairs.filter(({outgoing,incoming})=>!outgoing&&!incoming).map((pair)=><Pair key={pair.peer.id} pair={pair} amount={0} />)}
    </details>}
  </div>
}

function Pair({pair,amount}:{pair:CalculationPair;amount:number}) {
  const money = useRoomMoney()
  const copy = useCopy()
  const [expanded, setExpanded] = useState(false)
  return <article className="surface recipient-group calculation-pair">
    <div className="recipient-heading">
      <strong className="person"><bdi>{pair.peer.name}</bdi></strong>
      <strong className="money recipient-amount">{money(amount)}</strong>
    </div>
    <details className="personal-explanation pair-explanation" onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="disclosure-action">
        <Icon name="info" size={18} />{copy("Детальна інформація", "Details")}<Icon name="down" size={17} />
      </summary>
      {expanded && <div className="explanation-body">
        <ul className="list explanation-items">{pair.contributions.map(item => {
          const outgoing = item.direction === 'outgoing'
          return <li key={item.id} className="explanation-expense">
            <span className="item-icon tone-sage"><Icon name="basket" size={17} /></span>
            <div className="explanation-item-copy">
              <strong><bdi>{item.description}</bdi></strong>
              <small>{copy("Платник —", "Paid by")} <bdi>{outgoing ? pair.peer.name : copy("Я", "Me")}</bdi></small>
            </div>
            <div className={`explanation-share explanation-share-${item.direction}`}>
              <small>{copy("Початкова частка", "Original share")}</small>
              <div className="explanation-share-row">
                <span className="explanation-pair" role="group" aria-label={copy(
                  `Відправник: ${outgoing ? 'Я' : pair.peer.name}. Отримувач: ${outgoing ? pair.peer.name : 'Я'}`,
                  `Sender: ${outgoing ? 'Me' : pair.peer.name}. Recipient: ${outgoing ? pair.peer.name : 'Me'}`,
                )}>
                  <bdi aria-hidden="true" className={outgoing ? 'explanation-person explanation-person-self' : 'explanation-person'}>{outgoing ? copy("Я", "Me") : pair.peer.name}</bdi>
                  <Icon name="arrow" size={16} />
                  <bdi aria-hidden="true" className={outgoing ? 'explanation-person' : 'explanation-person explanation-person-self'}>{outgoing ? pair.peer.name : copy("Я", "Me")}</bdi>
                </span>
                <strong className="money">{money(item.amount)}</strong>
              </div>
            </div>
          </li>
        })}</ul>
      </div>}
    </details>
  </article>
}
