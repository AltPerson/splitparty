export const notificationCopy = {
  expenseSaved: ['success', 'Витрату збережено.', "Expense saved."],
  expenseDeleted: ['success', 'Витрату видалено.', "Expense deleted."],
  expenseAlreadyDeleted: ['info', 'Витрату вже видалено.', "This expense has already been deleted."],
  expenseEditDeleted: ['warning', 'Витрату вже видалено. Зберегти зміни неможливо.', "This expense has already been deleted. Changes cannot be saved."],
  expenseSaveReadFailed: ['warning', 'Витрату збережено, але список не оновився.', "Expense saved, but the list did not refresh."],
  expenseDeleteReadFailed: ['warning', 'Витрату видалено, але список не оновився.', "Expense deleted, but the list did not refresh."],
  roundSaved: ['success', 'Вибрані витрати пораховано.', "Selected expenses settled."],
  roundReadFailed: ['warning', 'Витрати пораховано, але не всі дані оновилися.', "Expenses settled, but some data did not refresh."],
  sourceConnected: ['info', 'Новий пристрій підключено. Можеш продовжувати на обох пристроях.', "A new device is connected. You can continue on both devices."],
  sourceEnded: ['error', 'Доступ на цьому пристрої завершено. Якщо ти переносив доступ, продовжуй на іншому пристрої.', "Access on this device has ended. If you transferred access, continue on the other device."],
  receiverConnected: ['success', 'Пристрій підключено', "Device connected"],
  receiverRecovered: ['success', 'Доступ відновлено', "Access recovered"],
  demoExpenseSaved: ['success', 'Зміни збережено в демо до оновлення сторінки.', "Demo changes are saved until you reload the page."],
  routeProblem: ['error', 'Не вдалося відкрити сторінку.', "Could not open the page."],
  roomActivityUpdated: ['info', 'Кімнату оновлено.', 'Room updated.'],
  roomActivityFreeProfile: ['info', 'Додано вільний профіль «{person}».', 'Free profile “{person}” added.'],
  roomActivityFreeProfileRemoved: ['info', 'Вільний профіль «{person}» видалено.', 'Free profile “{person}” was removed.'],
  roomActivityFreeProfileRenamed: ['info', 'Вільний профіль «{previousPerson}» перейменовано на «{person}».', 'Free profile “{previousPerson}” was renamed to “{person}”.'],
  roomActivityJoined: ['info', '«{person}» тепер у кімнаті.', '“{person}” joined the room.'],
  roomActivityClaimed: ['info', 'До кімнати приєдналися як «{person}».', '“{person}” joined using a free profile.'],
  roomActivityReturned: ['info', '«{person}» знову в кімнаті.', '“{person}” returned to the room.'],
  roomActivityLeft: ['info', '«{person}» більше не в кімнаті.', '“{person}” left the room.'],
  roomActivityRemoved: ['info', 'Профіль «{person}» вилучено з кімнати.', '“{person}” was removed from the room.'],
  roomActivityExpenseAdded: ['info', 'Додано витрату.', 'An expense was added.'],
  roomActivityExpenseEdited: ['info', 'Витрату змінено.', 'An expense was updated.'],
  roomActivityExpenseDeleted: ['info', 'Витрату видалено з кімнати.', 'An expense was removed.'],
  roomActivitySettled: ['info', 'Фінальний підрахунок збережено.', 'The final settlement was saved.'],
  roomUnavailable: ['info', 'Кімната недоступна для цієї сесії.', "This room is unavailable to your session."],
} as const

export type NotificationEvent = keyof typeof notificationCopy

export type RoomActivityEvent = Extract<NotificationEvent, `roomActivity${string}`>

export function notificationMessage(event: NotificationEvent, language: 'uk' | 'en', person?: string, previousPerson?: string) {
  const template = notificationCopy[event][language === 'en' ? 2 : 1]
  if (person === undefined) return template
  return template.replace(/\{(person|previousPerson)\}/g, (slot, key) => {
    const name = key === 'person' ? person : previousPerson
    return name === undefined ? slot : '\u2068' + name + '\u2069'
  })
}
type NoticeDetails = { message?: string; person?: string; previousPerson?: string }
export type Notice = { event: NotificationEvent; valid: () => boolean; queuedAt: number; details?: NoticeDetails }

export const duration = (event: NotificationEvent) =>
  notificationCopy[event][0] === 'success' ? 1500 : 2000

export function advance(queue: Notice[], active: Notice | undefined, now: number) {
  const waiting = queue.filter((item) => item.valid() && now - item.queuedAt <= 10_000)
  return active?.valid() ? { active, waiting } : { active: waiting.shift(), waiting }
}

export function enqueue(waiting: Notice[], item: Notice): Notice[] {
  if (item.event.startsWith('roomActivity')) {
    const local = waiting.filter(entry => !entry.event.startsWith('roomActivity'))
    if (local.length >= 3) return waiting
    return [...local, waiting.length > local.length
      ? { ...item, event: 'roomActivityUpdated', details: undefined } : item]
  }
  return [...waiting.filter(entry => !entry.event.startsWith('roomActivity')).slice(-2), item]
}
