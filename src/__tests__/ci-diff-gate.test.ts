import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync, readFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { resolveBaseRef, computeDiffExitCode, formatAnnotations, gatingIssues, formatStepSummary } from '../ci/diff-gate.js'
import { runDiffScan } from '../diff-scan.js'
import { printDiffResult } from '../output/diff.js'
import type { DiffScanResult } from '../diff-scan.js'
import type { EquallIssue, Severity } from '../types.js'

// The CI gate fails a pull request only on violations the change introduces, at or above a
// severity, and points at them with GitHub annotations. Legacy debt never fails the check.

const issue = (over: Partial<EquallIssue> = {}): EquallIssue => ({
  scanner: 'axe-core',
  scanner_rule_id: 'image-alt',
  wcag_criteria: ['1.1.1'],
  wcag_level: 'A',
  pour: 'perceivable',
  file_path: 'src/Nav.tsx',
  line: 12,
  column: 5,
  html_snippet: '<img src="a.png">',
  severity: 'critical',
  message: 'Images must have alternative text',
  help_url: '',
  suggestion: '',
  ...over,
} as EquallIssue)

const result = (over: Partial<DiffScanResult> = {}): DiffScanResult => ({
  base: 'b', head: 'h', merge_base: 'm',
  new_issues: [], new_review_only: [], new_advisory: [], legacy_issues: [], not_testable: [], excluded: [], unchecked: [],
  summary: { files_changed: 0, files_scanned: 0, new_count: 0, new_review_only_count: 0, new_advisory_count: 0, legacy_count: 0, not_testable_count: 0, excluded_count: 0, unchecked_count: 0 },
  ...over,
})

describe('base ref', () => {
  it('uses an explicit ref as given', () => {
    expect(resolveBaseRef('origin/develop', {})).toBe('origin/develop')
  })
  it('reads the pull request target branch on GitHub Actions, GitLab CI and Azure Pipelines', () => {
    expect(resolveBaseRef(true, { GITHUB_BASE_REF: 'main' })).toBe('origin/main')
    expect(resolveBaseRef(true, { CI_MERGE_REQUEST_TARGET_BRANCH_NAME: 'dev' })).toBe('origin/dev')
    expect(resolveBaseRef(true, { SYSTEM_PULLREQUEST_TARGETBRANCH: 'refs/heads/release' })).toBe('origin/release')
  })
  it('prefers the merge-base commit GitLab computes, which is in the clone when the target branch is not', () => {
    expect(resolveBaseRef(true, { CI_MERGE_REQUEST_DIFF_BASE_SHA: 'abc123', CI_MERGE_REQUEST_TARGET_BRANCH_NAME: 'main' })).toBe('abc123')
  })
  it('refuses to guess outside a pull request', () => {
    expect(() => resolveBaseRef(true, {})).toThrow(/No base to compare against/)
  })
})

describe('gate', () => {
  const at = (severity: Severity) => result({ new_issues: [issue({ severity })] })

  it('fails on a new violation at or above the threshold, passes below it', () => {
    expect(computeDiffExitCode(at('critical'), 'serious')).toBe(1)
    expect(computeDiffExitCode(at('serious'), 'serious')).toBe(1)
    expect(computeDiffExitCode(at('moderate'), 'serious')).toBe(0)
  })
  it('never fails on legacy debt, review-only or advisory findings', () => {
    const r = result({
      legacy_issues: [issue()],
      new_review_only: [issue({ review_only: true })],
      new_advisory: [issue({ wcag_criteria: [] })],
    })
    expect(computeDiffExitCode(r, 'minor')).toBe(0)
  })
  it('reports only when no threshold is set', () => {
    expect(computeDiffExitCode(at('critical'), null)).toBe(0)
    expect(gatingIssues(at('critical'), null)).toEqual([])
  })
})

