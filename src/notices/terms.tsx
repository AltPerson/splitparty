import { useCopy } from '../localization/language'
import { Sheet } from '../shared/ui/Sheet'

export function TermsNotice({ onClose }: { onClose: () => void }) {
  const copy = useCopy()
  return <Sheet title={copy('Умови використання', 'Terms of Use')} variant="room-detail" onClose={onClose}
    scrollLabel={copy('Текст умов використання', 'Terms of Use text')}>{() => <article className="legal-content">
      <p>{copy('SplitParty — безкоштовний некомерційний інструмент для обліку й розподілу спільних витрат. Розрахунки мають інформаційний характер. Показана сума сама по собі не створює юридичного боргу й не замінює домовленостей між учасниками.',
        'SplitParty is a free, noncommercial tool for tracking and splitting shared expenses. Calculations are informational. The amounts shown do not by themselves create a legal debt or replace an agreement between participants.')}</p>
      <p>{copy('Ви самі вводите дані й відповідаєте за їхню точність. Перед переказом перевірте суми та домовленості між учасниками.',
        'You enter your own data and are responsible for its accuracy. Before sending money, check the balances and what you agreed with the other participants.')}</p>
      <p>{copy('SplitParty не проводить і не організовує перекази, не зберігає кошти, не перевіряє, не фіксує й не відстежує фактичні платежі. Учасники переказують гроші самостійно, поза сайтом.',
        'SplitParty does not execute or arrange transfers, hold funds, or verify, record or monitor actual payments. Participants make their own transfers outside the site.')}</p>
      <p>{copy('Сайт надається «як є», без гарантії безпомилкових розрахунків, безперервної роботи чи постійної доступності даних. Відповідальність розробника за збитки, пов’язані з використанням сайту, обмежується лише в межах, дозволених застосовним законодавством.',
        'The site is provided “as is”, without guarantees of error-free calculations, uninterrupted service, or ongoing data availability. The developer’s liability for losses arising from use of the site is limited only to the extent permitted by applicable law.')}</p>
    </article>}
  </Sheet>
}
