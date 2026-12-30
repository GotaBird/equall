import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeDiffExitCode } from '../ci/diff-gate.js'
import { runDiffScan } from '../diff-scan.js'
import { incompleteScanReason } from '../exit-code.js'
import { runScan } from '../scan.js'
import { fileLimitText, MAX_FILE_BYTES, MAX_TAGS, MAX_TAGS_ASTRO, OUT_OF_TIME_REASON, OVER_LIMIT_REASON } from '../utils/limits.js'
import type { ScanResult } from '../types.js'

const BAD = '<main><img src="a.png"></main>'
const LARGE = `<main><img src="a.png"><script>${' '.repeat(MAX_FILE_BYTES)}</script></main>`
const DENSE = `<main><img src="a.png">${'<br>'.repeat(MAX_TAGS_ASTRO)}</main>`
const missed = (r: ScanResult, path: string) => r.unchecked!.filter((u) => u.file_path === path)
const rules = (r: ScanResult) => r.issues.map((i) => `${i.file_path} ${i.scanner_rule_id}`)

describe('the limits of a file', () => {
  it.each([
    ['at the tag limit', '<br>'.repeat(MAX_TAGS), 'html', null],
    ['over the tag limit', '<br>'.repeat(MAX_TAGS + 1), 'html', `it has more than ${MAX_TAGS} tags`],
    ['at the Astro limit', '<br>'.repeat(MAX_TAGS_ASTRO), 'astro', null],
    ['over the Astro limit', '<br>'.repeat(MAX_TAGS_ASTRO + 1), 'astro', `it has more than ${MAX_TAGS_ASTRO} tags`],
    ['at the size limit', 'x'.repeat(MAX_FILE_BYTES), 'html', null],
    ['over the size limit, counted in bytes', 'é'.repeat(MAX_FILE_BYTES / 2 + 1), 'html', 'it is larger than 2 MB'],
  ] as const)('%s', (_, content, type, text) => {
    expect(fileLimitText(content, type)).toBe(text)
  })
})

describe('a scan with a file over a limit', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'equall-limits-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it.each(['disk', 'memory'])('checks the other files and says what was left out (%s)', async (mode) => {
    const files = { 'bad.html': BAD, 'dense.astro': DENSE, 'large.html': LARGE }
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content)
    const r = await runScan(mode === 'disk' ? { path: dir } : { files: Object.entries(files).map(([path, content]) => ({ path, content })) })
    expect(new Set(r.issues.map((i) => i.file_path))).toEqual(new Set(['bad.html']))
    expect(missed(r, 'large.html').map((u) => u.scanner)).toEqual(['axe-core', 'error-identification', 'readability'])
    expect(missed(r, 'dense.astro').map((u) => u.scanner)).toEqual(['axe-core', 'error-identification', 'eslint-jsx-a11y', 'readability'])
    expect(new Set([...missed(r, 'large.html'), ...missed(r, 'dense.astro')].map((u) => u.reason))).toEqual(new Set([OVER_LIMIT_REASON]))
    expect(r.diagnostics).toContain('[limits] large.html was not checked: it is larger than 2 MB')
    expect(r.diagnostics).toContain(`[limits] dense.astro was not checked: it has more than ${MAX_TAGS_ASTRO} tags`)
    expect(r.summary).toMatchObject({ files_scanned: 3, files_analysed: 1 })
    expect(r.criterion_conformance!.filter((c) => c.verdict === 'pass_automated')).toEqual([])
    expect(r.scanner_failures).toEqual([])
  })

  it('cannot pass a gate when it is the only file', async () => {
    const r = await runScan({ files: [{ path: 'large.html', content: LARGE }] })
    expect(incompleteScanReason(r)).toBe('no file could be analysed')
  })

  it('is checked with limits off, from the API and the command line', async () => {
    writeFileSync(join(dir, 'large.html'), LARGE)
    const r = await runScan({ path: dir, limits: false })
    expect(r.unchecked).toEqual([])
    expect(rules(r)).toContain('large.html image-alt')
    const cli = (...args: string[]) => JSON.parse(spawnSync('npx', ['tsx', join(process.cwd(), 'src/cli.ts'), 'scan', dir, '--json', ...args], { encoding: 'utf8', maxBuffer: 1e8 }).stdout) as ScanResult
    expect(cli().issues).toEqual([])
    expect(rules(cli('--no-limits'))).toContain('large.html image-alt')
  }, 60_000)

  it('is listed by a diff scan, and checked with limits off', async () => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir })
    git('init', '-q')
    git('commit', '-q', '--allow-empty', '-m', 'base')
    writeFileSync(join(dir, 'large.html'), LARGE)
    git('add', '.')
    git('commit', '-q', '-m', 'change')
    const r = await runDiffScan({ base: 'HEAD~1', cwd: dir })
    expect(r.new_issues).toEqual([])
    expect(r.unchecked.map((u) => u.file_path)).toContain('large.html')
    expect((await runDiffScan({ base: 'HEAD~1', cwd: dir, limits: false })).new_issues.map((i) => i.scanner_rule_id)).toContain('image-alt')
  })
})

