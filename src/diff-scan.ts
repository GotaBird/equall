import { execFile } from 'node:child_process'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { equivalentPairs } from './rules/equivalence.js'
import { scanBuffer, foldOccurrences, isLintIgnored } from './scan.js'
import { getAvailableScanners } from './scanners/index.js'
import { fileTypeForPath, isDefaultExcluded } from './discover.js'
import { isBeyondTarget } from './scoring/score.js'
import { gitEnvironment } from './utils/git-env.js'
import { gitProgram } from './utils/git-path.js'
import { fileLimitText, OUT_OF_TIME_REASON, OVER_LIMIT_REASON, TIME_LIMIT_MS } from './utils/limits.js'
import { isInTree } from './utils/tree-files.js'
import type { EquallIssue, UncheckedFile, WcagLevel } from './types.js'

const execFileAsync = promisify(execFile)

// File types the engine can statically assess. A changed file outside this set is
// reported as "not-testable" — honest coverage, never silently dropped.
const SCANNABLE = new Set(['html', 'jsx', 'tsx', 'vue', 'svelte', 'astro'])

export interface DiffScanOptions {
  base: string                 // Git ref to diff against (UNTRUSTED → validated)
  head?: string                // Git ref for the new state (default 'HEAD')
  // Compare base with the working tree instead of a commit: modified and staged files are
  // read from disk, untracked files (not ignored) count as added. Cannot be combined with `head`.
  workingTree?: boolean
  cwd?: string                 // Repo root (default process.cwd())
  level?: WcagLevel            // WCAG target, forwarded to scanBuffer (default 'AA')
  disableScanners?: string[]   // Scanner names to skip, forwarded to scanBuffer
  // Leave out the files over the limits (default true), forwarded to scanBuffer. The time limit
  // covers the whole diff, both versions of every file.
  limits?: boolean
}

// Diff-aware result: only the new violations are surfaced. `legacy` is surfaced for honesty (it
// pre-existed the diff, so the agent is not asked to fix it). `not_testable` lists
// changed files we could not statically assess — never claim "clean" on blind spots.
export interface DiffScanResult {
  base: string                 // Resolved base commit SHA
  head: string                 // Resolved head commit SHA (with working_tree: the commit the tree is on)
  merge_base: string           // merge-base(base, head) — the three-dot anchor
  // Present (true) only when the head side was the working tree, not the `head` commit.
  working_tree?: true
  // Counted WCAG violations the diff introduced, within the target level: the ones a gate
  // acts on. Review-only, best-practice and above-target findings have their own lists.
  new_issues: EquallIssue[]
  new_review_only: EquallIssue[] // Introduced, but static analysis can't confirm them (review_only)
  new_advisory: EquallIssue[]    // Introduced best-practice or above-target findings (never counted)
  // Findings in changed files that already existed at base (any kind), or that could not be
  // compared because the base version could not be fully read: those files are in `unchecked` too.
  legacy_issues: EquallIssue[]
  // Ignored findings (a lint directive, an inline lint configuration, equall-ignore) the change
  // added: head ignored occurrences beyond the base ignored occurrences of the same fingerprint.
  // Either a comment was added on an existing finding, or a violation was added together with
  // its comment. Never counted and never in `new_issues`, so they never gate; listed so a
  // silenced finding does not read as fixed. Optional for older consumers; runDiffScan always
  // sets it ([] when none).
  new_ignored?: EquallIssue[]
  not_testable: string[]       // Changed files outside the scannable set
  excluded: string[]           // Changed files skipped like a full scan skips them (tests, stories, builds)
  // Changed files a scanner did not check at HEAD (a file it could not read, parse or analyse,
  // in a language it does not read, or left out by a limit). What it would have found is unknown,
  // so a passing gate can miss new findings there.
  // Also the files with findings whose base version could not be fully read: what the change added
  // is unknown.
  unchecked: UncheckedFile[]
  // Those of `unchecked` where the same scanner already failed on the base version of the file,
  // whether or not it read the new one: existing debt, so they never block. Optional for older
  // consumers; runDiffScan always sets it.
  unchecked_legacy?: UncheckedFile[]
  summary: {
    files_changed: number
    files_scanned: number
    new_count: number
    new_review_only_count: number
    new_advisory_count: number
    legacy_count: number
    new_ignored_count?: number         // always set by runDiffScan
    not_testable_count: number
    excluded_count: number
    unchecked_count: number            // entries of `unchecked`: one per scanner and file, not one per file
  }
}

