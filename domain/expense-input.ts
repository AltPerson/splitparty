export const maxExpenseAmount = 100_000_000 // UAH kopecks, also enforced by D1.

export function expenseDescription(value: unknown) {
  if (typeof value !== 'string') return
  const title = value.trim().normalize('NFC')
  if (title && [...title].length <= 160 && !/[\p{Cc}\p{Cs}]/u.test(title)) return title
}
