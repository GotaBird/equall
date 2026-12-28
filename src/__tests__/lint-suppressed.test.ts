import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { runScan, scanBuffer } from '../scan.js'
import { runDiffScan } from '../diff-scan.js'
import { formatAnnotations, formatStepSummary, computeDiffExitCode } from '../ci/diff-gate.js'
import { sanitizeIgnoreReason, MAX_IGNORE_REASON_LENGTH } from '../utils/ignore-reason.js'
import type { EquallIssue, ScanResult } from '../types.js'

// A finding a lint comment silences in the scanned code (`eslint-disable*`, or an inline rule
// configuration) is reported as ignored, with the comment's justification, instead of
// vanishing as if it had been fixed. It stays out of the score like an equall-ignore'd one.

const counted = (r: ScanResult) => r.issues.filter((i) => !i.ignored && !i.review_only)
const ignoredOf = (r: ScanResult) => r.issues.filter((i) => i.ignored)
const byRule = (issues: EquallIssue[], rule: string) => issues.filter((i) => i.scanner_rule_id === rule)
// Neutralise every lint directive without moving a character: the same code, unsilenced.
const neutralise = (src: string) => src.replace(/eslint(?=[\s-])/g, 'xxxxxx')

const component = (body: string) => `export function C() {\n  return (\n    <main>\n${body}\n    </main>\n  )\n}\n`

describe('eslint-disable directives', () => {
  it('reports a finding silenced by eslint-disable-next-line as ignored with its justification', async () => {
    const r = await scanBuffer(component(`      {/* eslint-disable-next-line jsx-a11y/no-autofocus -- the search page opens on its field */}\n      <input aria-label="Search" autoFocus />`), 'Search.tsx')
    const [issue] = byRule(ignoredOf(r), 'jsx-a11y/no-autofocus')
    expect(issue).toMatchObject({ ignored: true, ignore_source: 'lint-directive', ignore_reason: 'the search page opens on its field' })
    expect(byRule(counted(r), 'jsx-a11y/no-autofocus')).toHaveLength(0)
  }, 60_000)

  it('reports same-line, block and file-level directives as ignored, and re-enabled lines as counted', async () => {
    const lines = component([
      `      <input aria-label="a" autoFocus /> {/* eslint-disable-line jsx-a11y/no-autofocus -- same line */}`,
      `      {/* eslint-disable jsx-a11y/no-autofocus -- block */}`,
      `      <input aria-label="b" autoFocus />`,
      `      <input aria-label="c" autoFocus />`,
      `      {/* eslint-enable jsx-a11y/no-autofocus */}`,
      `      <input aria-label="d" autoFocus />`,
    ].join('\n'))
    const r = await scanBuffer(lines, 'Form.tsx')
    const ignored = byRule(ignoredOf(r), 'jsx-a11y/no-autofocus')
    expect(ignored.map((i) => i.ignore_reason).sort()).toEqual(['block', 'block', 'same line'])
    const live = byRule(counted(r), 'jsx-a11y/no-autofocus')
    expect(live).toHaveLength(1)
    expect(live[0].line).toBe(9) // the input after eslint-enable

    const fileLevel = await scanBuffer(`/* eslint-disable jsx-a11y/no-autofocus -- kiosk mode */\n` + component(`      <input aria-label="a" autoFocus />\n      <input aria-label="b" autoFocus />`), 'Kiosk.tsx')
    expect(byRule(ignoredOf(fileLevel), 'jsx-a11y/no-autofocus').map((i) => i.ignore_reason)).toEqual(['kiosk mode', 'kiosk mode'])
    expect(byRule(counted(fileLevel), 'jsx-a11y/no-autofocus')).toHaveLength(0)
  }, 60_000)

  it('a directive without justification gives an ignored finding with no reason', async () => {
    const r = await scanBuffer(component(`      {/* eslint-disable-next-line jsx-a11y/no-autofocus */}\n      <input aria-label="a" autoFocus />`), 'A.tsx')
    const [issue] = byRule(ignoredOf(r), 'jsx-a11y/no-autofocus')
    expect(issue.ignore_source).toBe('lint-directive')
    expect(issue).not.toHaveProperty('ignore_reason')
  }, 60_000)

  it('one directive naming two rules on different criteria ignores both with the same reason', async () => {
    const r = await scanBuffer(component(`      {/* eslint-disable-next-line jsx-a11y/alt-text, jsx-a11y/tabindex-no-positive -- splash screen */}\n      <input type="image" src="go.png" tabIndex={1} />`), 'Splash.tsx')
    const ignored = ignoredOf(r).filter((i) => i.scanner === 'eslint-jsx-a11y')
    expect(ignored.map((i) => i.scanner_rule_id).sort()).toEqual(['jsx-a11y/alt-text', 'jsx-a11y/tabindex-no-positive'])
    expect(new Set(ignored.map((i) => i.wcag_criteria.join()))).toEqual(new Set(['1.1.1', '2.4.3']))
    expect(ignored.every((i) => i.ignore_reason === 'splash screen')).toBe(true)
  }, 60_000)

  it('a directive naming a rule the engine does not run leaves the finding counted', async () => {
    const r = await scanBuffer(component(`      {/* eslint-disable-next-line react/no-danger -- unrelated */}\n      <input aria-label="a" autoFocus />`), 'A.tsx')
    expect(byRule(counted(r), 'jsx-a11y/no-autofocus')).toHaveLength(1)
    expect(ignoredOf(r)).toHaveLength(0)
  }, 60_000)

  it('a silenced finding keeps the fingerprint it has without the directive', async () => {
    const src = component([
      `      {/* eslint-disable-next-line jsx-a11y/no-autofocus -- r1 */}`,
      `      <input aria-label="a" autoFocus />`,
      `      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- r2 */}`,
      `      <section tabIndex={0}>scroll</section>`,
    ].join('\n'))
    const silenced = await scanBuffer(src, 'F.tsx')
    const plain = await scanBuffer(neutralise(src), 'F.tsx')
    const silencedFps = ignoredOf(silenced).map((i) => i.fingerprint).sort()
    expect(silencedFps).toHaveLength(2)
    const plainFps = counted(plain).filter((i) => i.scanner === 'eslint-jsx-a11y').map((i) => i.fingerprint).sort()
    expect(silencedFps).toEqual(plainFps)
  }, 60_000)
})

