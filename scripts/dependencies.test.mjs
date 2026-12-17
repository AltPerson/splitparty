import { relative, resolve, sep } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import ts from 'typescript'
import { expect, it } from 'vitest'

const root = fileURLToPath(new URL('../', import.meta.url))
const options = { moduleResolution: ts.ModuleResolutionKind.Bundler }
const localName = file => relative(root, file).split(sep).join('/')

function importsOf(file, source) {
  const edges = []
  function add(specifier, typeOnly = false) {
    if (!specifier || !ts.isStringLiteralLike(specifier) || !specifier.text.startsWith('.')) return
    const target = ts.resolveModuleName(specifier.text, file, options, ts.sys).resolvedModule
    if (target) edges.push({ to: localName(target.resolvedFileName), typeOnly })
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
  const files = ts.sys.readDirectory(root, ['.ts', '.tsx'], ['**/.wrangler/**', '**/node_modules/**'],
    ['src', 'worker', 'domain'])
    .filter(file => !/\.(test|spec)\.tsx?$/.test(file))
  const graph = new Map(files.map(file => [localName(file), importsOf(file, ts.sys.readFile(file))]))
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
