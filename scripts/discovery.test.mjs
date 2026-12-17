import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { expect, it } from 'vitest'

const root = fileURLToPath(new URL('../', import.meta.url))
const cliOptions = { cwd: root, encoding: 'utf8', timeout: 15_000, windowsHide: true }
const testOptions = { timeout: cliOptions.timeout + 5_000 }

it('discovers project tests without loading ignored checkouts or dependencies', testOptions, () => {
  const fixture = mkdtempSync(join(tmpdir(), 'splitparty-discovery-'))
  try {
    for (const directory of ['src', '.wrangler/old', 'nested/.wrangler/old', 'node_modules/pkg', '.git']) {
      mkdirSync(join(fixture, directory), { recursive: true })
      writeFileSync(join(fixture, directory, 'example.test.ts'), '')
    }
    const output = execFileSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'list', '--filesOnly', '--json',
      '--config', join(root, 'vitest.config.ts'), '--root', fixture], cliOptions)
    expect(JSON.parse(output).map(({ file }) => relative(fixture, file))).toEqual([join('src', 'example.test.ts')])
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

it('includes identity and realtime fixtures in the Worker typecheck', testOptions, () => {
  const output = execFileSync(process.execPath, ['node_modules/typescript/bin/tsc',
    '--noEmit', '-p', 'tsconfig.worker.json', '--listFilesOnly'], cliOptions)
  const files = output.trim().split(/\r?\n/).map(file => relative(root, file))
  expect(files).toEqual(expect.arrayContaining([
    join('test', 'identity', 'worker.ts'),
    join('test', 'realtime', 'worker.ts'),
    join('test', 'realtime', 'lifecycle-worker.ts'),
  ]))
})