describe('inline rule configuration', () => {
  it('an inline config that turns a jsx-a11y rule off yields an ignored finding with source lint-config', async () => {
    const src = `/* eslint jsx-a11y/no-autofocus: "off" */\n` + component(`      <input aria-label="a" autoFocus />\n      <input aria-label="b" autoFocus />`)
    const r = await scanBuffer(src, 'Off.tsx')
    const ignored = byRule(ignoredOf(r), 'jsx-a11y/no-autofocus')
    expect(ignored).toHaveLength(2)
    for (const i of ignored) {
      expect(i.ignore_source).toBe('lint-config')
      expect(i).not.toHaveProperty('ignore_reason')
    }
    expect(byRule(counted(r), 'jsx-a11y/no-autofocus')).toHaveLength(0)
    // Same identity as without the comment.
    const plain = await scanBuffer(neutralise(src), 'Off.tsx')
    expect(ignored.map((i) => i.fingerprint).sort()).toEqual(byRule(counted(plain), 'jsx-a11y/no-autofocus').map((i) => i.fingerprint).sort())
  }, 60_000)

  it('the second pass leaves directive-silenced and counted findings as they are', async () => {
    const src = `/* eslint jsx-a11y/no-autofocus: "off" */\n` + component([
      `      <input aria-label="a" autoFocus />`,
      `      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scroll */}`,
      `      <section tabIndex={0}>a</section>`,
      `      <section tabIndex={0}>b</section>`,
    ].join('\n'))
    const r = await scanBuffer(src, 'Mixed.tsx')
    expect(byRule(ignoredOf(r), 'jsx-a11y/no-autofocus').map((i) => i.ignore_source)).toEqual(['lint-config'])
    expect(byRule(ignoredOf(r), 'jsx-a11y/no-noninteractive-tabindex').map((i) => i.ignore_source)).toEqual(['lint-directive'])
    expect(byRule(counted(r), 'jsx-a11y/no-noninteractive-tabindex')).toHaveLength(1)
  }, 60_000)

  it('finds a jsx-a11y rule turned off after another rule whose options contain a star', async () => {
    const src = `/* eslint no-restricted-syntax: ["error", "WithStatement *"], jsx-a11y/no-autofocus: "off" */\n` + component(`      <input aria-label="a" autoFocus />`)
    const r = await scanBuffer(src, 'Star.tsx')
    expect(byRule(ignoredOf(r), 'jsx-a11y/no-autofocus').map((i) => i.ignore_source)).toEqual(['lint-config'])
  }, 60_000)

  it('an inline config that changes options only adds nothing', async () => {
    const src = `/* eslint jsx-a11y/no-autofocus: ["error", { "ignoreNonDOM": true }] */\n` + component(`      <input aria-label="a" autoFocus />`)
    const r = await scanBuffer(src, 'Opt.tsx')
    expect(byRule(counted(r), 'jsx-a11y/no-autofocus')).toHaveLength(1)
    expect(ignoredOf(r)).toHaveLength(0)
  }, 60_000)
})