describe('files a scanner could not check', () => {
  it('get a warning annotation and a line in the job summary, and never pass silently', () => {
    const r = result({ unchecked: [{ scanner: 'eslint-jsx-a11y', file_path: 'src/Broken.tsx', reason: 'parse_error' }] })
    expect(computeDiffExitCode(r, 'critical')).toBe(0)
    expect(formatAnnotations(r, 'critical')).toEqual([expect.stringMatching(/^::warning file=src\/Broken\.tsx,title=Equall · File not fully checked::eslint-jsx-a11y could not fully analyse this file \(parse_error\)\./)])
    expect(formatStepSummary(r, 'origin/main', 'critical')).toContain('`src/Broken.tsx`: eslint-jsx-a11y (parse_error)')
  })
})

describe('what the reports say about findings that do not block and files not fully checked', () => {
  const terminal = (r: DiffScanResult) => {
    const lines: string[] = []
    const log = vi.spyOn(console, 'log').mockImplementation((line = '') => { lines.push(String(line)) })
    try { printDiffResult(r, { base: 'main', failOn: 'minor', color: false }) } finally { log.mockRestore() }
    return lines.join('\n')
  }
  const old = (n: number) => Array.from({ length: n }, (_, i) => issue({ file_path: `src/Old${i}.tsx` }))
  const undated = (n: number) => Array.from({ length: n }, () => issue({ file_path: 'big.html' }))
  const entry = (file_path: string, reason: 'parse_error' | 'limit_reached', scanner = 'axe-core') => ({ scanner, file_path, reason })
  const missed = 'Some findings may have been missed.'
  const unsure = 'Equall could not tell whether some findings were new.'
  const both = 'Some findings may have been missed, or Equall could not tell whether they were new.'

  it.each([
    ['existing findings only', 4, 0, '4 findings existed before this change. None block this check.'],
    ['one existing finding', 1, 0, '1 finding existed before this change. It does not block this check.'],
    ['undetermined findings only', 0, 2, 'Equall could not tell whether 2 findings were new. None block this check.'],
    ['one undetermined finding', 0, 1, 'Equall could not tell whether 1 finding was new. It does not block this check.'],
    ['both', 4, 2, '4 findings existed before this change. Equall could not tell whether 2 others were new. None of these findings block this check.'],
    ['one of each', 1, 1, '1 finding existed before this change. Equall could not tell whether 1 other finding was new. None of these findings block this check.'],
    ['several and one', 4, 1, '4 findings existed before this change. Equall could not tell whether 1 other finding was new. None of these findings block this check.'],
  ])('count the findings in the same words in the terminal and the job summary: %s', (_, known, unknown, text) => {
    const r = result({ legacy_issues: [...old(known), ...undated(unknown)], unchecked: unknown > 0 ? [entry('big.html', 'limit_reached')] : [] })
    for (const report of [terminal(r), formatStepSummary(r, 'main', 'minor')]) expect(report.split('\n').map((l) => l.trim())).toContain(text)
  })

  it('count a merged finding as existing when one of its scanners could compare it', () => {
    const merged = issue({ file_path: 'big.html', scanner: 'eslint-jsx-a11y', scanners: ['eslint-jsx-a11y', 'axe-core'] })
    expect(terminal(result({ legacy_issues: [merged], unchecked: [entry('big.html', 'limit_reached')] }))).toContain('1 finding existed before this change.')
  })

  it.each([
    ['a file that does not parse', [entry('a.html', 'parse_error')], 0, missed, '1 changed file'],
    ['a new version left out by a limit', [entry('a.html', 'limit_reached')], 0, missed, '1 changed file'],
    ['a base version left out by a limit', [entry('big.html', 'limit_reached')], 2, unsure, '1 changed file'],
    ['both situations', [entry('a.html', 'parse_error'), entry('big.html', 'limit_reached')], 2, both, '2 changed files'],
  ])('explain only what applies: %s', (_, unchecked, unknown, text, files) => {
    const r = result({ legacy_issues: undated(unknown), unchecked })
    const [report, summary] = [terminal(r), formatStepSummary(r, 'main', 'minor')]
    expect(report).toContain(`Equall could not fully check ${files}:\n  ${text}\n`)
    expect(summary).toContain(`**Changed ${unchecked.length === 1 ? 'file' : 'files'} Equall could not fully check:**\n\n${text}\n\n- `)
    // After "Check passes": the summary opens with it, so it explains itself; in the terminal the
    // explanation is just above.
    expect(summary).toContain(`no new violation at minor or above. Equall could not fully check ${files}. ${text} `)
    expect(report).toContain(`no new violation at minor or above. Equall could not fully check ${files}. The rendered page`)
    for (const other of [missed, unsure, both].filter((t) => t !== text)) for (const t of [report, summary]) expect(t).not.toContain(other)
  })

  it('annotate each situation in its own words', () => {
    const r = result({ legacy_issues: undated(1), unchecked: [entry('a.html', 'limit_reached'), entry('big.html', 'limit_reached')] })
    expect(formatAnnotations(r, 'minor')).toEqual([
      '::warning file=a.html,title=Equall · File not fully checked::axe-core could not fully analyse this file (limit_reached). A passing check may still miss new findings here.',
      '::warning file=big.html,title=Equall · File not fully checked::axe-core found issues in this file, but Equall could not tell whether they were new (limit_reached in the base version). These findings do not block this check: image-alt (line 12).',
    ])
  })

  it('annotate each scanner with its own findings, and a finding without a line by its rule', () => {
    const lint = (over: Partial<EquallIssue>) => issue({ file_path: 'big.html', scanner: 'eslint-jsx-a11y', scanner_rule_id: 'jsx-a11y/alt-text', ...over })
    const r = result({
      legacy_issues: [issue({ file_path: 'big.html' }), lint({ line: 3 }), lint({ scanner_rule_id: 'jsx-a11y/no-autofocus', line: null, column: null })],
      unchecked: [entry('big.html', 'limit_reached'), entry('big.html', 'limit_reached', 'eslint-jsx-a11y')],
    })
    const text = (scanner: string, list: string) =>
      `::warning file=big.html,title=Equall · File not fully checked::${scanner} found issues in this file, but Equall could not tell whether they were new (limit_reached in the base version). These findings do not block this check: ${list}.`
    expect(formatAnnotations(r, 'minor')).toEqual([
      text('axe-core', 'image-alt (line 12)'),
      text('eslint-jsx-a11y', 'jsx-a11y/alt-text (line 3), jsx-a11y/no-autofocus'),
    ])
  })

  it('show the control characters of a file name under "Could be new" as text', () => {
    const name = 'a\u001b[31m\n::error::x.html'
    const r = result({ legacy_issues: [issue({ file_path: name })], unchecked: [entry(name, 'limit_reached')] })
    expect(terminal(r)).toContain('\n  Could be new:\n  ? critical  a\\u001b[31m\\n::error::x.html:12  image-alt  WCAG 1.1.1\n      Images must have alternative text\n')
  })

  it('say nothing when there is nothing to say', () => {
    for (const t of [terminal(result()), formatStepSummary(result(), 'main', 'minor')]) expect(t).not.toMatch(/Equall could not|existed before/)
  })
})

