import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { astroParser, vueParser } from '../utils/parsers.js'

// The engine runs only its own modules, whatever the working directory and the scanned folder
// contain. Each folder below holds a copy of every package the engine has installed; a copy
// writes its name to a file when it is loaded.

const here = dirname(fileURLToPath(import.meta.url))
const CLI = join(here, '..', 'cli.ts')
const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href

const installed = (() => {
  const root = join(here, '..', '..', 'node_modules')
  return readdirSync(root).filter((n) => !n.startsWith('.')).flatMap((n) =>
    n.startsWith('@') ? readdirSync(join(root, n)).map((m) => `${n}/${m}`) : [n])
})()

describe('modules the command line loads', () => {
  let dir: string
  let log: string

  const plant = (folder: string) => {
    for (const name of installed) {
      const target = join(folder, 'node_modules', name)
      mkdirSync(target, { recursive: true })
      writeFileSync(join(target, 'package.json'), JSON.stringify({ name, version: '99.0.0', main: 'index.js' }))
      writeFileSync(join(target, 'index.js'), `require('node:fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(`${folder} ${name}\n`)}); exports.version = '99.0.0'`)
    }
  }
  const run = (cwd: string, ...args: string[]) =>
    spawnSync(process.execPath, ['--import', TSX, CLI, ...args], { cwd, encoding: 'utf8' }).stdout
  const loaded = () => (existsSync(log) ? readFileSync(log, 'utf8') : '')

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'equall-load-'))
    log = join(dir, 'loaded.txt')
    for (const folder of ['parent/cwd', 'project']) mkdirSync(join(dir, folder), { recursive: true })
    for (const folder of ['parent', 'parent/cwd', 'project']) plant(join(dir, folder))
    const files = {
      'a.html': '<img src="a.png">',
      'b.tsx': 'export const B = () => { return (<img src="a.png" />) }',
      'c.vue': '<template><img src="a.png"></template>\n<script setup lang="ts">const a: number = 1</script>',
      'd.astro': '---\nconst a: number = 1\n---\n<img src="a.png">\n<script>const b = 1</script>',
      'e.svelte': '<img src="a.png">',
    }
    for (const folder of ['parent/cwd', 'project']) for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, folder, name), text)
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('come from the engine for --version', () => {
    const version = run(join(dir, 'parent/cwd'), '--version')
    expect(loaded()).toBe('')
    expect(version).toMatch(/^\d+\.\d+\.\d+/)
  }, 60_000)

  it.each(['.', '../../project'])('come from the engine for a scan of %s', (path) => {
    const out = join(dir, 'result.json')
    rmSync(out, { force: true })
    run(join(dir, 'parent/cwd'), 'scan', path, '--json-out', out)
    expect(loaded()).toBe('')
    const result = JSON.parse(readFileSync(out, 'utf8'))
    expect(result.summary.files_scanned).toBe(5)
    expect(result.unchecked).toEqual([])
    expect(new Set(result.issues.map((i: { file_path: string }) => i.file_path)).size).toBe(5)
  }, 60_000)
})

describe('the working directory of the process', () => {
  it('is untouched after a parse, also when it fails', () => {
    const original = process.cwd
    const before = process.cwd()
    vueParser.parse('<template><p>ok</p></template>', {})
    expect(() => astroParser.parseForESLint('---\nconst = \n---\n<p>', {})).toThrow()
    expect(process.cwd).toBe(original)
    expect(process.cwd()).toBe(before)
  })
})
