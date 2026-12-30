import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runDiffScan } from '../diff-scan.js'
import { computeDiffExitCode, formatStepSummary } from '../ci/diff-gate.js'
import { countNotFullyChecked } from '../coverage.js'
import { computeExitCode, failureText, incompleteScanReason } from '../exit-code.js'
import { printDiffResult } from '../output/diff.js'
import { printResult } from '../output/terminal.js'
import { runScan } from '../scan.js'
import { commentCacheSize, neutralizeCommentMarkup } from '../utils/js-comments.js'
import type { ScanResult } from '../types.js'

// What could not be analysed must never read as a clean result.

const ODD = 'export const Odd = () => { return (<div role />) }\n' // a lint rule throws on it
const BAD = 'export const Bad = () => { return (<div onClick={go}>x</div>) }\n'
const scan = (files: Record<string, string>) =>
  runScan({ files: Object.entries(files).map(([path, content]) => ({ path, content })) })
const printed = (print: () => void): string => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  try {
    print()
    return log.mock.calls.map((c) => c.join(' ')).join('\n')
  } finally {
    log.mockRestore()
  }
}
const passed = (r: ScanResult) => r.criterion_conformance!.filter((c) => c.verdict === 'pass_automated').map((c) => c.criterion)
const lint = (r: ScanResult) => r.issues.filter((i) => i.scanner === 'eslint-jsx-a11y').map((i) => i.fingerprint)

describe('a file a lint rule throws on', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'equall-odd-'))
    writeFileSync(join(dir, 'Bad.tsx'), BAD)
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('is reported, and the other files keep their findings', async () => {
    const alone = await scan({ 'Bad.tsx': BAD })
    const both = await scan({ 'Bad.tsx': BAD, 'Odd.tsx': ODD })
    expect(lint(alone).length).toBeGreaterThan(0)
    expect(lint(both)).toEqual(lint(alone))
    expect(both.unchecked).toContainEqual({ scanner: 'eslint-jsx-a11y', file_path: 'Odd.tsx', reason: 'analysis_error' })
    expect(both.scanner_failures).toEqual([])
  })

  it('is handled the same way on disk, without the path of the host in the message', async () => {
    const before = lint(await runScan({ path: dir }))
    writeFileSync(join(dir, 'Odd.tsx'), ODD)
    const r = await runScan({ path: dir })
    expect(before.length).toBeGreaterThan(0)
    expect(lint(r)).toEqual(before)
    expect(r.unchecked).toContainEqual({ scanner: 'eslint-jsx-a11y', file_path: 'Odd.tsx', reason: 'analysis_error' })
    expect(r.diagnostics!.some((d) => d.includes('Odd.tsx') && d.includes('(rule jsx-a11y/'))).toBe(true)
    expect(r.diagnostics!.join('\n')).not.toContain(dir)
  })

  it('names the scanner as failed when it is the only file', async () => {
    const r = await scan({ 'Odd.tsx': ODD })
    expect(r.scanner_failures).toEqual(['eslint-jsx-a11y'])
    expect(r.unchecked).toContainEqual({ scanner: 'eslint-jsx-a11y', file_path: 'Odd.tsx', reason: 'analysis_error' })
  })
})