describe('a scanner that crashes on a changed file', () => {
  const crashed = () => result({ unchecked: [{ scanner: 'eslint-jsx-a11y', file_path: 'src/Odd.tsx', reason: 'analysis_error' }] })

  it('keeps the check from passing, and only when it gates', () => {
    expect(computeDiffExitCode(crashed(), 'critical')).toBe(2)
    expect(computeDiffExitCode(crashed(), null)).toBe(0)
    expect(computeDiffExitCode({ ...crashed(), new_issues: [issue({ severity: 'critical' })] }, 'critical')).toBe(1)
  })
  it('is what the job summary says instead of a pass', () => {
    const text = formatStepSummary(crashed(), 'origin/main', 'critical')
    expect(text).toContain('**Check could not be completed**')
    expect(text).not.toContain('Check passes')
  })
})

describe('job summary', () => {
  it('lists every finding, blocking ones marked, with the verdict', () => {
    const many = Array.from({ length: 15 }, (_, n) => issue({ file_path: `src/C${n}.tsx` }))
    const text = formatStepSummary(result({ new_issues: many }), 'origin/main', 'critical')
    expect(text).toContain('**Check fails**: 15 new violation(s) at critical or above.')
    expect(text.match(/\| blocking \|/g)).toHaveLength(15)
  })
})

