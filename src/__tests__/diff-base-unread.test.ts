import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeDiffExitCode, formatAnnotations, formatStepSummary } from '../ci/diff-gate.js'
import { diffScan, runDiffScan, type DatedDiff, type DiffScanOptions } from '../diff-scan.js'
import * as entry from '../index.js'
import { printDiffResult } from '../output/diff.js'
import { MAX_TAGS } from '../utils/limits.js'
import type { EquallIssue, UncheckedFile } from '../types.js'

// A git output over the size a diff accepts, without writing a file of 64 MB.
const git64 = vi.hoisted(() => ({ tooLarge: null as string | null }))
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  const run = promisify(real.execFile)
  const execFile = Object.assign((...args: unknown[]) => (real.execFile as (...a: unknown[]) => unknown)(...args), {
    [promisify.custom]: async (file: string, args: string[], options: object) => {
      if (git64.tooLarge && args.includes('show') && args.at(-1)!.endsWith(git64.tooLarge)) {
        throw Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })
      }
      return run(file, args, options)
    },
  })
  return { ...real, execFile }
})

// A version of a file the time limit kept from the lint rules only.
const lateLint = vi.hoisted(() => ({ on: null as string | null }))
vi.mock('../scan.js', async (original) => {
  const scan = await original<typeof import('../scan.js')>()
  const scanBuffer: typeof scan.scanBuffer = async (content, path, options) => {
    const r = await scan.scanBuffer(content, path, options)
    if (content !== lateLint.on) return r
    const lint = 'eslint-jsx-a11y'
    return { ...r, issues: r.issues.filter((i) => i.scanner !== lint), unchecked: [{ scanner: lint, file_path: path, reason: 'limit_reached' }] }
  }
  return { ...scan, scanBuffer }
})

const IMG = '<img src="a.png" />'
const ADDED = '<img src="b.png" />'
const CLICK = '<div onClick={go}>x</div>' // only the lint rules report it
const page = (body: string) => `export const A = () => { return (<div>${body}</div>) }\n`
// Two returns: the fallback used on a file that does not parse reads the first one only.
const twoReturns = (first: string, second: string) =>
  `export const A = () => {\n  if (x) return (<p>${first}</p>)\n  return (<div>${second}</div>)\n}\n`
const BROKEN = 'const broken = (\n'
const ODD = 'export const Odd = () => { return (<div role />) }\n' // a lint rule throws on it
const vue = (body: string) => `<template>\n<div>${body}</div>\n</template>\n`
const html = (body: string) => `<html lang="en"><head><title>t</title></head><body><main><h1>t</h1>${body}</main></body></html>\n`

let dir: string
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdio: 'pipe' })
const commit = (files: Record<string, string>) => {
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content)
  git('add', '.')
  git('commit', '-q', '--allow-empty', '-m', 'x')
}
const change = async (before: Record<string, string>, after: Record<string, string>, options: Partial<DiffScanOptions> = {}): Promise<DatedDiff> => {
  commit(before)
  commit(after)
  return diffScan({ base: 'HEAD~1', cwd: dir, ...options })
}
const terminal = ({ result, dating }: DatedDiff) => {
  const lines: string[] = []
  const log = vi.spyOn(console, 'log').mockImplementation((line = '') => { lines.push(String(line)) })
  try { printDiffResult(result, { base: 'main', failOn: 'minor', color: false }, dating) } finally { log.mockRestore() }
  return lines.join('\n')
}
const reports = (d: DatedDiff) => [terminal(d), formatStepSummary(d.result, 'main', 'minor', d.dating)]
const ids = (issues: Iterable<EquallIssue>) => [...issues].map((i) => `${i.scanner_rule_id}${i.line == null ? '' : `@${i.line}`}`).sort()
const entries = (unchecked: Iterable<UncheckedFile>) => [...unchecked].map((u) => `${u.scanner} ${u.reason}`).sort()
const exit = (d: DatedDiff) => computeDiffExitCode(d.result, 'minor')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'equall-base-unread-'))
  git('init', '-q')
})
afterEach(() => {
  git64.tooLarge = null
  lateLint.on = null
  rmSync(dir, { recursive: true, force: true })
})