// What the reports need and the result does not carry: the findings of `legacy_issues` that may be
// new, and the entries of `unchecked` that are about the base version only.
export interface DiffDating {
  undated: Set<EquallIssue>
  baseSide: Set<UncheckedFile>
}
export interface DatedDiff {
  result: DiffScanResult
  dating: DiffDating
}

// Reject refs that could inject git options or carry control characters. We never
// build a shell string (execFile + arg arrays), so the only real vectors are a
// leading '-' (parsed as an option) and control bytes. Existence is verified
// separately via rev-parse, so anything bogus fails there with a clear error.
function assertSafeRef(ref: string): void {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 256) {
    throw new Error(`Invalid git ref: ${JSON.stringify(ref)}`)
  }
  if (ref.startsWith('-')) {
    throw new Error(`Invalid git ref (leading dash): ${JSON.stringify(ref)}`)
  }
  if (/[\x00-\x1f\x7f]/.test(ref)) {
    throw new Error(`Invalid git ref (control character): ${JSON.stringify(ref)}`)
  }
}

// Same settings for every call: no pager, no file monitor, the commits as they were recorded, and
// only the environment git needs. Reading the working tree can update the index, so the hook of that
// event is turned off too, in the hooks folder and in the configuration.
// Filters (`filter.<name>.clean`) still apply to the working tree, as in any git command.
const GIT_SETTINGS = [
  '--no-pager', '--no-replace-objects', '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null', '-c', 'hook.post-index-change.enabled=false',
]

// Git's own output, whatever the user's configuration asks for.
const DIFF = [
  'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-relative',
  '--diff-algorithm=myers', '--indent-heuristic', '-O/dev/null',
]

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(gitProgram(), [...GIT_SETTINGS, ...args], {
    cwd,
    env: gitEnvironment(),
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  })
  return stdout
}

// The path git answers with, which can itself end in a space.
async function gitPath(cwd: string, what: string): Promise<string> {
  return (await git(cwd, ['rev-parse', what])).replace(/\r?\n$/, '')
}

// Only a repository with its own `.git` is read. Git also accepts a folder that is itself laid out
// as a repository, and would then compare something else than the project. Checked on what git
// answers, so it holds for every version of git, whatever its settings.
async function assertOwnRepository(cwd: string): Promise<void> {
  let gitDir: string
  try {
    gitDir = await gitPath(cwd, '--absolute-git-dir')
  } catch (error) {
    const reason = ((error as { stderr?: string }).stderr ?? '').split('\n')[0].trim()
    throw new Error(
      `git cannot read a repository in this folder${reason ? ` (${reason})` : ''}: nothing was compared. ` +
        'Git variables such as GIT_DIR or GIT_CONFIG_COUNT are not used: put settings such as safe.directory in a git configuration file.',
    )
  }
  // Compared as files, not as paths: letter case and links do not matter.
  const id = async (path: string) => {
    const { dev, ino } = await stat(path, { bigint: true })
    return `${dev}:${ino}`
  }
  const repository = await id(gitDir)
  let project: string | undefined // the nearest folder that has a .git
  for (let folder = await realpath(cwd); ; folder = dirname(folder)) {
    if (await id(folder) === repository) {
      throw new Error('The scanned folder is inside a git folder that has no .git of its own: nothing was compared.')
    }
    if (project === undefined && await lstat(join(folder, '.git')).then(() => true, () => false)) project = folder
    if (dirname(folder) === folder) break
  }
  // The configuration of a repository can name another folder as its files.
  let top: string
  try {
    top = await gitPath(cwd, '--show-toplevel')
  } catch {
    return // a repository without files of its own: only its commits can be compared
  }
  if (project === undefined || await id(project) !== await id(top).catch(() => null)) {
    throw new Error('The git configuration places the files of this repository in another folder: nothing was compared.')
  }
}

