import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC_DIR = fileURLToPath(new URL('../src/', import.meta.url))
const BUDGET_BYTES = 90_000

function staticClosure(entry) {
  const seen = new Set()
  const visit = (file) => {
    const absolute = resolve(SRC_DIR, file)
    if (seen.has(absolute) || !absolute.startsWith(SRC_DIR)) return
    seen.add(absolute)
    const source = readFileSync(absolute, 'utf8')
    // Only static import/export-from statements; dynamic import() is intentionally ignored.
    const pattern = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1]
      if (!specifier.startsWith('.')) continue
      let target = resolve(dirname(absolute), specifier)
      if (!target.endsWith('.js')) target += '.js'
      visit(target)
    }
  }
  visit(entry)
  return seen
}

function closureBytes(files) {
  return [...files].reduce((sum, file) => sum + statSync(file).size, 0)
}

test('initial JS graph stays under budget and route pages load on demand', () => {
  const core = staticClosure('main.js')
  assert.ok(
    [...core].every((file) => !relative(SRC_DIR, file).startsWith('pages/')),
    'route pages are dynamically imported',
  )
  const homeFiles = new Set([...core, ...staticClosure('pages/home.js')])
  assert.ok(
    ![...homeFiles].some((file) => relative(SRC_DIR, file).split('\\').join('/') === 'components/randomPicker.js'),
    'random picker module is loaded on demand from home',
  )
  const districtsFiles = new Set([...core, ...staticClosure('pages/districts.js')])
  assert.ok(
    ![...districtsFiles].some((file) => relative(SRC_DIR, file).split('\\').join('/') === 'components/randomPicker.js'),
    'random picker module is loaded on demand from districts',
  )
  const workspaceFiles = new Set([...core, ...staticClosure('pages/workspace.js')])
  assert.ok(
    ![...workspaceFiles].some((file) => relative(SRC_DIR, file).split('\\').join('/') === 'components/adminSyncCard.js'),
    'admin sync card module is loaded on demand only for admins',
  )
  for (const route of ['home', 'districts', 'explore', 'place', 'warnings', 'tips', 'dashboard', 'about', 'workspace', 'notFound']) {
    const files = new Set([...core, ...staticClosure(`pages/${route}.js`)])
    const bytes = closureBytes(files)
    assert.ok(bytes <= BUDGET_BYTES, `${route} initial JS is ${bytes} bytes, over ${BUDGET_BYTES}`)
  }
})