describe('a diff whose base version could not be fully read', () => {
  it.each([undefined, false])('knows an old finding when another scanner read it in the base version (limits: %s)', async (limits) => {
    const d = await change({ 'A.tsx': page(IMG) + BROKEN }, { 'A.tsx': page(IMG) }, { limits })
    expect(d.result.new_issues).toEqual([])
    expect(d.result.legacy_issues.map((i) => i.scanners)).toEqual([['eslint-jsx-a11y', 'axe-core']])
    expect(d.dating.undated.size).toBe(0)
    expect(d.result.unchecked).toEqual([]) // nothing is unknown
    expect(exit(d)).toBe(0)
    for (const report of reports(d)) expect(report).toContain('1 finding existed before this change. It does not block this check.')
  })

  it.each([
    ['a defect only the scanner that failed reports', 'A.tsx', page(CLICK) + BROKEN, page(CLICK), ['eslint-jsx-a11y parse_error'], 'jsx-a11y/click-events-have-key-events@1'],
    ['a defect outside what the fallback reads', 'A.tsx', twoReturns('a', IMG) + BROKEN, twoReturns('a', IMG), ['axe-core parse_error', 'eslint-jsx-a11y parse_error'], 'jsx-a11y/alt-text@3'],
    ['an Astro file', 'A.astro', `---\nconst a = (\n---\n${CLICK}{(}\n`, `---\n---\n${CLICK}\n`, ['eslint-jsx-a11y parse_error'], 'jsx-a11y/click-events-have-key-events@3'],
    ['a Vue template that does not parse', 'A.vue', `<template>\n<div>${IMG}\n`, vue(IMG), ['axe-core parse_error'], 'image-alt@2'],
    ['a Vue template that was not written in HTML', 'A.vue', '<template lang="pug">\nimg(src="a.png")\n</template>\n', vue(IMG), ['axe-core language_skipped'], 'image-alt@2'],
    ['a lint rule that crashed', 'A.tsx', ODD + page(CLICK), page(CLICK), ['eslint-jsx-a11y analysis_error'], 'jsx-a11y/click-events-have-key-events@1'],
  ])('does not call an old finding new: %s', async (_, file, before, after, unread, finding) => {
    const d = await change({ [file]: before }, { [file]: after })
    expect(d.result.new_issues).toEqual([])
    expect(ids(d.dating.undated)).toEqual([finding])
    expect(d.result.legacy_issues).toEqual([...d.dating.undated])
    expect(entries(d.result.unchecked)).toEqual(unread)
    expect(d.dating.baseSide).toEqual(new Set(d.result.unchecked))
    expect(d.result.unchecked_legacy).toEqual(d.result.unchecked)
    expect(exit(d)).toBe(0)
  })

  it('does not block on a violation the change adds, and never hides it', async () => {
    const d = await change({ 'A.tsx': page('ok') + BROKEN }, { 'A.tsx': page(CLICK) })
    expect(d.result.new_issues).toEqual([])
    expect(ids(d.result.legacy_issues)).toEqual(['jsx-a11y/click-events-have-key-events@1'])
    expect(ids(d.dating.undated)).toEqual(['jsx-a11y/click-events-have-key-events@1'])
    expect(d.result.unchecked).toEqual([{ scanner: 'eslint-jsx-a11y', file_path: 'A.tsx', reason: 'parse_error' }])
    expect(exit(d)).toBe(0)
    for (const report of reports(d)) {
      expect(report).toContain('Equall could not tell whether 1 finding was new. It does not block this check.')
      expect(report).toContain('Equall could not tell whether some findings were new.')
      expect(report).not.toContain('may have been missed')
    }
    const message = 'Visible, non-interactive elements with click handlers must have at least one keyboard listener.'
    expect(reports(d)[0]).toContain(`\n  Could be new:\n  ? serious  A.tsx:1  jsx-a11y/click-events-have-key-events  WCAG 2.1.1\n      ${message}\n`)
    expect(reports(d)[1]).toContain(`\n| could be new | serious | \`A.tsx:1\` | jsx-a11y/click-events-have-key-events | 2.1.1 | ${message} |\n`)
    expect(reports(d)[0]).toContain('A.tsx (eslint-jsx-a11y: parse_error in the base version)')
    expect(reports(d)[1]).toContain('- `A.tsx`: eslint-jsx-a11y (parse_error in the base version)')
    expect(formatAnnotations(d.result, 'minor', d.dating)).toEqual([
      '::warning file=A.tsx,title=Equall · File not fully checked::eslint-jsx-a11y found issues in this file, but Equall could not tell whether they were new (parse_error in the base version). These findings do not block this check: jsx-a11y/click-events-have-key-events (line 1).',
    ])
  })

  it('counts apart the finding the base fallback read and the one it did not', async () => {
    const d = await change({ 'A.tsx': twoReturns(IMG, 'x') + BROKEN }, { 'A.tsx': twoReturns(IMG, ADDED) })
    expect(ids(d.result.legacy_issues)).toEqual(['jsx-a11y/alt-text@2', 'jsx-a11y/alt-text@3'])
    expect(ids(d.dating.undated)).toEqual(['jsx-a11y/alt-text@3'])
    for (const report of reports(d)) {
      expect(report).toContain('1 finding existed before this change. Equall could not tell whether 1 other finding was new. None of these findings block this check.')
    }
  })

  it('names in every report the image added while fixing a syntax error', async () => {
    const d = await change({ 'A.tsx': page('ok') + BROKEN }, { 'A.tsx': page(IMG) })
    expect(exit(d)).toBe(0)
    const [report, summary] = reports(d)
    expect(report).toContain('\n  Could be new:\n  ? serious  A.tsx:1  jsx-a11y/alt-text  WCAG 1.1.1\n')
    expect(summary).toContain('\n| could be new | serious | `A.tsx:1` | jsx-a11y/alt-text | 1.1.1 | ')
    // Both scanners report it, and neither could read the base version.
    expect(formatAnnotations(d.result, 'minor', d.dating)).toEqual(['axe-core', 'eslint-jsx-a11y'].map((scanner) =>
      `::warning file=A.tsx,title=Equall · File not fully checked::${scanner} found issues in this file, but Equall could not tell whether they were new (parse_error in the base version). These findings do not block this check: jsx-a11y/alt-text (line 1).`))
  })

  it('names only the findings of unknown age, not the ones that existed', async () => {
    const d = await change({ 'A.tsx': twoReturns(IMG, 'x') + BROKEN }, { 'A.tsx': twoReturns(IMG, ADDED) })
    const [report, summary] = reports(d)
    expect(report.split('\n').filter((l) => l.startsWith('  ? '))).toEqual(['  ? serious  A.tsx:3  jsx-a11y/alt-text  WCAG 1.1.1'])
    expect(summary.split('\n').filter((l) => l.startsWith('| could be new |')).map((l) => l.split(' | ')[2])).toEqual(['`A.tsx:3`'])
  })

  it.each([
    ['a copy of the old one', IMG],
    ['another one on the same line', ADDED],
  ])('does not hide an added defect behind an old one: %s', async (_, added) => {
    const d = await change({ 'A.tsx': twoReturns(IMG, 'x') + BROKEN }, { 'A.tsx': twoReturns(IMG + added, 'x') })
    expect([...d.dating.undated].map((i) => i.html_snippet)).toEqual([added])
    expect(ids(d.result.legacy_issues)).toEqual(['jsx-a11y/alt-text@2', 'jsx-a11y/alt-text@2'])
    expect(entries(d.result.unchecked)).toEqual(['axe-core parse_error', 'eslint-jsx-a11y parse_error'])
    for (const report of reports(d)) expect(report).toContain('1 finding existed before this change. Equall could not tell whether 1 other finding was new.')
  })

  it('does not call an old finding new because an added one is on the same line', async () => {
    const d = await change({ 'A.tsx': ODD + page(IMG) }, { 'A.tsx': page(IMG + ADDED) })
    expect(d.result.new_issues.map((i) => i.html_snippet).join()).toContain('b.png')
    expect(d.result.new_issues.map((i) => i.html_snippet).join()).not.toContain('a.png')
    expect(exit(d)).toBe(1)
  })

  // Each element is reported by one engine only, and both are on one line.
  const AXE_ONLY = '<img src="old.png" alt=" " />'
  const LINT_ONLY = '<input type="image" src="n" title="t" />'

  it('does not take the age of another element on the same line: an added one stays visible', async () => {
    const d = await change({ 'A.tsx': ODD + page(AXE_ONLY) }, { 'A.tsx': page(AXE_ONLY + LINT_ONLY) })
    expect([...d.dating.undated].map((i) => i.html_snippet)).toEqual([LINT_ONLY])
    expect(d.result.legacy_issues.map((i) => i.scanner).sort()).toEqual(['axe-core', 'eslint-jsx-a11y'])
    expect(entries(d.result.unchecked)).toEqual(['eslint-jsx-a11y analysis_error'])
    expect(exit(d)).toBe(0)
  })

  it('does not take the age of another element on the same line: an old one does not become new', async () => {
    const d = await change({ 'A.tsx': ODD + page(LINT_ONLY) }, { 'A.tsx': page(LINT_ONLY + AXE_ONLY) })
    expect(d.result.new_issues.map((i) => i.scanner)).toEqual(['axe-core'])
    expect([...d.dating.undated].map((i) => i.html_snippet)).toEqual([LINT_ONLY])
    expect(exit(d)).toBe(1)
  })

  it('reports a violation as new when another scanner could compare it', async () => {
    const d = await change({ 'A.tsx': ODD + page('ok') }, { 'A.tsx': page(IMG) })
    expect(d.result.new_issues.map((i) => i.scanners)).toEqual([['eslint-jsx-a11y', 'axe-core']])
    expect(d.result.legacy_issues).toEqual([])
    expect(d.result.unchecked).toEqual([])
    expect(exit(d)).toBe(1)
  })

  it('does not say that the change silenced an old finding', async () => {
    const silenced = (tail: string) => `// eslint-disable-next-line jsx-a11y/alt-text\n${page(IMG)}${tail}`
    const d = await change({ 'A.tsx': silenced(BROKEN) }, { 'A.tsx': silenced('') })
    expect(d.result.new_ignored).toEqual([])
    expect(entries(d.result.unchecked)).toEqual(['eslint-jsx-a11y parse_error'])
    // The scanner has no visible finding there: the reports still know why the file is listed.
    for (const report of reports(d)) expect(report).toContain('Equall could not tell whether some findings were new.')
  })

  it.each([[undefined, 'limit_reached'], [false, 'read_error']])('covers a base version git cannot print whole (limits: %s)', async (limits, reason) => {
    git64.tooLarge = ':page.html'
    commit({ 'page.html': html(IMG) })
    writeFileSync(join(dir, 'page.html'), html(`${IMG}<p>x</p>`))
    const d = await diffScan({ base: 'HEAD', cwd: dir, workingTree: true, limits })
    expect(d.result.new_issues).toEqual([])
    expect(ids(d.dating.undated)).toContain('image-alt@1')
    expect(entries(d.result.unchecked)).toContain(`axe-core ${reason}`)
    expect(exit(d)).toBe(0)
  })

  it('still fails on another file with a violation the change adds, and says both', async () => {
    const d = await change({ 'A.tsx': page(CLICK) + BROKEN }, { 'A.tsx': page(CLICK), 'B.tsx': page(IMG) })
    expect(d.result.new_issues.map((i) => i.file_path)).toEqual(['B.tsx'])
    expect(exit(d)).toBe(1)
    const [report, summary] = reports(d)
    expect(report).toContain('Check fails — 1 new violation(s)')
    expect(summary).toContain('**Check fails**: 1 new violation(s)')
    for (const text of [report, summary]) expect(text).toContain('Equall could not tell whether 1 finding was new.')
  })
})