describe('a diff scan when only the base version was over a limit', () => {
  let dir: string
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir })
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'equall-limits-base-'))
    git('init', '-q')
    writeFileSync(join(dir, 'page.html'), LARGE)
    git('add', '.')
    git('commit', '-q', '-m', 'base')
    writeFileSync(join(dir, 'page.html'), BAD)
    writeFileSync(join(dir, 'other.html'), BAD)
    git('add', '.')
    git('commit', '-q', '-m', 'shrink the page, add another one')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('does not call its findings new, and says that it could not be compared', async () => {
    const r = await runDiffScan({ base: 'HEAD~1', cwd: dir })
    const at = (issues: { file_path: string; scanner_rule_id: string }[]) => issues.map((i) => `${i.file_path} ${i.scanner_rule_id}`)
    expect(at(r.new_issues)).toEqual(['other.html image-alt'])
    expect(at(r.legacy_issues)).toContain('page.html image-alt')
    expect(r.unchecked).toEqual(['axe-core', 'error-identification', 'readability'].map((scanner) => ({ scanner, file_path: 'page.html', reason: OVER_LIMIT_REASON })))
    expect(r.summary.unchecked_count).toBe(3)
    // Same exit code as when the new version is the one over the limit: the file does not block.
    expect(computeDiffExitCode({ ...r, new_issues: r.new_issues.filter((i) => i.file_path === 'page.html') }, 'minor')).toBe(0)
    expect(computeDiffExitCode(r, 'minor')).toBe(1)
  })

  it('compares the two versions with limits off', async () => {
    const r = await runDiffScan({ base: 'HEAD~1', cwd: dir, limits: false })
    expect(r.new_issues.map((i) => i.file_path)).toEqual(['other.html'])
    expect(r.legacy_issues.map((i) => i.file_path)).toContain('page.html')
    expect(r.unchecked).toEqual([])
  })
})

describe('the time limit', () => {
  const files = [{ path: 'a.html', content: BAD }, { path: 'B.tsx', content: 'export const B = () => <img src="b.png" />' }]

  it('lists every file that was not started, and the gate cannot pass', async () => {
    const r = await runScan({ files, timeLimitMs: 0 })
    expect(r.issues).toEqual([])
    expect(new Set(r.unchecked!.map((u) => u.file_path))).toEqual(new Set(['a.html', 'B.tsx']))
    expect(new Set(r.unchecked!.map((u) => u.reason))).toEqual(new Set([OUT_OF_TIME_REASON]))
    expect(r.diagnostics).toContain('[limits] the time limit was reached: 2 files were not fully checked')
    expect(incompleteScanReason(r)).toBe('no file could be analysed')
  })

  it('stops the lint rules on disk too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'equall-time-'))
    try {
      writeFileSync(join(dir, 'B.tsx'), files[1].content)
      expect((await runScan({ path: dir, timeLimitMs: 0 })).unchecked!.map((u) => u.scanner)).toEqual(['axe-core', 'eslint-jsx-a11y'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('is not used with limits off, and changes nothing when it is not reached', async () => {
    const all = await runScan({ files })
    expect(all.unchecked).toEqual([])
    expect(rules(await runScan({ files, limits: false, timeLimitMs: 0 }))).toEqual(rules(all))
  })
})