describe('automated passes', () => {
  it('are not given by a scanner that analysed none of its files', async () => {
    // 2.4.3 is only checked by the lint rules.
    expect(passed(await scan({ 'Ok.tsx': 'export const Ok = () => { return (<p>ok</p>) }' }))).toContain('2.4.3')
    const broken = await scan({ 'Broken.tsx': 'export const Broken = () => { return (<a onClick={) }' })
    expect(passed(broken)).not.toContain('2.4.3')
  })

  it('are given on a component with type arguments, whose tag name is not a valid selector', async () => {
    const r = await scan({ 'Filter.tsx': 'export const Filter = () => { return (<Select<Extract<Kind, "one">> column={c}><img src="a.png" /></Select>) }' })
    expect(r.unchecked).toEqual([])
    expect(r.issues[0].scanners).toEqual(['eslint-jsx-a11y', 'axe-core'])
    expect(passed(r)).toContain('2.2.2')
  })

  it('are not given when the scanner left one file unchecked, and the reason says so', async () => {
    const r = await scan({ 'Ok.tsx': 'export const Ok = () => { return (<p>ok</p>) }', 'Odd.tsx': ODD })
    const verdict = (id: string) => r.criterion_conformance!.find((c) => c.criterion === id)!
    expect(new Set(r.unchecked!.map((u) => u.scanner))).toEqual(new Set(['eslint-jsx-a11y']))
    expect(verdict('2.4.3')).toMatchObject({ verdict: 'not_tested_assisted', reason: expect.stringContaining('`unchecked`') })
    expect(r.summary.criteria_tested).not.toContain('2.4.3')
    // axe-core, the only one to check 2.2.2, read every file.
    expect(verdict('2.2.2').verdict).toBe('pass_automated')
    // Both scanners cover 4.1.2: one of them left a file, that is enough.
    expect(verdict('4.1.2').verdict).toBe('not_tested_assisted')
    expect(r.coverage!.criteria.find((c) => c.criterion === '4.1.2')).toEqual({ criterion: '4.1.2', status: 'partial', scanners: ['axe-core', 'eslint-jsx-a11y'] })
    expect(Object.values(r.coverage!.counts).reduce((a, b) => a + b)).toBe(r.coverage!.criteria.length)
    expect(r.conformance_level).toBe('AA')

    // The terminal gives the cause, not an assisted check to run.
    const report = printed(() => printResult(r, { color: false, verbose: true, showManual: true }))
    expect(report).toMatch(/2\.4\.3 .*Not evaluated — files not checked\n/)
    expect(report).toMatch(/1\.4\.3 .*Not evaluated — assisted\n/)
    expect(report).toContain('`unchecked` lists the files and why')
    const [manual, files] = report.slice(report.indexOf('Needs manual review')).split('Files not checked —')
    expect(manual).toContain('1.4.3')
    expect(manual).not.toContain('2.4.3')
    expect(files.split('\n\n')[0]).toContain('2.4.3')

    // Partly tested in any case: the reason stays the one of the criterion.
    expect(verdict('1.4.3').reason).not.toContain('`unchecked`')
  })

  it.each([
    ['a lint rule throws on the only file', { 'Odd.tsx': ODD }],
    ['the only file of the lint rules is an Astro file they cannot check', { 'Card.astro': '---\nconst title = "a"\n---\n<Card {title} />', 'ok.html': '<p>ok</p>' }],
  ])('are not given by the other scanner alone when %s', async (_, files) => {
    const r = await scan(files as Record<string, string>)
    const verdict = (id: string) => r.criterion_conformance!.find((c) => c.criterion === id)!
    expect(r.scanner_failures).toEqual(['eslint-jsx-a11y'])
    // Both scanners cover 4.1.2.
    expect(verdict('4.1.2')).toMatchObject({ verdict: 'not_tested_assisted', reason: expect.stringContaining('`unchecked`') })
    expect(r.summary.criteria_tested).not.toContain('4.1.2')
    // Only axe-core covers 2.2.2, only the lint rules cover 2.4.3.
    expect(verdict('2.2.2').verdict).toBe('pass_automated')
    expect(verdict('2.4.3').verdict).toBe('not_tested_manual')
  })

  it('are not given on a page too deep for axe-core', async () => {
    const r = await scan({ 'deep.html': '<main><img src="a.png">' + '<div>'.repeat(3000) + '</main>' })
    expect(passed(r)).not.toContain('1.1.1')
    expect(r.scanner_failures).toEqual(['axe-core', 'readability'])
    expect(r.summary.files_analysed).toBe(1) // error-identification reads it
  }, 60_000)

  it.each([
    ['an empty file', { 'empty.html': ' \n' }],
    ['no file', {}],
    ['a template in another language', { 'p.vue': '<template lang="pug">\ndiv\n  img(src="a")\n</template>' }],
  ])('are not given on %s, and nothing counts as analysed', async (_, files) => {
    const r = await scan(files as Record<string, string>)
    expect(passed(r)).toEqual([])
    expect(r.summary.files_analysed).toBe(0)
    expect(r.conformance_level).toBe('None')
  })

  it('says when a file is empty', async () => {
    expect((await scan({ 'empty.html': '' })).diagnostics).toContain('[scan] empty.html is empty: nothing to check')
  })
})