describe('score and counts', () => {
  it('a lint directive does not silence the axe twin: the axe finding stays counted and the score is unchanged', async () => {
    const src = `export function Single() {\n  return (\n    <div>\n      {/* eslint-disable-next-line jsx-a11y/alt-text -- decorative */}\n      <img src="s.png" />\n    </div>\n  )\n}\n`
    const r = await scanBuffer(src, 'Single.tsx')
    expect(byRule(counted(r), 'image-alt')).toHaveLength(1)
    expect(byRule(ignoredOf(r), 'jsx-a11y/alt-text')).toHaveLength(1)
    // Before this change the silenced lint finding was simply absent, leaving axe's finding
    // alone: the score is that one, not 100 (which merging the two would give).
    const axeOnly = await scanBuffer(src, 'Single.tsx', { disableScanners: ['eslint-jsx-a11y'] })
    expect(counted(axeOnly).map((i) => i.scanner_rule_id)).toEqual(['image-alt'])
    expect(r.score).toBe(axeOnly.score)
    expect(r.score).toBe(90.48)
  }, 60_000)

  it('the score and counted issues equal the same scan with the silenced findings removed', async () => {
    const live = `      <a href="/x"></a>\n      <input aria-label="q" autoFocus />`
    const silencedLines = [
      `      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scroll */}`,
      `      <section tabIndex={0}>s</section>`,
      `      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- drag handle */}`,
      `      <span onClick={() => {}}>drag</span>`,
    ].join('\n')
    const withSilenced = await scanBuffer(component(`${silencedLines}\n${live}`), 'S.tsx')
    const without = await scanBuffer(component(live), 'S.tsx')
    expect(ignoredOf(withSilenced).length).toBeGreaterThan(0)
    expect(withSilenced.score).toBe(without.score)
    expect(counted(withSilenced).map((i) => i.fingerprint).sort()).toEqual(counted(without).map((i) => i.fingerprint).sort())
    expect(withSilenced.summary.total_issues).toBe(without.summary.total_issues)
  }, 60_000)

  it('an issue covered by both eslint-disable and equall-ignore is ignored once, source lint-directive', async () => {
    const r = await scanBuffer(component(`      {/* eslint-disable-next-line jsx-a11y/no-autofocus -- both */} {/* equall-ignore-next-line */}\n      <input aria-label="a" autoFocus />`), 'Both.tsx')
    const ignored = byRule(ignoredOf(r), 'jsx-a11y/no-autofocus')
    expect(ignored).toHaveLength(1)
    expect(ignored[0]).toMatchObject({ ignore_source: 'lint-directive', ignore_reason: 'both' })
    expect(r.summary.ignored_count).toBe(1)
  }, 60_000)

  it('ignored_by_source and ignored_count count both sources', async () => {
    const r = await scanBuffer(component([
      `      {/* eslint-disable-next-line jsx-a11y/tabindex-no-positive -- lint */}`,
      `      <input aria-label="a" tabIndex={1} />`,
      `      {/* equall-ignore-next-line jsx-a11y/no-noninteractive-tabindex */}`,
      `      <section tabIndex={0}>s</section>`,
    ].join('\n')), 'Sources.tsx')
    expect(r.summary.ignored_count).toBe(2)
    expect(r.summary.ignored_by_source).toEqual({ 'lint-directive': 1, 'equall-ignore': 1 })
    expect(byRule(ignoredOf(r), 'jsx-a11y/no-noninteractive-tabindex')[0].ignore_source).toBe('equall-ignore')
    // Both kinds count as accepted exceptions on their criterion (2.4.3), never as failures.
    const c243 = r.criterion_conformance?.find((c) => c.criterion === '2.4.3')
    expect(c243?.accepted_exceptions).toBe(2)
    expect(c243?.verdict).not.toBe('fail')
  }, 60_000)

  it('a scan with nothing ignored carries an empty per-source count', async () => {
    const r = await scanBuffer(component(`      <p>ok</p>`), 'Ok.tsx')
    expect(r.summary.ignored_count).toBe(0)
    expect(r.summary.ignored_by_source).toEqual({})
  }, 60_000)
})

