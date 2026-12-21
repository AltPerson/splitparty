import { useCopy, useLanguage } from '../localization/language'
import { Sheet } from '../shared/ui/Sheet'

const updated = '2026-12-11'

export function PrivacyNotice({ onClose }: { onClose: () => void }) {
  const copy = useCopy()
  const language = useLanguage()
  const title = copy('Конфіденційність', 'Privacy Notice')
  const updatedLabel = <>{copy('Оновлено', 'Updated')} <time dateTime={updated}>{new Intl.DateTimeFormat(
    language === 'uk' ? 'uk-UA' : 'en-GB', { dateStyle: 'long', timeZone: 'UTC' },
  ).format(new Date(updated))}</time></>

  return <Sheet title={title} variant="room-detail" context={updatedLabel} onClose={onClose}
    scrollLabel={copy('Текст про конфіденційність', 'Privacy notice text')}>{() => <article className="legal-content">
      <section>
        <h3>{copy('Які дані використовуємо', 'What data we use')}</h3>
        <p>{copy('Для роботи кімнат і підрахунків ми використовуємо назви кімнат, імена учасників, описи витрат, суми й валюти, інформацію про те, хто платив і хто ділить витрату, результати підрахунків та історію змін. Для доступу зберігаємо запрошення, ідентифікатори гостьових профілів і записи про сесії та відновлення доступу.',
          'To run rooms and calculate balances, we use room and participant names, expense descriptions, amounts and currencies, who paid and who shares each expense, settlement results, and change history. To manage access, we store invitations, guest profile identifiers, and session and recovery records.')}</p>
        <p>{copy('Імена учасників допомагають розрізняти людей у кімнаті й правильно розподіляти витрати. Можете вказати справжні імена або скористатися нікнеймами, як вам зручніше.',
          'Participant names help distinguish people in a room and assign expenses correctly. You can use real names or nicknames, whichever you prefer.')}</p>
        <p>{copy('SplitParty не проводить, не фіксує й не відстежує грошові перекази. Сайт показує учасникам кімнати, хто кому й скільки має переказати. Учасники переказують гроші самостійно, поза сайтом.',
          'SplitParty does not process, record, or track money transfers. It shows room participants who owes whom and how much. Participants make their own transfers outside the website.')}</p>
        <p>{copy('Якщо тобі некомфортно ділитися цими даними, можеш не вводити їх або не користуватися застосунком.',
          'If you are uncomfortable sharing this information, you can leave it out or choose not to use the app.')}</p>
      </section>
      <section>
        <h3>{copy('Хто бачить дані кімнати', 'Who can see room data')}</h3>
        <p>{copy('За запрошенням може бути видно коротке прев’ю кімнати, зокрема імена учасників. Учасники бачать витрати й розрахунки в межах свого доступу.',
          'An invitation can show a limited room preview, including participant names. Room members can see expenses and balances within the scope of their access.')}</p>
      </section>
      <section>
        <h3>{copy('Сесія та сховище браузера', 'Sessions and browser storage')}</h3>
        <p>{copy('Для входу без пароля SplitParty використовує гостьовий профіль і необхідний файл cookie сесії',
          'SplitParty uses a guest profile and an essential session cookie for passwordless access')} <code>__Host-splitparty</code>{' '}
          {copy('із захистом Secure, HttpOnly та SameSite=Lax. Браузер зберігає вибрану мову та тимчасовий стан перегляду підрахунку.',
            'with Secure, HttpOnly, and SameSite=Lax. The browser also stores your language preference and temporary calculation review state.')}</p>
        <p>{copy('Щоб безпечно повторити збереження витрати, вкладка тимчасово зберігає її опис, суму, ідентифікатори платника й учасників та технічні дані спроби. Запис прибирається після підтвердження, скидання спроби або завершення сесії вкладки.',
          'To retry a save safely, the tab temporarily stores the expense description, amount, payer and participant IDs, and request details. The entry is cleared when the save is confirmed, the attempt is discarded, or the tab session ends.')}</p>
      </section>
      <section>
        <h3>{copy('Де обробляються дані', 'Where data is processed')}</h3>
        <p>{copy('Застосунок працює на Cloudflare Workers, D1 і Durable Objects. Cloudflare обробляє вебзапити й технічні дані про підключення та роботу сервісу.',
          'The app runs on Cloudflare Workers, D1, and Durable Objects. Cloudflare processes web requests and technical connection and operational data.')}</p>
      </section>
      <section>
        <h3>{copy('Строки зберігання й видалення', 'Retention and deletion')}</h3>
        <p>{copy('Кімната доступна 24 години від створення, якщо її не видалили раніше. Планове очищення запускається кожні 5 хвилин і прибирає дані кімнати порціями, тому фізичне видалення може відбутися пізніше.',
          'A room is available for 24 hours after creation unless it is deleted sooner. Scheduled cleanup runs every 5 minutes and removes room data in batches, so physical deletion can happen later.')}</p>
        <p>{copy('Гостьова сесія спливає після 48 годин без активності або щонайпізніше через 7 днів після видачі. Автоматичні оновлення не подовжують сесію. Під час активного користування SplitParty може видати нову сесію, щоб зберегти доступ до кімнати.',
          'A guest session expires after 48 hours of inactivity or 7 days after issue, whichever comes first. Background refreshes do not extend it. During active use, SplitParty can issue a replacement session to preserve room access.')}</p>
        <p>{copy('Посилання відновлення старого типу діють до 48 годин. Сесії та посилання відновлення, видані за попередніми правилами, діють не довше 48 годин після переходу на нові строки й можуть спливти раніше. Посилання для підключення пристрою або перенесення доступу діють до 60 секунд.',
          'Legacy recovery links are valid for up to 48 hours. Sessions and recovery links issued under the previous limits expire no later than 48 hours after the change, or sooner if their original expiry comes first. Device connection and access transfer links are valid for up to 60 seconds.')}</p>
        <p>{copy('Записи про сесії та посилання доступу стають придатними до очищення через 24 години після закінчення дії, відкликання або використання одноразового посилання. Гостьовий профіль може бути видалений через 24 години після того, як очищення вперше виявить, що з ним більше не пов’язані кімнати, записи доступу чи службові записи. Очищення відбувається порціями, тому видалення може тривати довше.',
          'Session and access link records become eligible for cleanup 24 hours after expiry, revocation, or use of a one-time link. A guest profile can be deleted 24 hours after cleanup first finds that it has no remaining links to rooms, access records, or operational records. Cleanup runs in batches, so deletion can take longer.')}</p>
        <p>{copy('Після видалення з робочої бази дані можуть залишатися в історії відновлення Cloudflare D1 до 7 днів на поточному тарифі.',
          'After removal from the live database, data can remain in Cloudflare D1 recovery history for up to 7 days on the current plan.')}{' '}
          <a href="https://developers.cloudflare.com/d1/reference/time-travel/" referrerPolicy="no-referrer">
            {copy('Історія відновлення D1', 'D1 recovery history')}</a>.</p>
      </section>
      <section>
        <h3>{copy('Запитання про дані', 'Privacy questions')}</h3>
        <p>{copy('Із запитаннями про конфіденційність або запитами щодо своїх даних пиши на',
          'For privacy questions or requests about your personal data, email')}{' '}
          <a href="mailto:splitpartyhelp@duck.com">splitpartyhelp@duck.com</a>.</p>
      </section>
    </article>}</Sheet>
}