describe('GitHub annotations', () => {
  it('errors at the gate, warns below it, notices uncounted findings, ignores legacy', () => {
    const r = result({
      new_issues: [issue({ severity: 'critical' }), issue({ severity: 'moderate', scanner_rule_id: 'region' })],
      new_review_only: [issue({ review_only: true, review_reason: 'Name may come from props.' })],
      legacy_issues: [issue({ file_path: 'src/Old.tsx' })],
    })
    const lines = formatAnnotations(r, 'serious')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toMatch(/^::error file=src\/Nav\.tsx,line=12,col=5,title=/)
    expect(lines[1]).toMatch(/^::warning /)
    expect(lines[2]).toMatch(/^::notice .*Name may come from props\./)
    expect(lines.join('\n')).not.toContain('src/Old.tsx')
  })
  it('omits the line when the engine has none, and escapes workflow-command syntax', () => {
    const [line] = formatAnnotations(result({ new_issues: [issue({ line: null, file_path: 'a,b:c.html', message: '50% off\nnext' })] }), 'serious')
    expect(line).toContain('file=a%2Cb%3Ac.html,title=')
    expect(line).not.toContain('line=')
    expect(line).toContain('50%25 off%0Anext')
  })
})

// --- End to end: the real CLI on a real git repository ---
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli.ts')