describe('a diff that compares as before', () => {
  it.each([
    ['a new file', null, page(IMG), 1],
    ['an empty base version', '', page(IMG), 1],
    ['a new version that does not parse, with an old finding', page(IMG), page(IMG) + BROKEN, 0],
    ['a new version that does not parse, with an added finding', page('ok'), page(IMG) + BROKEN, 1],
    ['two versions that do not parse, with an old finding', page(IMG) + BROKEN, `${page(IMG)}${BROKEN}\n`, 0],
    ['two versions that do not parse, with an added finding', page('ok') + BROKEN, page(IMG) + BROKEN, 1],
  ])('%s', async (_, before, after, code) => {
    const d = await change(before === null ? {} : { 'A.tsx': before }, { 'A.tsx': after })
    expect(exit(d)).toBe(code)
    expect(d.dating).toEqual({ undated: new Set(), baseSide: new Set() })
    for (const report of reports(d)) expect(report).not.toMatch(/could be new/i)
    if (code === 1) expect(d.result.new_issues).not.toEqual([])
    else expect(d.result.legacy_issues).not.toEqual([])
  })

  it('exits 2 when the scanner crashes on the new version, not when it crashed on the base version', async () => {
    expect(exit(await change({ 'A.tsx': page('ok') }, { 'A.tsx': ODD + page(CLICK) }))).toBe(2)
    expect(exit(await change({ 'A.tsx': ODD + page(CLICK) }, { 'A.tsx': page(CLICK) }))).toBe(0)
  })
})

