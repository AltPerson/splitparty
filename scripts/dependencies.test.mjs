import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import ts from 'typescript'
import { expect, it } from 'vitest'

const root = fileURLToPath(new URL('../', import.meta.url))
const options = { moduleResolution: ts.ModuleResolutionKind.Bundler }
const localName = (dir, file) => relative(dir, file).split(sep).join('/')

function importsOf(file, source, dir = root) {
  const edges = []
  function add(specifier, typeOnly = false) {
    if (!specifier || !ts.isStringLiteralLike(specifier) || !specifier.text.startsWith('.')) return
    const [path] = specifier.text.split(/[?#]/, 1)
    // Vite also tries .mts for extensionless files and directory indexes.
    const target = ts.resolveModuleName(path, file, options, ts.sys).resolvedModule?.resolvedFileName
      ?? [resolve(dirname(file), path + '.mts'), resolve(dirname(file), path, 'index.mts')].find(ts.sys.fileExists)
    if (target) edges.push({ to: localName(dir, target), typeOnly })
  }
  function visit(node) {
    if (ts.isImportDeclaration(node)) add(node.moduleSpecifier, node.importClause?.isTypeOnly)
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression, node.isTypeOnly)
    }
    if (ts.isExportDeclaration(node)) add(node.moduleSpecifier, node.isTypeOnly)
    if (ts.isImportTypeNode(node)) add(node.argument.literal, true)
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0])
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest))
  return edges
}

function productionGraph(dir) {
  const files = ts.sys.readDirectory(dir, ['.ts', '.tsx', '.mts', '.cts'], ['**/.wrangler/**', '**/node_modules/**'],
    ['src', 'worker', 'domain'])
    .filter(file => !/\.(test|spec)\.(tsx?|[mc]ts)$/.test(file))
  return new Map(files.map(file => [localName(dir, file), importsOf(file, ts.sys.readFile(file), dir)]))
}

function cyclicEdges(graph) {
  const result = new Set()
  function reaches(from, goal, seen) {
    if (from === goal) return true
    if (seen.has(from)) return false
    seen.add(from)
    return graph.get(from)?.some(({ to }) => reaches(to, goal, seen))
  }
  for (const [from, edges] of graph) {
    for (const { to, typeOnly } of edges) {
      if (reaches(to, from, new Set())) result.add(`${from} ${typeOnly ? 'type' : 'value'} → ${to}`)
    }
  }
  return result
}

// Composition modules wire screens together. Other features use only the public entries below.
const routeEntries = new Set([
  'src/rooms/LandingRooms.tsx', 'src/rooms/RealRoom.tsx', 'src/rooms/RoomDeletion.tsx', 'src/rooms/memberships.ts',
  'src/rooms/create/CreateRoom.tsx', 'src/rooms/create/RoomCreationLimits.tsx', 'src/rooms/create/use-creation-limits.ts',
  'src/rooms/join/JoinEntry.tsx', 'src/rooms/join/LinkEntry.tsx',
  'src/expenses/LiveCalculations.tsx', 'src/recovery/RecoveryPrompt.tsx',
])
const expenseEntries = new Set([
  'src/expenses/Expenses.tsx', 'src/expenses/LiveCalculations.tsx', 'src/expenses/LiveExpenseEditor.tsx',
  'src/expenses/LiveSettlements.tsx', 'src/expenses/read-while-online.ts',
])
const publicEntries = new Set([
  'src/recovery/RecoveryDialog.tsx', 'src/realtime/use-room-sync.tsx',
  'src/notifications/NotificationProvider.tsx', 'src/notifications/notification-events.ts', 'src/notifications/notification-dialog.ts',
])
const sharedUI = new Set(['src/ui.tsx', 'src/notifications/notification-dialog.ts', 'src/participant-label.ts', 'src/room-currency.tsx'])

