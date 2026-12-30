import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

test('package declares the full supported DSH release matrix and bundle entry', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.equal(pkg.engines.node, '>=22.16.0')
  assert.equal(
    pkg.engines.dsh,
    '>=0.2.1-rc.2 <0.3.0-0 || >=0.2.2-rc.1 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0',
  )
  const releases = pkg.dsh?.compatibility?.dshReleases ?? {}
  const expected = [
    '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.4', '0.2.1-rc.5',
    '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.3', '0.2.2-rc.4', '0.2.2-rc.5',
    '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.4.0-rc.1',
  ]
  assert.deepEqual(new Set(Object.keys(releases)), new Set(expected))
  assert.ok(Object.values(releases).every(status => status === 'compatible'))
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.match(readFileSync(join(root, 'cordis.patch.yml'), 'utf8'), /id:\s*dsh-an-shore[\s\S]*?name:\s*dsh-an-shore/)
  for (const file of ['index.js', 'phoneLink.js', 'web', 'classic', 'assets', 'cordis.patch.yml', 'README.md', 'LICENSE']) assert.ok(pkg.files.includes(file))
})
