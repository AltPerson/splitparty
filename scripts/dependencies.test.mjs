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

function crossedBoundaries(graph) {
  const violations = []
  for (const [from, edges] of graph) {
    const area = from.split('/')[0]
    for (const { to } of edges) {
      if (!to.startsWith('domain/') && !to.startsWith(area + '/')) violations.push(`${from} → ${to}`)
    }
  }
  return violations
}

it('allows shared rules and lazy preview loading but rejects imports across runtime boundaries', () => {
  const client = importsOf(resolve(root, 'src/main.tsx'), `
    import { newRoomLabel } from '../domain/room-names'
    const demo = () => import('./App')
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

it('checks Vite requests and imports from .mts and .cts files during production discovery', () => {
  const dir = mkdtempSync(join(tmpdir(), 'splitparty-dependencies-'))
  try {
    for (const area of ['src', 'worker/tools', 'domain']) mkdirSync(join(dir, area), { recursive: true })
    writeFileSync(join(dir, 'src/main.tsx'), `
      import './style.css'
      import '../domain/shared'
      const preview = () => import('./App')
      import Probe from '../worker/probe.ts?worker'
      import source from '../worker/policy.ts?raw'
      import text from '../worker/bare?raw'
      const tools = () => import('../worker/tools?worker')
      import './client.mjs'
      import './legacy.cjs'
    `)
    for (const file of ['src/style.css', 'src/App.tsx', 'domain/shared.ts',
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
      'domain/shared.ts', 'src/App.tsx', 'src/client.mts', 'src/legacy.cts',
    ]))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('detects cycles through a type re-export and a literal dynamic import', () => {
  const graph = new Map([
    ['src/main.tsx', importsOf(resolve(root, 'src/main.tsx'), `export type { App } from './App'`)],
    ['src/App.tsx', importsOf(resolve(root, 'src/App.tsx'), `const load = () => import('./main')`)],
  ])
  expect(cyclicEdges(graph)).toEqual(new Set([
    'src/main.tsx type → src/App.tsx',
    'src/App.tsx value → src/main.tsx',
  ]))
})

it('keeps production modules in their runtime or the shared domain and detects new cycles', () => {
  const graph = productionGraph(root)
  expect(crossedBoundaries(graph)).toEqual([])
  // #46 tracks these pairs. Remove the corresponding edges when each cycle is broken.
  expect(cyclicEdges(graph)).toEqual(new Set([
    'src/notifications.tsx value → src/ui.tsx',
    'src/ui.tsx value → src/notifications.tsx',
    'src/real-app.tsx value → src/recovery.tsx',
    'src/recovery.tsx type → src/real-app.tsx',
    'worker/expense-store.ts type → worker/settlement-store.ts',
    'worker/expense-store.ts value → worker/settlement-store.ts',
    'worker/settlement-store.ts type → worker/expense-store.ts',
  ]))
})