function clientImportAllowed(from, to) {
  if (/^src\/(App|demo|main)\./.test(to)) return false
  if (to === 'src/live-routes.tsx') return from === 'src/main.tsx'
  if (sharedUI.has(from)) return sharedUI.has(to) || to === 'src/language.tsx'
  if (from === 'src/live-routes.tsx' && routeEntries.has(to)) return true
  if (from === 'src/live-expenses.tsx' && expenseEntries.has(to)) return true
  const workflow = to.match(/^src\/rooms\/(join|create|overview)\//)
  if (workflow) return from.startsWith(workflow[0]) || (workflow[1] === 'overview' && from === 'src/rooms/RealRoom.tsx')
  const feature = to.match(/^src\/(rooms|expenses|recovery|realtime|notifications)\//)
  if (!feature || from.startsWith(feature[0])) return true
  return /^src\/(rooms|expenses)\/api\//.test(to) || publicEntries.has(to)
}

function crossedBoundaries(graph) {
  const violations = []
  for (const [from, edges] of graph) {
    const area = from.split('/')[0]
    for (const { to } of edges) {
      const fixture = /\.(test|spec)\.|\/(__tests__|fixtures)\//.test(to)
      const shared = to.startsWith('domain/')
      const local = to.startsWith(area + '/') && (area !== 'src' || clientImportAllowed(from, to))
      if (fixture || (!shared && !local)) violations.push(`${from} → ${to}`)
    }
  }
  return violations
}

it('allows shared rules and lazy guide loading but rejects imports across runtime boundaries', () => {
  const client = importsOf(resolve(root, 'src/main.tsx'), `
    import { newRoomLabel } from '../domain/room-names'
    const guide = () => import('./guide')
    export * from '../worker/room-store'
  `)
  const domain = importsOf(resolve(root, 'domain/room-names.ts'), `
    import type { Membership } from '../src/api'
    import type Guest = require('../worker/guest-http')
    const server = () => import('../worker/index')
  `)
  expect(crossedBoundaries(new Map([['src/main.tsx', client], ['domain/room-names.ts', domain]]))).toEqual([
    'src/main.tsx → worker/room-store.ts',
    'domain/room-names.ts → src/api.ts',
    'domain/room-names.ts → worker/guest-http.ts',
    'domain/room-names.ts → worker/index.ts',
  ])
})

it('limits client imports across composition, sibling workflows and shared UI', () => {
  const from = 'src/rooms/create/CreateRoom.tsx'
  const edges = importsOf(resolve(root, from), `
    import type { JoinDraft } from '../join/JoinRoom'
    export * from '../../main'
    import { createRoom } from '../api/create-room'
    const next = () => import('../join/JoinEntry')
    import '../api/create-room.test'
  `)
  expect(crossedBoundaries(new Map([[from, edges]]))).toEqual([
    from + ' → src/rooms/join/JoinRoom.tsx',
    from + ' → src/main.tsx',
    from + ' → src/rooms/join/JoinEntry.tsx',
    from + ' → src/rooms/api/create-room.test.ts',
  ])
  expect(clientImportAllowed('src/live-routes.tsx', 'src/rooms/join/JoinEntry.tsx')).toBe(true)
  expect(clientImportAllowed('src/ui.tsx', 'src/notifications/notification-dialog.ts')).toBe(true)
  expect(clientImportAllowed('src/ui.tsx', 'src/notifications/NotificationProvider.tsx')).toBe(false)
  expect(clientImportAllowed('src/rooms/RealRoom.tsx', 'src/expenses/Expenses.tsx')).toBe(false)
  for (const target of ['src/api.ts', 'src/rooms/room-access.ts', 'src/live-expenses.tsx']) {
    expect(clientImportAllowed('src/ui.tsx', target)).toBe(false)
  }
  expect(clientImportAllowed('src/main.tsx', 'src/demo.ts')).toBe(false)
  expect(clientImportAllowed(from, 'src/expenses/editor.ts')).toBe(false)
  expect(clientImportAllowed(from, 'src/expenses/api/create-expense.ts')).toBe(true)
  expect(clientImportAllowed('src/expenses/editor.ts', 'src/rooms/RoomPeople.tsx')).toBe(false)
})

it('allows public feature entries but keeps hooks and state private across client features', () => {
  const sources = [
    ['src/recovery/RecoveryPrompt.tsx', `
      import '../notifications/notification-dialog'
      import '../expenses/use-purchase-attempt'
    `],
    ['src/expenses/LiveExpenseEditor.tsx', `
      import '../notifications/NotificationProvider'
      const load = () => import('../recovery/use-access-options')
    `],
    ['src/realtime/use-room-sync.tsx', `
      import '../rooms/api/free-profiles'
      export type * from '../recovery/recovery-session-status'
    `],
    ['src/rooms/RealRoom.tsx', `
      import '../recovery/RecoveryDialog'
      import '../realtime/use-room-sync'
      import '../realtime/room-sync'
    `],
    ['src/live-expenses.tsx', `
      import './expenses/LiveExpenseEditor'
      import './expenses/use-purchase-attempt'
    `],
  ]
  const graph = new Map(sources.map(([from, source]) => [from, importsOf(resolve(root, from), source)]))
  // A missing positive fixture must not pass just because the resolver omitted it.
  expect([...graph.values()].flat()).toHaveLength(11)
  expect(crossedBoundaries(graph)).toEqual([
    'src/recovery/RecoveryPrompt.tsx → src/expenses/use-purchase-attempt.ts',
    'src/expenses/LiveExpenseEditor.tsx → src/recovery/use-access-options.ts',
    'src/realtime/use-room-sync.tsx → src/recovery/recovery-session-status.ts',
    'src/rooms/RealRoom.tsx → src/realtime/room-sync.ts',
    'src/live-expenses.tsx → src/expenses/use-purchase-attempt.ts',
  ])
})

it('checks Vite requests and imports from .mts and .cts files during production discovery', () => {
  const dir = mkdtempSync(join(tmpdir(), 'splitparty-dependencies-'))
  try {
    for (const area of ['src', 'worker/tools', 'domain']) mkdirSync(join(dir, area), { recursive: true })
    writeFileSync(join(dir, 'src/main.tsx'), `
      import './style.css'
      import '../domain/shared'
      const guide = () => import('./guide')
      import Probe from '../worker/probe.ts?worker'
      import source from '../worker/policy.ts?raw'
      import text from '../worker/bare?raw'
      const tools = () => import('../worker/tools?worker')
      import './client.mjs'
      import './legacy.cjs'
    `)
    for (const file of ['src/style.css', 'src/guide.tsx', 'domain/shared.ts',
      'worker/probe.ts', 'worker/policy.ts', 'worker/bare.mts', 'worker/tools/index.mts']) {
      writeFileSync(join(dir, file), '')
    }
    for (const file of ['client.mts', 'legacy.cts', 'client.test.mts', 'legacy.spec.cts']) {
      writeFileSync(join(dir, 'src', file), "import '../worker/policy'")
    }
    const graph = productionGraph(dir)
    expect(crossedBoundaries(graph).sort()).toEqual([
      'src/client.mts → worker/policy.ts',
      'src/legacy.cts → worker/policy.ts',
      'src/main.tsx → worker/bare.mts',
      'src/main.tsx → worker/policy.ts',
      'src/main.tsx → worker/probe.ts',
      'src/main.tsx → worker/tools/index.mts',
    ])
    expect(graph.get('src/main.tsx').map(edge => edge.to)).toEqual(expect.arrayContaining([
      'domain/shared.ts', 'src/guide.tsx', 'src/client.mts', 'src/legacy.cts',
    ]))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('detects cycles through a type re-export and a literal dynamic import', () => {
  const graph = new Map([
    ['src/main.tsx', importsOf(resolve(root, 'src/main.tsx'), `export type { GuideNotice } from './guide'`)],
    ['src/guide.tsx', importsOf(resolve(root, 'src/guide.tsx'), `const load = () => import('./main')`)],
  ])
  expect(cyclicEdges(graph)).toEqual(new Set([
    'src/main.tsx type → src/guide.tsx',
    'src/guide.tsx value → src/main.tsx',
  ]))
})

it('keeps production modules in their runtime or the shared domain and detects new cycles', () => {
  const graph = productionGraph(root)
  expect(crossedBoundaries(graph)).toEqual([])
  expect(cyclicEdges(graph)).toEqual(new Set())
})