describe('the justification is untrusted text', () => {
  it('a multi-line justification with control characters is collapsed, stripped and capped', async () => {
    const src = component([
      `      {/* eslint-disable jsx-a11y/no-autofocus -- first line`,
      `         second\u0007 line \u202eevil */}`,
      `      <input aria-label="a" autoFocus />`,
    ].join('\n'))
    const [issue] = byRule(ignoredOf(await scanBuffer(src, 'Multi.tsx')), 'jsx-a11y/no-autofocus')
    expect(issue.ignore_reason).toBe('first line second line evil')

    const long = 'x'.repeat(MAX_IGNORE_REASON_LENGTH + 100)
    const capped = sanitizeIgnoreReason(long)!
    expect(Array.from(capped)).toHaveLength(MAX_IGNORE_REASON_LENGTH)
    expect(capped.endsWith('…')).toBe(true)
    expect(sanitizeIgnoreReason('  \u0000\t ')).toBeUndefined()
    expect(sanitizeIgnoreReason('\u001b[31mred\u001b[0m')).toBe('[31mred[0m')
  }, 60_000)

  it('is escaped in the annotation and the step summary', () => {
    const silenced: EquallIssue = {
      scanner: 'eslint-jsx-a11y', scanner_rule_id: 'jsx-a11y/no-autofocus', wcag_criteria: ['2.4.3'], wcag_level: 'A', pour: 'operable',
      file_path: 'src/A.tsx', line: 3, column: 7, html_snippet: 'autoFocus', severity: 'serious', message: 'No autoFocus (jsx-a11y/no-autofocus)',
      help_url: null, suggestion: null, ignored: true, ignore_source: 'lint-directive', ignore_reason: '50% | <img src=x onerror=1> [l](http://e) a,b:c',
    }
    const result = {
      base: 'b', head: 'h', merge_base: 'm', new_issues: [], new_review_only: [], new_advisory: [], legacy_issues: [], new_ignored: [silenced],
      not_testable: [], excluded: [], unchecked: [],
      summary: { files_changed: 1, files_scanned: 1, new_count: 0, new_review_only_count: 0, new_advisory_count: 0, legacy_count: 0, new_ignored_count: 1, not_testable_count: 0, excluded_count: 0, unchecked_count: 0 },
    }
    const [notice] = formatAnnotations(result, 'serious')
    expect(notice).toMatch(/^::notice file=src\/A\.tsx,line=3,col=7,title=Equall · silenced in this change \(not counted\)::/)
    expect(notice).toContain('50%25 | <img')
    const summary = formatStepSummary(result, 'origin/main', 'serious')
    const row = summary.split('\n').find((l) => l.startsWith('| silenced'))!
    expect(row).toContain('50% \\| \\<img src=x onerror=1\\> \\[l\\](http://e)')
    // One table row, still six cells.
    expect(row.split(/(?<!\\)\|/).length).toBe(8)
    expect(summary).toContain('1 newly silenced')
    expect(computeDiffExitCode(result, 'minor')).toBe(0)
  })
})

