export const notificationCopy = {
  expenseSaved: ['success', 'Витрату збережено.', "Expense saved."],
  expenseDeleted: ['success', 'Витрату видалено.', "Expense deleted."],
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
  roomUnavailable: ['info', 'Кімната недоступна для цієї сесії.', "This room is unavailable to your session."],
} as const

export type NotificationEvent = keyof typeof notificationCopy

export function notificationMessage(event: NotificationEvent, language: 'uk' | 'en') {
  return notificationCopy[event][language === 'en' ? 2 : 1]
}
type NoticeDetails = { message: string }
export type Notice = { event: NotificationEvent; valid: () => boolean; queuedAt: number; details?: NoticeDetails }

export const duration = (event: NotificationEvent) =>
  notificationCopy[event][0] === 'success' ? 1500 : 2000

export function advance(queue: Notice[], active: Notice | undefined, now: number) {
  const waiting = queue.filter((item) => item.valid() && now - item.queuedAt <= 10_000)
  return active?.valid() ? { active, waiting } : { active: waiting.shift(), waiting }
}

export function enqueue(waiting: Notice[], item: Notice) {
  return [...waiting.slice(-2), item]
}