describe('the files counted as analysed', () => {
  const MARKUP = '<template><main><img src="a.png"><button></button></main></template>'

  it('include a Vue file read by the fallback, whose findings are reported', async () => {
    const r = await scan({ 'A.vue': `${MARKUP}\n<script>export default { data() { return { x: } } }</script>` })
    expect(r.issues.map((i) => i.scanner_rule_id)).toContain('image-alt')
    expect(r.unchecked).toContainEqual({ scanner: 'axe-core', file_path: 'A.vue', reason: 'parse_error' })
    expect(r.summary.files_analysed).toBe(1)
    expect(r.scanner_failures).toEqual([])
    expect(computeExitCode(r, 0)).toBe(0)
  })

  it('include a Vue file with a TSX script, read in full', async () => {
    const r = await scan({ 'B.vue': `<script setup lang="tsx">\nconst Icon = () => <span>i</span>\n</script>\n${MARKUP}` })
    expect(r.issues.map((i) => i.scanner_rule_id)).toContain('image-alt')
    expect(r.unchecked).toEqual([])
    expect(r.summary.files_analysed).toBe(1)
  })

  it('include a Vue file with a type assertion in its TypeScript', async () => {
    const r = await scan({ 'C.vue': `<script setup lang="ts">\nconst a = <string>b\n</script>\n${MARKUP}` })
    expect(r.unchecked).toEqual([])
  })

  it('leave out a Vue file without a template', async () => {
    const r = await scan({ 'S.vue': '<script>export default {}</script>' })
    expect(r.summary.files_analysed).toBe(0)
    expect(passed(r)).toEqual([])
    expect(r.conformance_level).toBe('None')
    expect(r.scanner_failures).toEqual([])
    expect(computeExitCode(r, 0)).toBe(2)
  })
})

describe('axe-core on JSX files', () => {
  const NO_NAME = '<main><button><svg /></button></main>'
  const axe = (r: ScanResult) => r.issues.filter((i) => i.scanner === 'axe-core' && !i.review_only).map((i) => i.scanner_rule_id)

  it('reads the markup of a file a lint rule throws on', async () => {
    const r = await scan({ 'Odd.tsx': `export const Odd = () => <div role />\nexport const B = () => ${NO_NAME}` })
    expect(axe(r)).toEqual(['button-name'])
    expect(r.scanner_failures).toEqual(['eslint-jsx-a11y'])
    expect(r.summary.files_analysed).toBe(1)
  })

  it('counts a file that cannot be parsed when the fallback read markup in it', async () => {
    const r = await scan({ 'A.tsx': `export const A = () => { return (${NO_NAME}) }\nconst x = {` })
    expect(axe(r)).toEqual(['button-name'])
    expect(r.unchecked).toContainEqual({ scanner: 'axe-core', file_path: 'A.tsx', reason: 'parse_error' })
    expect(r.scanner_failures).toEqual(['eslint-jsx-a11y'])
    expect(r.summary.files_analysed).toBe(1)
  })

  it('is named as failed when it read nothing in the only file it should have read', async () => {
    const r = await scan({ 'A.tsx': `export const A = () => ${NO_NAME}\nconst x = {` })
    expect(r.scanner_failures).toEqual(['axe-core', 'eslint-jsx-a11y'])
    expect(r.summary.files_analysed).toBe(0)
    expect(passed(r)).toEqual([])
  })

  it('is not named for a file without markup', async () => {
    const r = await scan({ 'hook.tsx': 'export const few = (x: Array<string>) => x.length < 3' })
    expect(r.scanner_failures).toEqual([])
    expect(r.unchecked).toEqual([])
    expect(r.summary.files_analysed).toBe(0)
  })
})