// Spawned from the package root (where tsx resolves); the repository is passed as the path.
function cli(args: string[], repo: string, env: NodeJS.ProcessEnv = {}) {
  const r = spawnSync('node', ['--import', 'tsx', CLI, ...args.map((a) => (a === '.' ? repo : a))], {
    encoding: 'utf-8', env: { ...process.env, NO_COLOR: '1', GITHUB_ACTIONS: '', ...env },
  })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

describe('scan --diff (integration)', () => {
  let dir: string
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  const page = (body: string) =>
    `<!DOCTYPE html><html lang="en"><head><title>T</title></head><body><main><h1>Hi</h1>${body}</main></body></html>\n`

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'equall-ci-'))
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'test@equall.dev')
    git('config', 'user.name', 'Equall Test')
    git('config', 'commit.gpgsign', 'false')
    writeFileSync(join(dir, 'index.html'), page('<img src="old.png">'))
    git('add', '-A'); git('commit', '-q', '-m', 'base: legacy image without alt')
    git('switch', '-q', '-c', 'feature')
    writeFileSync(join(dir, 'index.html'), page('<img src="old.png"><a href="/next"></a>'))
    git('add', '-A'); git('commit', '-q', '-m', 'add an empty link (serious)')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('fails on the violation the change introduced, and says the legacy one is not blocking', () => {
    const r = cli(['scan', '.', '--diff', 'main', '--fail-on', 'serious'], dir)
    expect(r.code).toBe(1)
    expect(r.out).toContain('Introduced by this change')
    expect(r.out).toContain('link-name')
    expect(r.out).toContain('1 finding existed before this change. It does not block this check.')
  }, 60_000)

  it('passes when the threshold is above what the change introduced', () => {
    expect(cli(['scan', '.', '--diff', 'main', '--fail-on', 'critical'], dir).code).toBe(0)
  }, 60_000)

  it('emits annotations on GitHub Actions and reads the base from the pull request', () => {
    git('update-ref', 'refs/remotes/origin/main', 'main')
    const r = cli(['scan', '.', '--diff', '--fail-on', 'serious'], dir, { GITHUB_ACTIONS: 'true', GITHUB_BASE_REF: 'main' })
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/^::error file=index\.html,line=1,col=103,title=Equall/m)
    expect(r.out).not.toMatch(/^::.*old\.png/m)
  }, 60_000)

  it('exits 2 when the check cannot run', () => {
    expect(cli(['scan', '.', '--fail-on', 'serious'], dir).code).toBe(2)
    expect(cli(['scan', '.', '--diff', 'main', '--fail-on', 'blocker'], dir).code).toBe(2)
    expect(cli(['scan', '.', '--diff', 'no-such-branch'], dir).code).toBe(2)
    expect(cli(['scan', '.', '--diff'], dir, { GITHUB_BASE_REF: '' }).code).toBe(2)
  }, 120_000)

  it('writes the job summary when GitHub provides the file', () => {
    const summary = join(dir, '..', `summary-${Date.now()}.md`)
    cli(['scan', '.', '--diff', 'main', '--fail-on', 'serious'], dir, { GITHUB_STEP_SUMMARY: summary })
    expect(readFileSync(summary, 'utf-8')).toMatch(/### Equall: changes since main[\s\S]*\| blocking \| serious \|/)
    rmSync(summary, { force: true })
  }, 60_000)

  it('writes the diff result as JSON with --json, without annotations', () => {
    const r = cli(['scan', '.', '--diff', 'main', '--json'], dir, { GITHUB_ACTIONS: 'true' })
    const json = JSON.parse(r.out)
    expect(json.summary.new_count).toBe(1)
    expect(r.out).not.toContain('::error')
  }, 60_000)

  it('--json-out writes the diff result to a file and keeps the gate, annotations and summary', () => {
    // The Action needs both: the annotations on the PR and the result for a later upload step.
    const out = join(dir, 'result.json')
    const summary = join(dir, '..', `summary-out-${Date.now()}.md`)
    try {
      const r = cli(['scan', '.', '--diff', 'main', '--fail-on', 'serious', '--json-out', out], dir, { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary })
      expect(r.code).toBe(1)
      expect(r.out).toMatch(/^::error file=index\.html,line=1,col=103,title=Equall/m)
      expect(r.out).toContain('Introduced by this change')
      expect(readFileSync(summary, 'utf-8')).toMatch(/### Equall: changes since main/)
      const file = readFileSync(out, 'utf-8')
      expect(JSON.parse(file).summary.new_count).toBe(1)
      expect(JSON.parse(file).new_issues[0].scanner_rule_id).toBe('link-name')
      // The file is byte for byte what --json prints.
      expect(file).toBe(cli(['scan', '.', '--diff', 'main', '--json'], dir).out)
    } finally {
      rmSync(summary, { force: true })
    }
  }, 120_000)

  it('--json-out exits 2 when the file cannot be written', () => {
    const r = cli(['scan', '.', '--diff', 'main', '--json-out', join(dir, 'no-such-dir', 'r.json')], dir)
    expect(r.code).toBe(2)
    expect(r.err).toMatch(/could not write .*folder not found/)
  }, 60_000)
})

