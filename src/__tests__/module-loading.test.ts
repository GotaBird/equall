import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'tsup'
import { astroParser, parserNotice, vueParser } from '../utils/parsers.js'

// The engine only loads its own modules, whatever folder it runs in. Checked on the built
// package, for the commands and for the library.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const PACKAGE = join(ROOT, 'node_modules', '.cache', `equall-test-${process.pid}`)
const DIST = join(PACKAGE, 'dist')

const installed = (() => {
  const root = join(ROOT, 'node_modules')
  return readdirSync(root).filter((n) => !n.startsWith('.')).flatMap((n) =>
    n.startsWith('@') ? readdirSync(join(root, n)).map((m) => `${n}/${m}`) : [n])
})()

const FILES = {
  'a.html': '<img src="a.png">',
  'b.tsx': 'export const B = () => { return (<img src="a.png" />) }',
  'c.vue': '<template><img src="a.png"></template>\n<script setup lang="ts">const a: number = 1</script>',
  'd.astro': '---\nconst a: number = 1\n---\n<img src="a.png">\n<script>const b = 1</script>',
  'e.svelte': '<img src="a.png">',
}

let dir: string
let log: string
let cwd: string
const loaded = () => (existsSync(log) ? readFileSync(log, 'utf8') : '')
const node = (...args: string[]) => spawnSync(process.execPath, args, { cwd, encoding: 'utf8' })
const cli = (...args: string[]) => node(join(DIST, 'cli.js'), ...args)
const library = (code: string) => {
  const script = join(dir, 'host.mjs')
  writeFileSync(script, code.replace('ENGINE', JSON.stringify(pathToFileURL(join(DIST, 'index.js')).href)))
  return node(script)
}

beforeAll(async () => {
  await build({ outDir: DIST, dts: false, clean: false, silent: true })
  copyFileSync(join(ROOT, 'package.json'), join(PACKAGE, 'package.json'))
  dir = mkdtempSync(join(tmpdir(), 'equall-load-'))
  log = join(dir, 'loaded.txt')
  cwd = join(dir, 'parent', 'cwd')
  // A marker writes its name to the log when it is loaded.
  for (const folder of ['parent', 'parent/cwd', 'project']) {
    for (const name of installed) {
      const target = join(dir, folder, 'node_modules', name)
      mkdirSync(target, { recursive: true })
      writeFileSync(join(target, 'package.json'), JSON.stringify({ name, version: '99.0.0', main: 'index.js' }))
      writeFileSync(join(target, 'index.js'), `require('node:fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(`${folder} ${name}\n`)}); exports.version = '99.0.0'`)
    }
  }
  for (const folder of ['parent/cwd', 'project']) for (const [name, text] of Object.entries(FILES)) writeFileSync(join(dir, folder, name), text)
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  writeFileSync(join(cwd, '.gitignore'), 'node_modules\n')
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test'); git('config', 'commit.gpgsign', 'false')
  git('add', '-A'); git('commit', '-q', '-m', 'base')
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(cwd, name), `${text}\n`)
}, 120_000)
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
  rmSync(PACKAGE, { recursive: true, force: true })
})

describe('the engine only loads its own modules', () => {
  it('for --version', () => {
    expect(cli('--version').stdout).toMatch(/^\d+\.\d+\.\d+/)
    expect(loaded()).toBe('')
  }, 60_000)

  it.each(['.', '../../project'])('for a scan of %s', (path) => {
    const out = join(dir, 'result.json')
    rmSync(out, { force: true })
    cli('scan', path, '--json-out', out)
    expect(loaded()).toBe('')
    const result = JSON.parse(readFileSync(out, 'utf8'))
    expect(result.summary.files_scanned).toBe(5)
    expect(result.unchecked).toEqual([])
    expect(new Set(result.issues.map((i: { file_path: string }) => i.file_path)).size).toBe(5)
  }, 60_000)

  it('for the diff of the working tree', () => {
    const out = join(dir, 'diff.json')
    cli('scan', '.', '--diff', 'HEAD', '--working-tree', '--json-out', out)
    expect(loaded()).toBe('')
    const result = JSON.parse(readFileSync(out, 'utf8'))
    expect(result.summary.files_scanned).toBe(5)
    expect(result.unchecked).toEqual([])
  }, 60_000)

  it.each([['ignore', '--list'], ['ignore', 'b.tsx:1'], ['ignore', '--clear']])('for %s %s', (...args) => {
    expect(cli(...args).status).toBe(0)
    expect(loaded()).toBe('')
  }, 60_000)

  it('for the library', () => {
    const r = library(`import { runScan, runDiffScan, scanBuffer } from ENGINE
const scan = await runScan({ path: '.' })
const vue = await scanBuffer('<template><img src="a"></template>', 'a.vue')
const diff = await runDiffScan({ base: 'HEAD', workingTree: true })
console.log(JSON.stringify([scan.summary.files_scanned, vue.issues.length > 0, diff.summary.files_scanned, scan.diagnostics.filter((d) => d.startsWith('[parsers]'))]))`)
    expect(r.stderr).toBe('')
    expect(JSON.parse(r.stdout)).toEqual([5, true, 5, []])
    expect(loaded()).toBe('')
  }, 60_000)
})

describe('process.cwd', () => {
  it('is the same function after a parse, also when it fails', () => {
    const original = process.cwd
    const before = process.cwd()
    vueParser.parse('<template><p>ok</p></template>', {})
    expect(() => astroParser.parseForESLint('---\nconst = \n---\n<p>', {})).toThrow()
    expect(process.cwd).toBe(original)
    expect(process.cwd()).toBe(before)
    expect(parserNotice()).toBeNull()
  })

  it('can be read-only in the host: the scan works, and says what it could not do', () => {
    const r = library(`Object.defineProperty(process, 'cwd', { value: () => ${JSON.stringify(join(dir, 'clean'))}, writable: false })
const { scanBuffer } = await import(ENGINE)
const vue = await scanBuffer('<template><img src="a"></template>', 'a.vue')
console.log(JSON.stringify([vue.issues.length > 0, vue.diagnostics.filter((d) => d.startsWith('[parsers]')).length]))`)
    expect(r.stderr).toBe('')
    expect(JSON.parse(r.stdout)).toEqual([true, 1])
  }, 60_000)
})