describe('a component file without markup', () => {
  const HOOK = 'export const useFew = (x: Array<string>) => x.length < 3'

  it.each([
    ['hooks only', { 'a.tsx': HOOK, 'b.jsx': 'export const b = 1' }],
    ['markup only in a comment', { 'a.tsx': `// <img>\n${HOOK}` }],
    ['an Astro endpoint', { 'a.astro': '---\nconst a = 1\n---\n' }],
  ])('does not count as analysed, and gives no pass: %s', async (_, files) => {
    const r = await scan(files as Record<string, string>)
    expect(r.summary.files_analysed).toBe(0)
    expect(passed(r)).toEqual([])
    expect(r.scanner_failures).toEqual([])
    expect(computeExitCode(r, 0)).toBe(2)
    expect(incompleteScanReason(r)).toBe(Object.keys(files).length === 1 ? 'the scanned file holds no markup' : 'none of the 2 scanned files holds markup')
  })

  it('does not say so when the scanners that would read the markup are off', async () => {
    const r = await runScan({ files: [{ path: 'A.tsx', content: 'export const A = () => <p>x</p>' }], disableScanners: ['axe-core', 'eslint-jsx-a11y'] })
    expect(incompleteScanReason(r)).toBe('no file could be analysed')
  })

  it.each(['<p>ok</p>', '<>ok</>', '<Card />'])('counts with an element: %s', async (element) => {
    const r = await scan({ 'a.tsx': `export const A = () => ${element}`, 'hook.tsx': HOOK })
    expect(r.summary.files_analysed).toBe(1)
    expect(computeExitCode(r, 0)).toBe(0)
  })

  it('does not make the lint rules fail when it cannot be parsed', async () => {
    const r = await scan({ 'hook.tsx': 'export const a = {', 'ok.html': '<p>ok</p>' })
    expect(r.unchecked).toEqual([{ scanner: 'eslint-jsx-a11y', file_path: 'hook.tsx', reason: 'parse_error' }])
    expect(r.scanner_failures).toEqual([])
    expect(computeExitCode(r, 0)).toBe(0)
  })

  it('leaves the only file with markup, when it cannot be parsed, to stop the gate', async () => {
    const r = await scan({ 'hook.tsx': HOOK, 'A.tsx': 'export const A = () => <main />\nconst x = {' })
    expect(computeExitCode(r, 0)).toBe(2)
    expect(failureText(r)).toBe('axe-core, eslint-jsx-a11y could not parse 1 file and read no other markup')
  })

  it('names a crash and a parse error for what they are', () => {
    const missed = (scanner: string, reason: 'parse_error' | 'analysis_error') => ({ scanner, file_path: 'a', reason })
    expect(failureText({ scanner_failures: ['a', 'b'], unchecked: [missed('a', 'analysis_error'), missed('b', 'parse_error')] }))
      .toBe('a failed and checked nothing; b could not parse 1 file and read no other markup')
    expect(failureText({ scanner_failures: [], unchecked: [missed('a', 'parse_error')] })).toBeNull()
  })
})