// Resolve a ref to a commit SHA, validating it exists. Throws on anything unsafe
// or unknown — the base ref is untrusted input.
async function resolveCommit(cwd: string, ref: string): Promise<string> {
  assertSafeRef(ref)
  try {
    const out = await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
    const sha = out.trim()
    if (!sha) throw new Error('empty')
    return sha
  } catch {
    throw new Error(
      `Cannot resolve git ref: ${ref}. In CI, fetch it first ` +
        '(for example actions/checkout with fetch-depth: 0, or git fetch origin <branch>).',
    )
  }
}

interface ChangedFile {
  status: string               // 'A' | 'M' | 'D' | 'T' | ...
  path: string
}

// List files changed between two commits, or between a commit and the working tree when
// `toSha` is null (rename detection off, so a move is a delete + add — moved code is
// intentionally treated as "new", not tracked).
async function changedFiles(cwd: string, fromSha: string, toSha: string | null): Promise<ChangedFile[]> {
  // The '.' pathspec limits the diff to the scanned directory (git resolves it against cwd);
  // paths stay relative to the repository root, as annotations need them.
  const range = toSha == null ? [fromSha] : [fromSha, toSha]
  const out = await git(cwd, [...DIFF, '--name-status', '-z', ...range, '--', '.'])
  const tokens = out.split('\0').filter((t) => t.length > 0)
  const files: ChangedFile[] = []
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    files.push({ status: tokens[i], path: tokens[i + 1] })
  }
  return files
}

const TOO_LARGE = Symbol('too large')

// Read a file's content at a given commit. Returns null when there is no text to read there (no
// such file, a submodule), and TOO_LARGE for a file over git()'s size limit. A file that is there
// and that git cannot read (a partial clone that cannot reach its remote) is an error: the
// comparison would be made without it.
async function showFile(cwd: string, sha: string, path: string): Promise<string | null | typeof TOO_LARGE> {
  try {
    return await git(cwd, ['show', `${sha}:${path}`])
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return TOO_LARGE
    const entry = await git(cwd, ['ls-tree', '--full-tree', '-z', sha, '--', path])
    if (!/^\d+ blob /.test(entry)) return null
    throw new Error(`git could not read ${path} at ${sha.slice(0, 12)}: nothing was compared.`)
  }
}

// Line ranges added at HEAD for one file, from a zero-context diff: `@@ -a,b +c,d @@` adds
// lines c..c+d-1 (d defaults to 1, d = 0 is a pure deletion). Null when git cannot say.
// `toSha` null compares with the working tree. Git's own format is asked for: a diff program set
// in the user's configuration would print something else.
async function addedLines(cwd: string, fromSha: string, toSha: string | null, path: string): Promise<Array<[number, number]> | null> {
  try {
    // `:(top,literal)` — the path is relative to the repository root (as name-status prints
    // it), whatever the working directory, and never read as a glob.
    const range = toSha == null ? [fromSha] : [fromSha, toSha]
    const out = await git(cwd, [...DIFF, '-U0', '--inter-hunk-context=0', '--no-color', '--text', ...range, '--', `:(top,literal)${path}`])
    const ranges: Array<[number, number]> = []
    for (const m of out.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(m[1])
      const count = m[2] === undefined ? 1 : Number(m[2])
      if (count > 0) ranges.push([start, start + count - 1])
    }
    return ranges
  } catch {
    return null
  }
}

const UNREAD = Symbol('unread')

// Where the head side of the diff comes from: a commit (default) or the working tree.
// Same contract for both: the changed files (paths relative to the repository root), the
// content of one of them on the head side (null when there is no text to scan, UNREAD when the
// file is there and cannot be read), and its added lines.
interface HeadSource {
  changed(mergeBase: string): Promise<ChangedFile[]>
  read(path: string): Promise<string | null | typeof UNREAD>
  added(mergeBase: string, path: string): Promise<Array<[number, number]> | null>
}