describe('repository configuration and Astro', () => {
  let dir: string
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'equall-lint-')) })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it("the repository's own eslint.config.js does not change the findings", async () => {
    writeFileSync(join(dir, 'eslint.config.js'), `export default [{ rules: { 'jsx-a11y/no-autofocus': 'off' } }]\n`)
    writeFileSync(join(dir, 'A.tsx'), component(`      <input aria-label="a" autoFocus />`))
    const r = await runScan({ path: dir })
    expect(byRule(counted(r), 'jsx-a11y/no-autofocus')).toHaveLength(1)
    expect(ignoredOf(r)).toHaveLength(0)
  }, 60_000)

  it('reports directives and inline configs on a disk scan too, and leaves them out of issues_found', async () => {
    const sub = join(dir, 'disk')
    mkdirSync(sub)
    writeFileSync(join(sub, 'D.tsx'), `/* eslint jsx-a11y/no-autofocus: "off" */\n` + component([
      `      <input aria-label="a" autoFocus />`,
      `      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scroll */}`,
      `      <section tabIndex={0}>s</section>`,
    ].join('\n')))
    const r = await runScan({ path: sub })
    expect(r.summary.ignored_by_source).toEqual({ 'lint-config': 1, 'lint-directive': 1 })
    expect(byRule(ignoredOf(r), 'jsx-a11y/no-noninteractive-tabindex')[0].ignore_reason).toBe('scroll')
    const eslintInfo = r.scanners_used.find((s) => s.name === 'eslint-jsx-a11y')
    expect(eslintInfo?.issues_found).toBe(counted(r).filter((i) => i.scanner === 'eslint-jsx-a11y').length)
  }, 60_000)

  it('an eslint-disable in an .astro template is reported as ignored', async () => {
    const page = (comment: string) => `---\nconst title = 'x'\n---\n<main>\n  ${comment}\n  <input aria-label="a" autoFocus={true} />\n</main>\n`
    const r = await scanBuffer(page(`{/* eslint-disable-next-line jsx-a11y/no-autofocus -- astro reason */}`), 'Page.astro')
    const [issue] = byRule(ignoredOf(r), 'jsx-a11y/no-autofocus')
    expect(issue).toMatchObject({ ignore_source: 'lint-directive', ignore_reason: 'astro reason' })
    expect(byRule(counted(r), 'jsx-a11y/no-autofocus')).toHaveLength(0)
    // ESLint does not read an HTML comment in the template as a directive: the finding counts,
    // as before this change.
    const html = await scanBuffer(page(`<!-- eslint-disable-next-line jsx-a11y/no-autofocus -- html -->`), 'Page.astro')
    expect(byRule(counted(html), 'jsx-a11y/no-autofocus')).toHaveLength(1)
    expect(ignoredOf(html)).toHaveLength(0)
  }, 60_000)
})

