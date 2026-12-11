import { useCopy, useLanguage } from './language'
import { Sheet } from './ui'

const updated = '2026-12-11'

export function PrivacyNotice({ onClose }: { onClose: () => void }) {
  const copy = useCopy()
  const language = useLanguage()
  const title = copy('Конфіденційність', 'Privacy Notice')
  const updatedLabel = <>{copy('Оновлено', 'Updated')} <time dateTime={updated}>{new Intl.DateTimeFormat(
    language === 'uk' ? 'uk-UA' : 'en-GB', { dateStyle: 'long', timeZone: 'UTC' },
  ).format(new Date(updated))}</time></>

  return <Sheet title={title} variant="room-detail" context={updatedLabel} onClose={onClose}
    scrollLabel={copy('Текст про конфіденційність', 'Privacy notice text')}>{() => <article className="privacy-content">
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
      </section>
      <section>
        <h3>{copy('Де обробляються дані', 'Where data is processed')}</h3>
        <p>{copy('Застосунок працює на Cloudflare Workers, D1 і Durable Objects. Cloudflare обробляє вебзапити й технічні дані про підключення та роботу сервісу.',
          'The app runs on Cloudflare Workers, D1, and Durable Objects. Cloudflare processes web requests and technical connection and operational data.')}</p>
      </section>
      <section>
        <h3>{copy('Строки зберігання й видалення', 'Retention and deletion')}</h3>
        <p>{copy('Кімната доступна 24 години від створення, якщо її не видалили раніше. Планове очищення запускається кожні п’ять хвилин і прибирає дані кімнати порціями, тому фізичне видалення може відбутися пізніше.',
          'A room is available for 24 hours after creation unless it is deleted sooner. Scheduled cleanup runs every five minutes and removes room data in batches, so physical deletion can happen later.')}</p>
        <p>{copy('Гостьова сесія зазвичай спливає після 30 днів без активності або щонайпізніше через 90 днів від створення. Активність може поновити відлік цих 30 днів. Старі посилання відновлення можуть діяти до 90 днів. Нові посилання для підключення пристрою або перенесення доступу діють до 60 секунд.',
          'A guest session normally expires after 30 days of inactivity or at most 90 days after creation. Activity can restart the idle timer. Legacy recovery links can last up to 90 days. New device connection and access transfer links last up to 60 seconds.')}</p>
        <p>{copy('Записи про сесії та посилання доступу стають придатними до очищення через 24 години після закінчення дії, відкликання або використання одноразового посилання. Очищення йде порціями й може тривати довше. Воно не видаляє самі гостьові профілі та окремі службові записи.',
          'Session and access link records become eligible for cleanup 24 hours after expiry, revocation, or use of a one-time link. Cleanup runs in batches and can take longer. Guest profiles and some operational records are kept separately.')}</p>
        <p>{copy('Після видалення з робочої бази дані можуть залишатися в історії відновлення Cloudflare D1 до семи днів.',
          'After removal from the live database, data can remain in Cloudflare D1 recovery history for up to seven days.')}{' '}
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