describe('a base version left out by a limit', () => {
  it('is not listed for a scanner whose findings another scanner could date', async () => {
    // The time ran out on the lint rules only.
    commit({ 'A.tsx': page(IMG) })
    writeFileSync(join(dir, 'A.tsx'), page(IMG) + '\n')
    lateLint.on = page(IMG)
    const d = await diffScan({ base: 'HEAD', cwd: dir, workingTree: true })
    expect(d.result.new_issues).toEqual([])
    expect(d.result.legacy_issues.map((i) => i.scanners)).toEqual([['eslint-jsx-a11y', 'axe-core']])
    expect(d.result.unchecked).toEqual([])
    expect(d.dating.undated.size).toBe(0)
  })

  it('stays out of unchecked_legacy, as before', async () => {
    const d = await change({ 'A.tsx': page(IMG + '<br />'.repeat(MAX_TAGS)) }, { 'A.tsx': page(IMG) })
    expect(entries(d.result.unchecked)).toEqual(['axe-core limit_reached', 'eslint-jsx-a11y limit_reached'])
    expect(d.dating.undated.size).toBe(1)
    expect(d.result.unchecked_legacy).toEqual([])
  })
})

it('keeps the dating of findings out of the package and of the result', async () => {
  expect(entry).not.toHaveProperty('diffScan')
  const d = await change({ 'A.tsx': page(CLICK) + BROKEN }, { 'A.tsx': page(CLICK) })
  const r = await runDiffScan({ base: 'HEAD~1', cwd: dir })
  expect(Object.keys(r)).toEqual(Object.keys(d.result))
  expect(r).not.toHaveProperty('dating')
})
