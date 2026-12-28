import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { computeDiffExitCode } from '../ci/diff-gate.js'
import { runDiffScan } from '../diff-scan.js'
import { scanBuffer } from '../scan.js'
import { EslintJsxA11yScanner } from '../scanners/eslint-jsx-a11y-scanner.js'
import { fingerprint } from '../utils/fingerprint.js'
import type { ScanResult } from '../types.js'

// Which criteria a lint finding counts against. Each case has a real defect next to it, which
// must still count.

const page = (body: string) => `export const Page = () => {\n  return (\n    <main>\n      ${body}\n    </main>\n  )\n}\n`
const of = (r: ScanResult, rule: string) => r.issues.filter((i) => i.scanner_rule_id === `jsx-a11y/${rule}`)
const verdict = (r: ScanResult, criterion: string) => r.criterion_conformance?.find((c) => c.criterion === criterion)?.verdict
const failed = (r: ScanResult) => (r.criterion_conformance ?? []).filter((c) => c.verdict === 'fail').map((c) => c.criterion)

describe('best practices reported by the lint rules', () => {
  it.each([
    ['prefer-tag-over-role', '<div role="dialog" aria-modal="true" aria-label="Terms"><p>Text</p></div>', '<div role="checkbox" tabIndex={0} onClick={go} onKeyDown={go}>Agree</div>', 'role-has-required-aria-props', '4.1.2', 'c07f8c71d3e2897a'],
    ['no-autofocus', '<input aria-label="Search" autoFocus />', '<input aria-label="Search" autoFocus /><input aria-label="Name" tabIndex={5} />', 'tabindex-no-positive', '2.4.3', '99ab0ab6fb1f097e'],
  ])('%s does not count, a real defect next to it does', async (rule, fine, broken, defect, criterion, identity) => {
    const r = await scanBuffer(page(fine), 'Page.tsx')
    expect(of(r, rule)).toHaveLength(1)
    expect(of(r, rule)[0]).toMatchObject({ wcag_criteria: [], wcag_level: null, pour: null, severity: 'minor', suggestion: expect.any(String) })
    // The identity it had when it counted.
    expect(of(r, rule)[0].fingerprint).toBe(identity)
    expect(failed(r)).toEqual([])
    expect(r.score).toBe(100)

    const other = await scanBuffer(page(broken), 'Page.tsx')
    expect(of(other, rule)[0].wcag_criteria).toEqual([])
    expect(of(other, defect)[0].wcag_criteria).toEqual([criterion])
    expect(failed(other)).toContain(criterion)
    expect(other.score).toBeLessThan(100)

    // Same identity when it is ignored, and for a caller that holds the issue as it was.
    const ignored = await scanBuffer(page(`{/* equall-ignore-next-line */}\n      ${fine}`), 'Page.tsx')
    expect(of(ignored, rule)).toHaveLength(1)
    expect(of(ignored, rule)[0]).toMatchObject({ ignored: true, fingerprint: identity })
    expect(fingerprint(of(r, rule)[0])).toBe(identity)
    expect(fingerprint({ ...of(r, rule)[0], wcag_criteria: [criterion] })).toBe(identity)
  })

  it('are advice in a diff scan, and never fail its gate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'equall-advice-'))
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir })
    const commit = (body: string) => {
      writeFileSync(join(dir, 'Page.tsx'), page(body))
      git('add', '-A')
      git('commit', '-q', '-m', 'step')
    }
    try {
      git('init', '-q')
      commit('<p>Text</p>')
      commit('<div role="dialog" aria-modal="true" aria-label="Terms"><input aria-label="Search" autoFocus /></div>')
      const r = await runDiffScan({ base: 'HEAD~1', cwd: dir })
      expect(r.new_issues).toEqual([])
      expect(r.new_advisory.map((i) => i.scanner_rule_id)).toEqual(expect.arrayContaining(['jsx-a11y/no-autofocus', 'jsx-a11y/prefer-tag-over-role']))
      expect(computeDiffExitCode(r, 'minor')).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('a label tied to no field', () => {
  it('counts once, against 1.3.1, with the identity it had and the one of the finding it absorbed', async () => {
    const r = await scanBuffer(page('<label>Name</label>'), 'Page.tsx')
    const issues = of(r, 'label-has-associated-control')
    expect(issues.map((i) => i.wcag_criteria)).toEqual([['1.3.1']])
    // The identity it already had when it was counted twice.
    expect(issues[0].fingerprint).toBe('35047788e2dfc703')
    expect(issues[0].merged_fingerprints).toEqual(['a9f4e2b6389e53f7'])
    expect(failed(r)).toEqual(['1.3.1'])

    const ignored = await scanBuffer(page('{/* equall-ignore-next-line */}\n      <label>Name</label>'), 'Page.tsx')
    expect(of(ignored, 'label-has-associated-control')).toHaveLength(1)
    expect(of(ignored, 'label-has-associated-control')[0]).toMatchObject({ ignored: true, fingerprint: '35047788e2dfc703', merged_fingerprints: ['a9f4e2b6389e53f7'] })
  })

  it('leaves 3.3.2 out of what the lint rules cover', () => {
    expect(new EslintJsxA11yScanner().coveredCriteria).not.toContain('3.3.2')
  })

  it.each([
    ['Page.tsx', page('<label>Name</label><input />')],
    ['page.html', '<main><h1>Form</h1><p>Name</p><input type="text"></main>'],
  ])('does not leave 3.3.2 supported in %s', async (path, content) => {
    const r = await scanBuffer(content, path)
    expect(failed(r)).toContain('4.1.2')
    expect(verdict(r, '3.3.2')).toBe('not_tested_assisted')
  })
})
