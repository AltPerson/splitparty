import assert from 'node:assert/strict'
import { closeResources, require, source } from './runtime.mjs'

export async function verifyPickerCommitOrder(browser, origin) {
  const { build } = require('esbuild')
  const { outputFiles: [bundle] } = await build({
    stdin: { resolveDir: source, loader: 'tsx', contents: `
      import { useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { ExpenseForm } from './src/expenses/Expenses'
      import { NotificationProvider } from './src/notifications/NotificationProvider'

      const viewer = { id: 'me', displayName: 'Me', claimed: true }
      const other = { id: 'other', displayName: 'Other', claimed: true }
      const added = { id: 'added', displayName: 'New profile', claimed: false }

      function Fixture() {
        const [roster, setRoster] = useState([viewer, other])
        const [saved, setSaved] = useState()
        return <>
          <button id="commit-roster" onClick={() => setRoster([viewer, other, added])}>Commit roster</button>
          <ExpenseForm verifiedRoster roster={roster} viewer={viewer.id}
            onAddPerson={async () => added} onSave={setSaved} />
          <output data-testid="saved">{JSON.stringify(saved)}</output>
        </>
      }
      createRoot(document.getElementById('root')).render(<NotificationProvider><Fixture /></NotificationProvider>)
    ` },
    bundle: true, write: false, jsx: 'automatic', format: 'esm',
    define: { 'import.meta.env.VITE_LANGUAGE_PREVIEW': '"0"', 'process.env.NODE_ENV': '"production"' },
    loader: { '.webp': 'dataurl', '.svg': 'dataurl' },
  })
  const page = await browser.newPage({ reducedMotion: 'reduce' })
  let failure
  try {
    const fixture = origin + '/__test-expense-picker'
    await page.route(fixture, route => route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html lang="uk"><div id="root"></div><script type="module" src="/__test-expense-picker.js"></script></html>',
    }))
    await page.route(fixture + '.js', route => route.fulfill({ contentType: 'text/javascript', body: bundle.text }))

    for (const mode of ['consumers', 'payer']) {
      await page.goto(fixture)
      const payer = mode === 'payer'
      await page.getByLabel('Назва витрати').fill('Unchanged draft')
      await page.getByLabel('Сума', { exact: true }).fill('48')
      await page.getByRole('button', { name: payer ? 'Змінити платника' : 'Додати до витрати' }).click()
      const picker = page.getByRole('dialog', { name: payer ? 'Хто оплатив?' : 'Хто ділить витрату?' })
      await picker.getByRole('button', { name: 'Додати нову людину' }).click()
      const add = page.getByRole('dialog', { name: 'Як звати цю людину?' })
      await add.getByRole('textbox').fill('New profile')
      await add.getByRole('button', { name: 'Додати', exact: true }).click()
      await add.waitFor({ state: 'hidden' })
      const choice = picker.getByRole(payer ? 'radio' : 'checkbox', { name: 'New profile', exact: true })
      // The child has applied its choice. The parent still renders the previous roster.
      assert.equal(await choice.count(), 0)
      assert.equal(await picker.getByText(/Перевір оновлений розподіл|Обери нового платника/).count(), 0,
        'a locally selected ID absent from the previous roster is not a removal')
      await page.locator('#commit-roster').evaluate(button => button.click())
      await choice.waitFor()
      assert.equal(await choice.isChecked(), true)
      await picker.getByRole('button', { name: 'Готово' }).click()
      await page.getByRole('button', { name: 'Зберегти витрату' }).click()
      assert.deepEqual(JSON.parse(await page.getByTestId('saved').textContent()), {
        description: 'Unchanged draft', amount: 4800, payerId: payer ? 'added' : 'me',
        consumerIds: payer ? ['me', 'other'] : ['me', 'other', 'added'],
      })
    }
  } catch (error) {
    failure = error
  } finally {
    await closeResources({ page: () => page.close() }, failure)
  }
}