describe('scan --diff --working-tree (integration)', () => {
  let dir: string
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  const page = (body: string) =>
    `<!DOCTYPE html><html lang="en"><head><title>T</title></head><body><main><h1>Hi</h1>${body}</main></body></html>\n`

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'equall-ci-wt-'))
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'test@equall.dev')
    git('config', 'user.name', 'Equall Test')
    git('config', 'commit.gpgsign', 'false')
    writeFileSync(join(dir, 'index.html'), page('<img src="old.png">'))
    git('add', '-A'); git('commit', '-q', '-m', 'base: legacy image without alt')
    // Uncommitted: an empty link (serious) in a new, untracked page.
    writeFileSync(join(dir, 'next.html'), page('<a href="/next"></a>'))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('gates the uncommitted change', () => {
    const r = cli(['scan', '.', '--diff', 'main', '--working-tree', '--fail-on', 'serious'], dir)
    expect(r.code).toBe(1)
    expect(r.out).toContain('working tree')
    expect(r.out).toContain('next.html')
    expect(r.out).toContain('link-name')
  }, 60_000)

  it('marks the JSON result and leaves the committed-only result unchanged', () => {
    const wt = JSON.parse(cli(['scan', '.', '--diff', 'main', '--working-tree', '--json'], dir).out)
    expect(wt.working_tree).toBe(true)
    expect(wt.summary.new_count).toBe(1)
    const committed = JSON.parse(cli(['scan', '.', '--diff', 'main', '--json'], dir).out)
    expect('working_tree' in committed).toBe(false)
    expect(committed.summary.files_changed).toBe(0)
  }, 60_000)

  it('exits 2 when git cannot say which repository it reads', () => {
    const site = join(dir, 'site')
    git('init', '-q', '--bare', 'site')
    git('config', '--file', 'site/config', 'core.repositoryformatversion', '99')
    writeFileSync(join(site, 'index.html'), page('<img src="new.png">'))
    for (const form of [[], ['--working-tree']]) {
      const r = cli(['scan', site, '--diff', 'main', '--fail-on', 'minor', ...form], dir)
      expect(r.code, r.out).toBe(2)
      expect(r.err).toContain('git cannot read a repository in this folder')
    }
    rmSync(site, { recursive: true })
  }, 60_000)

  it('exits 2 when --working-tree comes without --diff', () => {
    const r = cli(['scan', '.', '--working-tree'], dir)
    expect(r.code).toBe(2)
    expect(r.err).toMatch(/--working-tree only applies with --diff/)
  }, 60_000)
})

describe('diff scan scope and blind spots', () => {
  let dir: string
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'equall-ci-scope-'))
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'test@equall.dev')
    git('config', 'user.name', 'Equall Test')
    git('config', 'commit.gpgsign', 'false')
    mkdirSync(join(dir, 'app')); mkdirSync(join(dir, 'other'))
    writeFileSync(join(dir, 'app', 'Ok.tsx'), 'export function Ok() { return (<main><h1>Hi</h1></main>) }\n')
    git('add', '-A'); git('commit', '-q', '-m', 'base')
    // A file jsx-a11y cannot parse, and a change outside the scanned directory.
    writeFileSync(join(dir, 'app', 'Broken.tsx'), 'export function Broken() {\n  return (\n    <div>\n      <img src="a.png">\n')
    writeFileSync(join(dir, 'other', 'page.html'), '<!doctype html><html lang="en"><head><title>t</title></head><body><main><img src="x.png"></main></body></html>\n')
    git('add', '-A'); git('commit', '-q', '-m', 'change')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('lists a changed file a scanner could not check', async () => {
    const r = await runDiffScan({ base: 'HEAD~1', cwd: join(dir, 'app') })
    expect(r.unchecked).toContainEqual({ scanner: 'eslint-jsx-a11y', file_path: 'app/Broken.tsx', reason: 'parse_error' })
    expect(r.summary.unchecked_count).toBeGreaterThan(0)
  }, 60_000)

  it('only looks at changes under the scanned directory, with paths from the repository root', async () => {
    const r = await runDiffScan({ base: 'HEAD~1', cwd: join(dir, 'app') })
    const touched = [...r.new_issues, ...r.new_review_only, ...r.new_advisory].map((i) => i.file_path)
    expect(touched.every((p) => p.startsWith('app/'))).toBe(true)
    expect(r.summary.files_changed).toBe(1)
  }, 60_000)
})
