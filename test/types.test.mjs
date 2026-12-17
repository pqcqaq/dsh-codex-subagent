import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = fileURLToPath(new URL('..', import.meta.url))

function collectTypes(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return collectTypes(path)
    return path.endsWith('.ts') && !path.endsWith('.d.ts') ? [path] : []
  })
}

test('TypeScript sources stay strict and contain no weak type escapes', () => {
  const config = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8'))
  assert.equal(config.compilerOptions.strict, true)
  assert.equal(config.compilerOptions.noImplicitAny, true)
  assert.equal(config.compilerOptions.strictNullChecks, true)

  const files = ['index.ts', 'client.ts', ...collectTypes(join(root, 'src'))].map(path =>
    path.startsWith(root) ? path : join(root, path),
  )
  const offenders = []
  for (const file of files) {
    const source = readFileSync(file, 'utf8')
    const relative = file.slice(root.length).replaceAll('\\', '/')
    for (const [index, line] of source.split(/\r?\n/).entries()) {
      if (/@ts-(?:nocheck|ignore|expect-error)/.test(line)) offenders.push(`${relative}:${index + 1}: ${line.trim()}`)
    }
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    const visit = node => {
      if (node.kind === ts.SyntaxKind.AnyKeyword || node.kind === ts.SyntaxKind.UnknownKeyword) {
        const pos = ast.getLineAndCharacterOfPosition(node.getStart(ast))
        offenders.push(`${relative}:${pos.line + 1}: ${ts.SyntaxKind[node.kind]} keyword`)
      }
      ts.forEachChild(node, visit)
    }
    visit(ast)
  }
  assert.deepEqual(offenders, [])
})