// Permissions do not apply to root, nor in the same way on Windows.
describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a file that cannot be read', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'equall-unread-'))
    writeFileSync(join(dir, 'locked.html'), '<img src="a.png">', { mode: 0 })
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('is listed, and nothing passes when it is the only one', async () => {
    const r = await runScan({ path: dir })
    expect(r.unchecked).toContainEqual({ scanner: 'axe-core', file_path: 'locked.html', reason: 'read_error' })
    expect(r.diagnostics).toContain('[discovery] locked.html could not be read and was not checked (EACCES)')
    expect(r.summary).toMatchObject({ files_scanned: 1, files_analysed: 0 })
    expect(passed(r)).toEqual([])
    expect(computeExitCode(r, 0)).toBe(2)
  })

  it('leaves the others their findings, and is not lost from the count', async () => {
    writeFileSync(join(dir, 'ok.html'), '<main><img src="a.png"></main>')
    const r = await runScan({ path: dir })
    expect(r.issues.map((i) => i.scanner_rule_id)).toContain('image-alt')
    expect(countNotFullyChecked(r.unchecked)).toBe(1)
    expect(r.summary).toMatchObject({ files_scanned: 2, files_analysed: 1 })
    expect(r.scanner_failures).toEqual([])
    // Every scanner left a file: nothing is supported any more.
    expect(passed(r)).toEqual([])
    expect(printed(() => printResult(r, { color: false }))).toContain('1 of 2 files could not be fully checked (1 could not be read)')
  })

  it('is not a crash of the scanner that also met a file it cannot parse', () => {
    expect(failureText({ scanner_failures: ['a'], unchecked: [{ scanner: 'a', file_path: 'x', reason: 'parse_error' }, { scanner: 'a', file_path: 'y', reason: 'read_error' }] }))
      .toBe('a could not parse 1 file and read no other markup')
  })

  it('is listed as not checked when it is part of a change, and does not block', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'equall-unread-'))
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo })
    try {
      git('init', '-q')
      git('commit', '-q', '--allow-empty', '-m', 'start')
      writeFileSync(join(repo, 'locked.html'), '<img src="a.png">', { mode: 0 })
      const r = await runDiffScan({ base: 'HEAD', cwd: repo, workingTree: true })
      expect(r.unchecked).toContainEqual({ scanner: 'axe-core', file_path: 'locked.html', reason: 'read_error' })
      expect(r.not_testable).toEqual([])
      expect(computeDiffExitCode(r, 'minor')).toBe(0)
      expect(formatStepSummary(r, 'main', 'minor')).toContain('Equall could not fully check 1 changed file. Some findings may have been missed.')
      // One file, whatever the number of scanners that should have read it.
      expect(r.unchecked.length).toBeGreaterThan(1)
      const report = printed(() => printDiffResult(r, { base: 'main', failOn: null, color: false }))
      expect(report).toContain('Equall could not fully check 1 changed file:')
      expect(report).toContain('· 1 not checked ·')
      // A disabled scanner is not said to have missed the file.
      const names = (d: typeof r) => d.unchecked.map((u) => u.scanner)
      expect(names(r)).toContain('readability')
      expect(names(await runDiffScan({ base: 'HEAD', cwd: repo, workingTree: true, disableScanners: ['readability'] }))).not.toContain('readability')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  // The gate does not depend on which other files there are, as long as one was analysed.
  it.each([
    ['another type', 'A.tsx', 'export const A = () => <main>ok</main>'],
    ['the same type', 'ok.html', '<main>ok</main>'],
  ])('does not make a scanner fail, nor block the gate, beside a file of %s', async (_, name, content) => {
    const other = mkdtempSync(join(tmpdir(), 'equall-unread-'))
    try {
      writeFileSync(join(other, 'locked.html'), '<p>x</p>', { mode: 0 })
      writeFileSync(join(other, 'Locked.jsx'), 'export const L = () => <p>x</p>', { mode: 0 })
      writeFileSync(join(other, name), content)
      const r = await runScan({ path: other })
      expect(r.scanner_failures).toEqual([])
      expect(new Set(r.unchecked!.map((u) => u.file_path))).toEqual(new Set(['locked.html', 'Locked.jsx']))
      expect(computeExitCode(r, 0)).toBe(0)
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })
})

describe('a scanner that could not parse any of its files', () => {
  const broken = 'export const Broken = () => { return (<a onClick={) }'

  it('is named as failed, and the score gate does not pass', async () => {
    const r = await scan({ 'A.tsx': broken, 'B.tsx': broken, 'ok.html': '<p>ok</p>' })
    expect(r.scanner_failures).toEqual(['eslint-jsx-a11y'])
    expect(computeExitCode(r, 0)).toBe(2)
  })

  it('is not named when it only skipped pages in another language', async () => {
    const r = await scan({ 'fr.html': `<html lang="fr"><body><p>${'Bonjour tout le monde. '.repeat(20)}</p></body></html>` })
    expect(r.unchecked).toContainEqual({ scanner: 'readability', file_path: 'fr.html', reason: 'language_skipped' })
    expect(r.scanner_failures).toEqual([])
  })
})