function commitHead(cwd: string, headSha: string): HeadSource {
  return {
    changed: (mergeBase) => changedFiles(cwd, mergeBase, headSha),
    read: async (path) => {
      const content = await showFile(cwd, headSha, path)
      return content === TOO_LARGE ? null : content
    },
    added: (mergeBase, path) => addedLines(cwd, mergeBase, headSha, path),
  }
}

// The working tree against the merge-base: `git diff <merge-base>` covers staged and unstaged
// edits and deletions; untracked files that .gitignore does not exclude are added files.
async function workingTreeHead(cwd: string): Promise<HeadSource> {
  const root = await gitPath(cwd, '--show-toplevel')
  return {
    changed: async (mergeBase) => {
      const tracked = await changedFiles(cwd, mergeBase, null)
      // --full-name: paths relative to the repository root, like the diff above.
      const out = await git(cwd, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z', '--', '.'])
      const untracked = out.split('\0').filter((p) => p.length > 0).map((path) => ({ status: 'A', path }))
      return [...tracked, ...untracked]
    },
    read: async (path) => {
      if (!(await isInTree(root, path))) return null // a link: what it points to is not this file
      let content: string
      try {
        content = await readFile(join(root, path), 'utf-8')
      } catch (error) {
        // A directory (submodule), or a file removed since the listing: nothing to scan.
        const gone = ['EISDIR', 'ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
        return gone ? null : UNREAD
      }
      // A NUL byte means binary content under a markup extension: not statically testable.
      return content.includes('\0') ? null : content
    },
    added: (mergeBase, path) => addedLines(cwd, mergeBase, null, path),
  }
}

const inRanges = (line: number | null, ranges: Array<[number, number]> | null): boolean =>
  line != null && ranges != null && ranges.some(([a, b]) => line >= a && line <= b)

// Split head occurrences into new / legacy by counting them per fingerprint. Set membership
// is not enough: a copy-pasted violation has the same fingerprint as the original, so N
// occurrences at head match the N at base and every extra one is new. Which of the identical
// occurrences is the new one is decided by the diff: an occurrence on an added line is
// preferred, so a copy pasted ABOVE the original is reported at the pasted line. When the
// extra cannot be tied to an added line, its line is cleared rather than pointing at a copy
// that did not change. The counts never depend on lines; only which occurrence is named does.
async function classifyByCount(
  headIssues: EquallIssue[],
  baseIssues: EquallIssue[],
  added: () => Promise<Array<[number, number]> | null>,
): Promise<{ isNew: Set<EquallIssue>; issues: EquallIssue[] }> {
  const baseCount = new Map<string, number>()
  for (const issue of baseIssues) {
    if (issue.fingerprint) baseCount.set(issue.fingerprint, (baseCount.get(issue.fingerprint) ?? 0) + 1)
  }
  const groups = new Map<string, EquallIssue[]>()
  for (const issue of headIssues) {
    if (!issue.fingerprint) continue
    const list = groups.get(issue.fingerprint)
    if (list) list.push(issue)
    else groups.set(issue.fingerprint, [issue])
  }

  const isNew = new Set<EquallIssue>()
  const replaced = new Map<EquallIssue, EquallIssue>()
  let ranges: Array<[number, number]> | null | undefined
  for (const issue of headIssues) if (!issue.fingerprint) isNew.add(issue)
  for (const [fp, group] of groups) {
    const base = baseCount.get(fp) ?? 0
    const extra = group.length - base
    if (extra <= 0) continue
    // Nothing at base: every occurrence is new and keeps its own line.
    if (base === 0) {
      for (const issue of group) isNew.add(issue)
      continue
    }
    ranges = ranges === undefined ? await added() : ranges
    const onAdded = group.filter((i) => inRanges(i.line, ranges ?? null))
    const rest = group.filter((i) => !onAdded.includes(i))
    // Same order as before when the diff does not help: the last occurrences are the new ones.
    const chosen = [...onAdded.slice(0, extra), ...rest.slice(rest.length - Math.max(0, extra - onAdded.length))]
    for (const issue of chosen) {
      if (issue.line != null && !inRanges(issue.line, ranges ?? null)) {
        replaced.set(issue, { ...issue, line: null, column: null })
      }
      isNew.add(issue)
    }
  }

  if (replaced.size === 0) return { isNew, issues: headIssues }
  const issues = headIssues.map((i) => replaced.get(i) ?? i)
  return { isNew: new Set([...isNew].map((i) => replaced.get(i) ?? i)), issues }
}

// Fold the classified occurrences the way a full scan does (cross-engine merge, then dedup),
// within the new and within the legacy findings separately. One added defect seen by two
// engines is reported once, even when the file already held copies of it (the merge only
// fires 1:1). Identical added copies fold into one new finding, as in a full scan.
//
// `unread` names the scanners that could not fully read the base version: an occurrence of theirs
// beyond the base count may be old. It is undated, unless its twin from a scanner that could date
// it is at the same place: it is then new, or old, like the twin. What stays undated is folded on
// its own, so it is never hidden behind an old finding: it is in `legacyIssues` and in `undated`.
function foldClassified(headIssues: EquallIssue[], isNew: Set<EquallIssue>, unread: Set<string>): { newIssues: EquallIssue[]; legacyIssues: EquallIssue[]; undated: EquallIssue[] } {
  const undated = new Set(headIssues.filter((i) => isNew.has(i) && unread.has(i.scanner)))
  const added = new Set(headIssues.filter((i) => isNew.has(i) && !undated.has(i)))
  if (undated.size > 0) {
    for (const pair of equivalentPairs(headIssues.filter((i) => !isLintIgnored(i)))) {
      const issue = pair.find((i) => undated.has(i))
      const twin = pair.find((i) => !undated.has(i))
      // Only the same position proves the same element: a pair is also made of two findings alone on
      // their line, and a wrong one would hide an added defect behind an old one.
      if (!issue || !twin || issue.line == null || issue.column == null || issue.line !== twin.line || issue.column !== twin.column) continue
      undated.delete(issue)
      if (added.has(twin)) added.add(issue)
    }
  }
  const undatedIssues = foldOccurrences(headIssues.filter((i) => undated.has(i)))
  return {
    newIssues: foldOccurrences(headIssues.filter((i) => added.has(i))),
    legacyIssues: [...foldOccurrences(headIssues.filter((i) => !added.has(i) && !undated.has(i))), ...undatedIssues],
    undated: undatedIssues,
  }
}

// Diff-aware "only-new" scan (T1.2): scan each changed scannable file on the head side (the
// HEAD commit, or the working tree with `workingTree`) and at
// the merge-base, then classify each HEAD violation against the base occurrences of the
// same fingerprint. Identity is the fingerprint (never the line), so a pure reformat keeps
// the same identity and produces zero false "new".
export async function runDiffScan(options: DiffScanOptions): Promise<DiffScanResult> {
  return (await diffScan(options)).result
}

// The same scan with what the reports need to explain it. Internal: not exported by the package.
export async function diffScan(options: DiffScanOptions): Promise<DatedDiff> {
  const cwd = options.cwd ?? process.cwd()
  const level = options.level ?? 'AA'

  if (options.workingTree && options.head !== undefined) {
    throw new Error('A head ref and the working tree cannot both be the head side of the diff.')
  }
  await assertOwnRepository(cwd)
  const baseSha = await resolveCommit(cwd, options.base)
  const headSha = await resolveCommit(cwd, options.head ?? 'HEAD')
  // A shallow clone has no common ancestor to find: say so instead of failing on git's error.
  let mergeBase: string
  try {
    mergeBase = (await git(cwd, ['merge-base', baseSha, headSha])).trim()
  } catch {
    throw new Error(
      `No common ancestor between ${options.base} and ${options.head ?? 'HEAD'}. ` +
        'The clone is probably shallow: fetch the full history (actions/checkout with fetch-depth: 0).',
    )
  }

  const head = options.workingTree ? await workingTreeHead(cwd) : commitHead(cwd, headSha)
  const changed = await head.changed(mergeBase)

  const newIssues: EquallIssue[] = []
  const newReviewOnly: EquallIssue[] = []
  const newAdvisory: EquallIssue[] = []
  const legacyIssues: EquallIssue[] = []
  const newIgnored: EquallIssue[] = []
  const notTestable: string[] = []
  const excluded: string[] = []
  const unchecked: UncheckedFile[] = []
  const uncheckedLegacy: UncheckedFile[] = []
  const undated = new Set<EquallIssue>()
  const baseSide = new Set<UncheckedFile>()
  let filesScanned = 0

  // Compare occurrence by occurrence, then fold the classified head issues (foldClassified).
  const disableScanners = options.disableScanners ?? []
  const scanOptions = { level, disableScanners, keepOccurrences: true, limits: options.limits }
  const deadline = options.limits === false ? Infinity : performance.now() + TIME_LIMIT_MS
  const timeLeft = () => Math.max(0, deadline - performance.now())
  const scan = (content: string, path: string) => scanBuffer(content, path, { ...scanOptions, ...(options.limits === false ? {} : { timeLimitMs: timeLeft() }) })
  const notRead = async (path: string, reason: UncheckedFile['reason']): Promise<UncheckedFile[]> => {
    const type = fileTypeForPath(path)
    return (await getAvailableScanners())
      .filter((scanner) => scanner.fileTypes.includes(type) && !disableScanners.includes(scanner.name))
      .map((scanner) => ({ scanner: scanner.name, file_path: path, reason }))
  }
  const active = (issues: EquallIssue[]) => issues.filter((i) => !i.ignored)
  const ignoredOnly = (issues: EquallIssue[]) => issues.filter((i) => i.ignored)

  // Sequential on purpose: keeps memory flat and the output order stable.
  for (const file of changed) {
    if (file.status === 'D') continue // gone at HEAD — nothing to assess

    // Same default excludes as a full scan: a test or story file is not product code.
    if (isDefaultExcluded(file.path)) {
      excluded.push(file.path)
      continue
    }

    if (!SCANNABLE.has(fileTypeForPath(file.path))) {
      notTestable.push(file.path)
      continue
    }

    const headContent = await head.read(file.path)
    if (headContent === UNREAD) {
      unchecked.push(...await notRead(file.path, 'read_error'))
      continue
    }
    if (headContent == null) {
      // Present in the name-status diff but unreadable at HEAD (e.g. submodule) — be honest.
      notTestable.push(file.path)
      continue
    }
    if (timeLeft() === 0) {
      unchecked.push(...await notRead(file.path, OUT_OF_TIME_REASON))
      continue
    }

    const headResult = await scan(headContent, file.path)
    const headIssues = active(headResult.issues)
    const headIgnored = ignoredOnly(headResult.issues)
    unchecked.push(...(headResult.unchecked ?? []))

    // Whole-file scope: the base version of the SAME path is the reference set.
    const baseContent = file.status === 'A' ? null : await showFile(cwd, mergeBase, file.path)
    const baseResult = baseContent == null || baseContent === TOO_LARGE ? null : await scan(baseContent, file.path)
    const baseAll = baseResult?.issues ?? []
    const baseUnchecked = baseContent === TOO_LARGE
      ? await notRead(file.path, options.limits === false ? 'read_error' : OVER_LIMIT_REASON)
      : baseResult?.unchecked ?? []
    // A base version over a size limit is existing debt; one the time ran out on says nothing.
    const baseOverLimit = baseContent === TOO_LARGE || (baseContent != null && fileLimitText(baseContent, fileTypeForPath(file.path)) !== null)
    uncheckedLegacy.push(...(headResult.unchecked ?? []).filter((u) => (u.reason !== OVER_LIMIT_REASON || baseOverLimit)
      && baseUnchecked.some((b) => b.scanner === u.scanner && b.reason === u.reason)))
    const baseIssues = active(baseAll)

    // What a scanner finds in the new version may have been in a base version it could not fully
    // read, so it is not called new. One that failed for the same reason on both versions read
    // them the same way: its findings are compared as usual.
    const baseOnly = baseUnchecked.filter((b) => !headResult.unchecked?.some((u) => u.scanner === b.scanner && u.reason === b.reason))
    const unread = new Set(baseOnly.map((b) => b.scanner))

    const { isNew, issues } = await classifyByCount(headIssues, baseIssues, () => head.added(mergeBase, file.path))
    const classified = foldClassified(issues, isNew, unread)
    legacyIssues.push(...classified.legacyIssues)
    for (const issue of classified.undated) undated.add(issue)
    for (const issue of classified.newIssues) {
      if (issue.review_only) newReviewOnly.push(issue)
      else if (issue.wcag_criteria.length === 0 || isBeyondTarget(issue, level)) newAdvisory.push(issue)
      else newIssues.push(issue)
    }

    // Ignored occurrences are classified the same way, against the base's ignored ones: a
    // comment that was already there adds nothing, a comment the change added is listed.
    const ignored = await classifyByCount(headIgnored, ignoredOnly(baseAll), () => head.added(mergeBase, file.path))
    const classifiedIgnored = foldClassified(ignored.issues, ignored.isNew, unread)
    newIgnored.push(...classifiedIgnored.newIssues)

    // The file is listed for each scanner that left a finding undated. An entry already in the
    // base version is existing debt; a limit is not a failure, so it is not in `unchecked_legacy`.
    const undecided = new Set([...classified.undated, ...classifiedIgnored.undated].flatMap((i) => i.scanners ?? [i.scanner]))
    for (const entry of baseOnly.filter((b) => undecided.has(b.scanner))) {
      unchecked.push(entry)
      baseSide.add(entry)
      if (entry.reason !== OVER_LIMIT_REASON) uncheckedLegacy.push(entry)
    }
    const leftOut = headResult.summary.files_analysed === 0 && headResult.unchecked?.some((u) => u.reason === OVER_LIMIT_REASON)
    if (!leftOut) filesScanned++
  }

  const result: DiffScanResult = {
    base: baseSha,
    head: headSha,
    merge_base: mergeBase,
    ...(options.workingTree ? { working_tree: true as const } : {}),
    new_issues: newIssues,
    new_review_only: newReviewOnly,
    new_advisory: newAdvisory,
    legacy_issues: legacyIssues,
    new_ignored: newIgnored,
    not_testable: notTestable,
    excluded,
    unchecked,
    unchecked_legacy: uncheckedLegacy,
    summary: {
      files_changed: changed.length,
      files_scanned: filesScanned,
      new_count: newIssues.length,
      new_review_only_count: newReviewOnly.length,
      new_advisory_count: newAdvisory.length,
      legacy_count: legacyIssues.length,
      new_ignored_count: newIgnored.length,
      not_testable_count: notTestable.length,
      excluded_count: excluded.length,
      unchecked_count: unchecked.length,
    },
  }
  return { result, dating: { undated, baseSide } }
}

// `unchecked` has one entry per scanner and file: count each file once.
export function countUncheckedFiles(result: DiffScanResult): number {
  return new Set((result.unchecked ?? []).map((u) => u.file_path)).size
}

// Always-formulated diff guardrail (T1.3): a single line that never claims "clean/done",
// even at zero new — it always names the legacy debt, the untested files, and the next step.
// Findings introduced but not counted (review-only, advisory) are named only when present.
export function formatDiffGuardrail(result: DiffScanResult): string {
  const { new_count, new_review_only_count = 0, new_advisory_count = 0, new_ignored_count = 0, legacy_count, not_testable_count } = result.summary
  const uncheckedFiles = countUncheckedFiles(result)
  const uncounted = [
    new_review_only_count > 0 ? `${new_review_only_count} new to review` : '',
    new_advisory_count > 0 ? `${new_advisory_count} new advisory` : '',
    new_ignored_count > 0 ? `${new_ignored_count} newly silenced` : '',
  ].filter(Boolean)
  const blind = uncheckedFiles > 0 ? [`${uncheckedFiles} not checked`] : []
  return [`${new_count} new`, ...uncounted, `${legacy_count} legacy`, ...blind, `${not_testable_count} not statically testable`].join(' · ') + ' → run the rendered check'
}
