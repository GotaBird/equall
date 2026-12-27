import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runDiffScan } from '../diff-scan.js'
import { computeDiffExitCode } from '../ci/diff-gate.js'
import { runScan } from '../scan.js'
import type { ScanResult } from '../types.js'

// What could not be analysed must never read as a clean result.

const ODD = 'export const Odd = () => { return (<div role />) }\n' // a lint rule throws on it
const BAD = 'export const Bad = () => { return (<div onClick={go}>x</div>) }\n'
const scan = (files: Record<string, string>) =>
  runScan({ files: Object.entries(files).map(([path, content]) => ({ path, content })) })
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

  it('are kept when the scanner analysed another file', async () => {
    const r = await scan({ 'Ok.tsx': 'export const Ok = () => { return (<p>ok</p>) }', 'Broken.tsx': 'export const Broken = () => { return (<a onClick={) }' })
    expect(passed(r)).toContain('2.4.3')
  })

  it('are not given on a page too deep for axe-core', async () => {
    const r = await scan({ 'deep.html': '<main><img src="a.png">' + '<div>'.repeat(3000) + '</main>' })
    expect(passed(r)).not.toContain('1.1.1')
    expect(r.scanner_failures).toContain('axe-core')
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

describe('the diff check', () => {
  let dir: string
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'equall-odd-diff-'))
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test'); git('config', 'commit.gpgsign', 'false')
    writeFileSync(join(dir, 'A.tsx'), 'export const A = () => { return (<p>ok</p>) }\n')
    git('add', '-A'); git('commit', '-q', '-m', 'base')
    writeFileSync(join(dir, 'A.tsx'), ODD)
    git('add', '-A'); git('commit', '-q', '-m', 'change')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('does not pass when a scanner crashed on the changed file', async () => {
    const r = await runDiffScan({ base: 'HEAD~1', cwd: dir })
    expect(r.unchecked).toContainEqual({ scanner: 'eslint-jsx-a11y', file_path: 'A.tsx', reason: 'analysis_error' })
    expect(computeDiffExitCode(r, 'minor')).toBe(2)
  }, 60_000)
})