describe('a Vue template in another language in a project that has other files', () => {
  const PUG = '<template lang="pug">\ndiv\n  img(src="a")\n</template>'

  it('is listed as skipped, and the score gate still works', async () => {
    const alone = await scan({ 'Bad.tsx': BAD })
    const r = await scan({ 'Bad.tsx': BAD, 'P.vue': PUG })
    expect(r.score).toBe(alone.score)
    expect(r.scanner_failures).toEqual([])
    expect([computeExitCode(r, 0), computeExitCode(r, 100)]).toEqual([0, 1])
    expect(r.unchecked).toEqual(['axe-core', 'error-identification', 'readability'].map((scanner) =>
      ({ scanner, file_path: 'P.vue', reason: 'language_skipped' })))
    expect(r.diagnostics).toContain('[vue] P.vue skipped: its template is not written in HTML')
    expect(countNotFullyChecked(r.unchecked)).toBe(1)
  })

  it('takes the support away from every criterion that needed it, down to no level at all', async () => {
    const OK = '<template><main><p>ok</p></main></template>'
    expect((await scan({ 'Ok.vue': OK })).conformance_level).toBe('AA')
    const r = await scan({ 'Ok.vue': OK, 'P.vue': PUG })
    expect(passed(r)).toEqual([])
    expect(r.summary.criteria_tested).toEqual([])
    expect(r).toMatchObject({ conformance_level: 'None', score: 100 })
    expect(computeExitCode(r, 90)).toBe(0)
  })

  it('still gives no score when it is the only file', async () => {
    const r = await scan({ 'P.vue': PUG })
    expect(r.summary.files_analysed).toBe(0)
    expect(computeExitCode(r, 0)).toBe(2)
  })

  it.each([['AA', false], ['AAA', true]] as const)('counts a page whose reading level is not graded only when the target has 3.1.5 (%s)', async (level, counts) => {
    const doc = (lang: string) => `<!DOCTYPE html><html lang="${lang}"><head><title>T</title></head><body><main><h1>T</h1><p>Text</p></main></body></html>`
    const files = [{ path: 'en.html', content: doc('en') }, { path: 'fr.html', content: doc('fr') }]
    const r = await runScan({ files, level })
    expect(r.unchecked).toEqual([{ scanner: 'readability', file_path: 'fr.html', reason: 'language_skipped' }])
    expect(r.criterion_conformance!.find((c) => c.criterion === '3.1.5')?.verdict).toBe(counts ? 'not_tested_assisted' : undefined)
    const report = printed(() => printResult(r, { color: false, targetLevel: level }))
    expect(report.includes('1 of 2 files could not be fully checked')).toBe(counts)
  })
})

