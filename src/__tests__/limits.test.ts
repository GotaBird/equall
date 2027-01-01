import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeDiffExitCode, formatAnnotations, formatStepSummary } from '../ci/diff-gate.js'
import { runDiffScan } from '../diff-scan.js'
import { computeExitCode, incompleteScanReason } from '../exit-code.js'
import { printResult } from '../output/terminal.js'
import { runScan } from '../scan.js'
import { fileLimitText, MAX_FILE_BYTES, MAX_TAGS, MAX_TAGS_ASTRO, OUT_OF_TIME_REASON, OVER_LIMIT_REASON, TIME_LIMIT_MS } from '../utils/limits.js'
import type { ScanResult } from '../types.js'

// Time moves only when a version of a file has been scanned, so the limit is reached without waiting
// and whatever number of times the clock is read.
const time = vi.hoisted(() => ({ now: 0, perScan: 0 }))
vi.mock('../scan.js', async (original) => {
  const scan = await original<typeof import('../scan.js')>()
  const scanBuffer: typeof scan.scanBuffer = async (...args) => {
    const result = await scan.scanBuffer(...args)
    time.now += time.perScan
    return result
  }
  return { ...scan, scanBuffer }
})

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

  it('does not weigh on the score, so a gate can pass without it', async () => {
    const files = [{ path: 'ok.html', content: '<main><p>Text</p></main>' }, { path: 'large.html', content: LARGE }]
    const [left, all] = [await runScan({ files }), await runScan({ files, limits: false })]
    expect(left.score).toBeGreaterThan(all.score)
    expect(computeExitCode(left, left.score)).toBe(0)
    expect(computeExitCode(all, left.score)).toBe(1)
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

  it('is listed by a scan of the working tree, and is not counted as scanned', async () => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir })
    git('init', '-q')
    git('commit', '-q', '--allow-empty', '-m', 'base')
    writeFileSync(join(dir, 'bad.html'), BAD)
    writeFileSync(join(dir, 'large.html'), LARGE)
    const r = await runDiffScan({ base: 'HEAD', cwd: dir, workingTree: true })
    expect(r.new_issues.map((i) => i.file_path)).toEqual(['bad.html'])
    expect(new Set(r.unchecked.map((u) => u.file_path))).toEqual(new Set(['large.html']))
    expect(r.summary).toMatchObject({ files_changed: 2, files_scanned: 1 })
  })

  it('is said in the report', async () => {
    const r = await runScan({ files: [{ path: 'bad.html', content: BAD }, { path: 'large.html', content: LARGE }] })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      printResult(r, { color: false })
      expect(log.mock.calls.join('\n')).toContain('1 of 2 files could not be fully checked')
      expect(log.mock.calls.join('\n')).toContain('The score covers only what was checked: a limit left out all or part of 1 file. Run with --no-limits to lift the limits.')
      log.mockClear()
      printResult(await runScan({ files: [{ path: 'large.html', content: LARGE }] }), { color: false })
      expect(log.mock.calls.join('\n')).toMatch(/No score[\s\S]*\n {2}A limit left out all or part of 1 file\. Run with --no-limits/)
      log.mockClear()
      printResult(await runScan({ files: [{ path: 'bad.html', content: BAD }] }), { color: false })
      expect(log.mock.calls.join('\n')).not.toContain('--no-limits')
    } finally {
      log.mockRestore()
    }
  })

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
    // Only the scanner that found something: the others have nothing to compare.
    expect(r.unchecked).toEqual([{ scanner: 'axe-core', file_path: 'page.html', reason: OVER_LIMIT_REASON }])
    expect(r.summary.unchecked_count).toBe(1)
    // Same exit code as when the new version is the one over the limit: the file does not block.
    expect(computeDiffExitCode({ ...r, new_issues: r.new_issues.filter((i) => i.file_path === 'page.html') }, 'minor')).toBe(0)
    expect(computeDiffExitCode(r, 'minor')).toBe(1)
  })

  it('says in every report that it could not tell whether they were new', async () => {
    const r = await runDiffScan({ base: 'HEAD~1', cwd: dir })
    expect(formatStepSummary(r, 'main', 'minor')).toContain('Equall could not tell whether 1 finding was new. It does not block this check.')
    expect(formatAnnotations(r, 'minor').join('\n')).toContain('axe-core found issues in this file, but Equall could not tell whether they were new (limit_reached in the base version).')
  })

  it('is not listed when the new version has no finding', async () => {
    writeFileSync(join(dir, 'page.html'), '<main><p>Text</p></main>')
    const r = await runDiffScan({ base: 'HEAD~1', cwd: dir, workingTree: true })
    git('checkout', '-q', '--', 'page.html')
    expect(r.unchecked).toEqual([])
    expect(r.legacy_issues.filter((i) => i.file_path === 'page.html')).toEqual([])
  })

  it('does not call its findings new when the new version was only read in part', async () => {
    const page = (n: number) => `export const A = () => { return (<div><img src="a.png" />${'<br />'.repeat(n)}</div>) }\nconst broken = (\n`
    const repo = mkdtempSync(join(tmpdir(), 'equall-limits-part-'))
    const run = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo })
    try {
      run('init', '-q')
      writeFileSync(join(repo, 'A.tsx'), page(MAX_TAGS))
      run('add', '.')
      run('commit', '-q', '-m', 'base')
      writeFileSync(join(repo, 'A.tsx'), page(1))
      const r = await runDiffScan({ base: 'HEAD', cwd: repo, workingTree: true })
      expect(r.new_issues).toEqual([])
      expect(r.legacy_issues.map((i) => i.scanner_rule_id)).toContain('image-alt')
      expect(r.unchecked.filter((u) => u.scanner === 'axe-core').map((u) => u.reason)).toEqual(['parse_error', OVER_LIMIT_REASON])
      expect(computeDiffExitCode(r, 'minor')).toBe(0)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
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

  it('does not say that a scanner it stopped has failed, and the gate still cannot pass', () => {
    const entry = (scanner: string, reason: 'limit_reached' | 'analysis_error') => ({ scanner, file_path: 'a.html', reason })
    const r = { score: 100, scanner_failures: ['axe-core', 'readability'], unchecked: [entry('axe-core', 'analysis_error'), entry('readability', 'limit_reached')], summary: { files_analysed: 1 } }
    expect(incompleteScanReason(r)).toBe('axe-core failed and checked nothing; readability had no time to check any file')
    expect(computeExitCode(r, 0)).toBe(2)
  })

  it('lists every file that was not started, and the gate cannot pass', async () => {
    const r = await runScan({ files, timeLimitMs: 0 })
    expect(r.issues).toEqual([])
    expect(new Set(r.unchecked!.map((u) => u.file_path))).toEqual(new Set(['a.html', 'B.tsx']))
    expect(new Set(r.unchecked!.map((u) => u.reason))).toEqual(new Set([OUT_OF_TIME_REASON]))
    expect(r.diagnostics).toContain('[limits] the time limit was reached: 2 files were not fully checked')
    expect(incompleteScanReason(r)).toBe('no file could be analysed')
  })

  it.each([NaN, -1, Infinity])('refuses %s as a time limit', async (timeLimitMs) => {
    await expect(runScan({ files, timeLimitMs })).rejects.toThrow('timeLimitMs')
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

  it('does not read the files that no scanner started', async () => {
    const pending = [
      { path: 'Broken.vue', content: '<template><div :a="1" :a="2" v-if></template>' },
      { path: 'Pug.vue', content: '<template lang="pug">\nimg(src="a.png")\n</template>' },
      { path: 'Broken.tsx', content: 'export const B = () => <img src="b.png" alt="image" ><' },
    ]
    // Read in full, these files say more than "not checked".
    const all = await runScan({ files: pending })
    expect(all.diagnostics!.some((d) => d.startsWith('[vue] Pug.vue'))).toBe(true)
    expect(all.diagnostics!.some((d) => d.startsWith('[jsx] Broken.tsx'))).toBe(true)
    expect(all.confidence_flags!.map((f) => f.file_path)).toContain('Broken.tsx')
    const r = await runScan({ files: pending, timeLimitMs: 0 })
    expect(r.diagnostics!.filter((d) => /^\[(vue|jsx)\]/.test(d))).toEqual([])
    expect(new Set(r.unchecked!.map((u) => u.reason))).toEqual(new Set([OUT_OF_TIME_REASON]))
    expect(new Set(r.unchecked!.map((u) => u.file_path))).toEqual(new Set(pending.map((f) => f.path)))
    expect(r.confidence_flags).toEqual([])
  })

  it('is not used with limits off, and changes nothing when it is not reached', async () => {
    const all = await runScan({ files })
    expect(all.unchecked).toEqual([])
    expect(rules(await runScan({ files, limits: false, timeLimitMs: 0 }))).toEqual(rules(all))
  })
})

describe('the time limit of a diff scan', () => {
  let dir: string
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir })
  const clock = (perScan: number) => {
    Object.assign(time, { now: 0, perScan })
    vi.spyOn(performance, 'now').mockImplementation(() => time.now)
  }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'equall-limits-diff-'))
    git('init', '-q')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    time.perScan = 0
    rmSync(dir, { recursive: true, force: true })
  })

  it('covers all the changed files together, and lists those that were not started', async () => {
    git('commit', '-q', '--allow-empty', '-m', 'base')
    const names = Array.from({ length: 20 }, (_, i) => `p${String(i).padStart(2, '0')}.html`)
    for (const name of names) writeFileSync(join(dir, name), BAD)
    git('add', '.')
    git('commit', '-q', '-m', 'change')
    clock(TIME_LIMIT_MS / 10)
    const r = await runDiffScan({ base: 'HEAD~1', cwd: dir })
    const found = r.new_issues.map((i) => i.file_path)
    expect(found).toEqual(names.slice(0, 10))
    expect(new Set(r.unchecked.map((u) => u.file_path))).toEqual(new Set(names.slice(10)))
    const last = r.unchecked.filter((u) => u.file_path === 'p19.html')
    expect(last.map((u) => u.scanner).sort()).toEqual(['axe-core', 'error-identification', 'readability'])
    expect(new Set(last.map((u) => u.reason))).toEqual(new Set([OUT_OF_TIME_REASON]))
    expect(r.summary.files_scanned).toBe(10)
    expect(computeDiffExitCode({ ...r, new_issues: [] }, 'minor')).toBe(0)
  })

  it('does not call a finding new when there was no time left for the base version', async () => {
    writeFileSync(join(dir, 'page.html'), BAD)
    git('add', '.')
    git('commit', '-q', '-m', 'base')
    writeFileSync(join(dir, 'page.html'), `${BAD}\n`)
    git('commit', '-q', '-a', '-m', 'change')
    clock(TIME_LIMIT_MS) // all of it goes to the new version
    const r = await runDiffScan({ base: 'HEAD~1', cwd: dir })
    expect(r.new_issues).toEqual([])
    expect(r.legacy_issues.map((i) => i.scanner_rule_id)).toContain('image-alt')
    expect(new Set(r.unchecked.map((u) => `${u.file_path} ${u.reason}`))).toEqual(new Set([`page.html ${OUT_OF_TIME_REASON}`]))
    expect(r.unchecked_legacy).toEqual([])
  })

  it('still says that a file it had no time for is not testable', async () => {
    git('commit', '-q', '--allow-empty', '-m', 'base')
    writeFileSync(join(dir, 'a.html'), BAD)
    writeFileSync(join(dir, 'binary.html'), 'x\0y')
    clock(TIME_LIMIT_MS)
    const r = await runDiffScan({ base: 'HEAD', cwd: dir, workingTree: true })
    expect(r.not_testable).toEqual(['binary.html'])
    expect(r.unchecked).toEqual([])
  })

  it('is not used with limits off', async () => {
    git('commit', '-q', '--allow-empty', '-m', 'base')
    writeFileSync(join(dir, 'page.html'), BAD)
    git('add', '.')
    git('commit', '-q', '-m', 'change')
    clock(TIME_LIMIT_MS * 2)
    const r = await runDiffScan({ base: 'HEAD~1', cwd: dir, limits: false })
    expect(r.new_issues.map((i) => i.scanner_rule_id)).toContain('image-alt')
    expect(r.unchecked).toEqual([])
  })
})