// --- Diff scan and the CI gate, on real git repositories ---
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli.ts')
function cli(args: string[], repo: string) {
  const r = spawnSync('node', ['--import', 'tsx', CLI, ...args.map((a) => (a === '.' ? repo : a))], {
    encoding: 'utf-8', env: { ...process.env, NO_COLOR: '1', GITHUB_ACTIONS: '' },
  })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

function repo(base: Record<string, string>, head: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'equall-lint-diff-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  const put = (files: Record<string, string>) => {
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true })
      writeFileSync(join(dir, p), c)
    }
  }
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@equall.dev')
  git('config', 'user.name', 'Equall Test')
  git('config', 'commit.gpgsign', 'false')
  put(base); git('add', '-A'); git('commit', '-q', '-m', 'base')
  git('switch', '-q', '-c', 'feature')
  put(head); git('add', '-A'); git('commit', '-q', '-m', 'head')
  return dir
}

describe('diff scan', () => {
  const dirs: string[] = []
  const make = (base: Record<string, string>, head: Record<string, string>) => {
    const d = repo(base, head)
    dirs.push(d)
    return d
  }
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

  const tabbable = `      <section tabIndex={0}>scroll</section>`
  const directive = `      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable region */}`

  it('a violation added together with its directive is in new_ignored, never in new_issues, and does not fail the check', async () => {
    const dir = make({ 'src/A.tsx': component(`      <p>a</p>`) }, { 'src/A.tsx': component(`      <p>a</p>\n${directive}\n${tabbable}`) })
    const r = await runDiffScan({ base: 'main', head: 'HEAD', cwd: dir })
    expect(r.new_issues.filter((i) => i.scanner_rule_id === 'jsx-a11y/no-noninteractive-tabindex')).toHaveLength(0)
    expect(r.new_ignored?.map((i) => [i.scanner_rule_id, i.ignore_reason])).toEqual([['jsx-a11y/no-noninteractive-tabindex', 'scrollable region']])
    expect(r.summary.new_ignored_count).toBe(1)

    const run = cli(['scan', '.', '--diff', 'main', '--fail-on', 'minor'], dir)
    expect(run.code).toBe(0)
    expect(run.out).toContain('Silenced by this change, not counted')
    expect(run.out).toContain('lint comment: scrollable region')
  }, 120_000)

  it('a directive added on an existing finding lists it in new_ignored', async () => {
    const dir = make({ 'src/A.tsx': component(tabbable) }, { 'src/A.tsx': component(`${directive}\n${tabbable}`) })
    const r = await runDiffScan({ base: 'main', head: 'HEAD', cwd: dir })
    expect(r.new_issues).toHaveLength(0)
    expect(r.new_ignored).toHaveLength(1)
  }, 120_000)

  it('an unchanged directive between base and head adds nothing to new_ignored', async () => {
    const dir = make(
      { 'src/A.tsx': component(`${directive}\n${tabbable}\n      <p>a</p>`) },
      { 'src/A.tsx': component(`${directive}\n${tabbable}\n      <p>b</p>`) },
    )
    const r = await runDiffScan({ base: 'main', head: 'HEAD', cwd: dir })
    expect(r.new_ignored).toEqual([])
    expect(r.summary.new_ignored_count).toBe(0)
  }, 120_000)

  it('a silenced lint finding with a counted axe twin still fails --fail-on through the axe copy', async () => {
    const dir = make(
      { 'src/A.tsx': component(`      <p>a</p>`) },
      { 'src/A.tsx': component(`      <p>a</p>\n      {/* eslint-disable-next-line jsx-a11y/alt-text -- decorative */}\n      <img src="d.png" />`) },
    )
    const r = await runDiffScan({ base: 'main', head: 'HEAD', cwd: dir })
    expect(r.new_issues.map((i) => i.scanner_rule_id)).toEqual(['image-alt'])
    expect(r.new_ignored?.map((i) => i.scanner_rule_id)).toEqual(['jsx-a11y/alt-text'])
    expect(cli(['scan', '.', '--diff', 'main', '--fail-on', 'serious'], dir).code).toBe(1)
  }, 120_000)
})