describe('the lint rules on more files than one batch', () => {
  it('lose only the file a rule throws on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'equall-batches-'))
    try {
      const names = Array.from({ length: 105 }, (_, i) => `F${String(i).padStart(3, '0')}.tsx`)
      for (const name of names) writeFileSync(join(dir, name), name === 'F003.tsx' ? ODD : BAD)
      const r = await runScan({ path: dir, disableScanners: ['axe-core'] })
      const found = new Set(r.issues.filter((i) => i.scanner === 'eslint-jsx-a11y').map((i) => i.file_path))
      expect([...found].sort()).toEqual(names.filter((n) => n !== 'F003.tsx'))
      expect(r.unchecked).toEqual([{ scanner: 'eslint-jsx-a11y', file_path: 'F003.tsx', reason: 'analysis_error' }])
      expect(r.scanner_failures).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('a file with an inline lint configuration that a rule throws on', () => {
  it('says that what the configuration silences could not be listed', async () => {
    const r = await scan({ 'Odd.tsx': `/* eslint jsx-a11y/alt-text: "off" */\n${ODD}`, 'Bad.tsx': BAD })
    expect(r.diagnostics!.some((d) => d.includes('Odd.tsx: findings turned off by an inline lint configuration comment could not be listed'))).toBe(true)
  })
})

describe('the command line', () => {
  let dir: string
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', join(process.cwd(), 'src/cli.ts'), 'scan', dir, ...args], { encoding: 'utf-8' })
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'equall-odd-cli-'))
    writeFileSync(join(dir, 'Odd1.tsx'), ODD)
    writeFileSync(join(dir, 'Odd2.tsx'), ODD)
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('exits 2 with a score gate when a scanner failed, and says so next to the score', () => {
    const r = cli('--min-score', '1')
    expect(r.status).toBe(2)
    expect(r.stdout).toContain('eslint-jsx-a11y failed and checked nothing')
    expect(r.stdout).toContain('2 of 2 files could not be fully checked')
    expect(cli().status).toBe(0)
  }, 60_000)

  it('says next to the score how many files could not be checked when the gate passes', () => {
    writeFileSync(join(dir, 'Ok.tsx'), 'export const Ok = () => { return (<p>ok</p>) }\n')
    const r = cli('--min-score', '1')
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/score is a trend indicator.*\n.*2 of 3 files could not be fully checked/)
  }, 60_000)
})

describe('the diff check', () => {
  let dir: string
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  const commit = (content: string) => { writeFileSync(join(dir, 'A.tsx'), content); git('add', '-A'); git('commit', '-q', '-m', 'x') }
  const change = async (before: string, after: string) => {
    commit(before)
    commit(after)
    return runDiffScan({ base: 'HEAD~1', cwd: dir })
  }
  const OK = 'export const A = () => { return (<p>ok</p>) }\n'
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'equall-odd-diff-'))
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test'); git('config', 'commit.gpgsign', 'false')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('does not pass when the change makes a scanner crash, and says findings may be missing', async () => {
    const r = await change(OK, ODD + BAD)
    expect(r.unchecked).toContainEqual({ scanner: 'eslint-jsx-a11y', file_path: 'A.tsx', reason: 'analysis_error' })
    expect(r.unchecked_legacy).toEqual([])
    expect(computeDiffExitCode(r, 'minor')).toBe(2)
    expect(formatStepSummary(r, 'main', 'minor')).toContain('Findings in them could not be evaluated')
  }, 60_000)

  it('passes, with a warning, when the scanner already crashed on the base version', async () => {
    const r = await change(ODD, ODD + '// edited\n')
    expect(r.unchecked).toHaveLength(1)
    expect(r.unchecked_legacy).toEqual(r.unchecked)
    expect(computeDiffExitCode(r, 'minor')).toBe(0)
    expect(formatStepSummary(r, 'main', 'minor')).toContain('Equall could not fully check 1 changed file. Some findings may have been missed.')
  }, 60_000)
})

describe('the cache of comment positions', () => {
  it('is empty after a scan, and after one that throws', async () => {
    const content = 'export const A = () => <p>{/* <b> */}x</p>'
    await scan({ 'A.tsx': content })
    expect(commentCacheSize()).toBe(0)
    neutralizeCommentMarkup(content, 'tsx')
    expect(commentCacheSize()).toBe(1)
    await expect(runScan({ files: [{ path: '../out.tsx', content }] })).rejects.toThrow()
    expect(commentCacheSize()).toBe(0)
  })
})

it('--no-readability also applies to --diff', () => {
  const repo = mkdtempSync(join(tmpdir(), 'equall-no-readability-'))
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo })
  try {
    git('init', '-q')
    git('commit', '-q', '--allow-empty', '-m', 'start')
    const text = 'The institutional implementation of extraordinarily complicated organizational methodologies necessitates considerable administrative coordination. '
    writeFileSync(join(repo, 'a.html'), `<main><p>${text.repeat(12)}</p></main>`)
    const run = (...args: string[]) =>
      spawnSync(process.execPath, ['--import', 'tsx', join(process.cwd(), 'src/cli.ts'), 'scan', repo, '--diff', 'HEAD', '--working-tree', '--json', ...args], { encoding: 'utf8' })
    const scanners = (out: string) => JSON.stringify(JSON.parse(out)).includes('"scanner":"readability"')
    expect(scanners(run().stdout)).toBe(true)
    expect(scanners(run('--no-readability').stdout)).toBe(false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}, 60_000)
