#!/usr/bin/env node

import { resolve, basename, dirname } from 'node:path'
import { appendFileSync, existsSync, statSync, writeFileSync } from 'node:fs'
import { Command } from 'commander'
import ora from 'ora'
import { runScan } from './scan.js'
import { printResult, printJson } from './output/terminal.js'
import { BOLD, GRAY, RESET, GREEN, YELLOW, setColorEnabled, shouldUseColor } from './output/color.js'
import { findIgnores, removeIgnore, clearAllIgnores, addIgnore, addIgnoreFile, checkLineIgnore } from './ignores.js'
import { computeExitCode, incompleteScanReason } from './exit-code.js'
import { diffScan } from './diff-scan.js'
import { printable, printableText } from './output/printable.js'
import { printDiffResult } from './output/diff.js'
import { SEVERITIES, isSeverity, resolveBaseRef, computeDiffExitCode, formatAnnotations, formatStepSummary } from './ci/diff-gate.js'
import { ENGINE_VERSION } from './engine-version.js'
import type { ScanResult, Severity, WcagLevel, WcagStandard } from './types.js'

// Exit once everything written so far has reached its reader. Writes to a pipe are asynchronous:
// `process.exit` alone drops what is still waiting, so a long `--json` report would be cut.
function finish(code: number): Promise<never> {
  return new Promise(() => {
    process.stdout.write('', () => process.stderr.write('', () => process.exit(code)))
  })
}

// The reader may stop early (`| head`): that is its choice, not an error of the scan.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') throw error
})

const program = new Command()

program
  .name('equall')
  // A usage error (unknown option, missing value) exits 2, like every check that could not run.
  .exitOverride((error) => process.exit(error.exitCode === 0 ? 0 : 2))
  .description('WCAG accessibility scanner for HTML, JSX, TSX, Vue, Svelte & Astro files')
  .version(ENGINE_VERSION)

program
  .command('scan')
  .description('Scan a project for accessibility issues')
  .argument('[path]', 'Path to project root', '.')
  .option('-l, --level <level>', 'WCAG conformance target: A, AA, or AAA', 'AA')
  .option('--standard <standard>', 'WCAG version to evaluate against: wcag22 (default) or wcag21 (the public-sector legal bar, WAD/EN 301 549)', 'wcag22')
  .option('--include <patterns...>', 'Glob patterns to include')
  .option('--exclude <patterns...>', 'Glob patterns to exclude')
  .option('--json', 'Output results as JSON')
  .option('--json-out <file>', 'Also write the JSON report to <file>, keeping the terminal output')
  .option('-i, --show-ignored', 'Show ignored issues in output')
  .option('-v, --verbose', 'Expand the full per-criterion support table + all occurrences for best-practice issues')
  .option('-a, --all', 'List everything: all WCAG criteria, all occurrences and all affected files (default: top 8 criteria, 2 of each)')
  .option('-m, --show-manual', 'List WCAG criteria that require manual review')
  .option('--show-review', "List findings static analysis can't confirm (not counted; hidden by default, always in --json)")
  .option('--no-color', 'Disable colored output (also off when NO_COLOR is set or output is not a terminal; FORCE_COLOR forces it on)')
  .option('--no-readability', 'Disable readability (Flesch-Kincaid) scanner — English-only, experimental')
  .option('--no-limits', 'Also check the files over the size limits (2 MB, 10,000 tags, 2,000 for Astro), with no time limit. Can be very slow')
  .option('--min-score <n>', 'CI gate: exit 1 if the score is below <n> (0-100). Omit to always exit 0 on a successful scan. The score covers only the files that were checked (see --no-limits)')
  .option('--diff [base]', 'Report only what changed since <base> (a git ref). With no value, the pull request target branch is read from GitHub Actions, GitLab CI or Azure Pipelines')
  .option('--fail-on <severity>', 'With --diff: exit 1 if the change introduces a violation at <severity> or above (critical, serious, moderate, minor)')
  .option('--working-tree', 'With --diff: compare <base> with the working tree (modified, staged and untracked files) instead of the last commit')
  .addHelpText('after', `
Examples:
  equall scan .                        Scan current directory (Level AA)
  equall scan ./public --level A       Scan HTML files, Level A only
  equall scan . --json > report.json   Export JSON report
  equall scan . --diff --fail-on critical --json-out result.json
                                       Gate the pull request and save the diff result
  equall scan . --show-manual          List criteria needing manual review
  equall scan . --include "src/**"     Scan only src/ folder
  equall scan . --no-readability       Skip reading-grade (Flesch-Kincaid) checks
  equall scan . --diff origin/main --fail-on serious
                                       CI: fail only on violations the change introduces
  equall scan . --diff main --working-tree
                                       Check uncommitted changes before committing

Supported files: .html .htm .jsx .tsx .vue .svelte .astro
`)
  .action(async (path: string, opts: { level: string; standard?: string; include?: string[]; exclude?: string[]; json?: boolean; jsonOut?: string; showIgnored?: boolean; verbose?: boolean; all?: boolean; showManual?: boolean; showReview?: boolean; limits?: boolean; readability?: boolean; color?: boolean; minScore?: string; diff?: string | true; failOn?: string; workingTree?: boolean }) => {
    const level = opts.level.toUpperCase() as WcagLevel
    if (!['A', 'AA', 'AAA'].includes(level)) {
      console.error(`Invalid level "${opts.level}". Use A, AA, or AAA.`)
      process.exit(2)
    }

    const standard = (opts.standard ?? 'wcag22').toLowerCase() as WcagStandard
    if (!['wcag22', 'wcag21'].includes(standard)) {
      console.error(`Invalid standard "${opts.standard}". Use wcag22 or wcag21.`)
      process.exit(2)
    }

    let minScore: number | null = null
    if (opts.minScore !== undefined) {
      // An empty value (an unset CI variable) must not read as 0, which no score is below.
      minScore = opts.minScore.trim() === '' ? NaN : Number(opts.minScore)
      if (!Number.isFinite(minScore) || minScore < 0 || minScore > 100) {
        console.error(`Invalid --min-score "${opts.minScore}". Use a number between 0 and 100.`)
        process.exit(2)
      }
    }

    if (opts.jsonOut !== undefined) checkJsonOutPath(opts.jsonOut)

    // A path that does not exist cannot be scanned: say so and exit 2 (cannot run), so a typo
    // in a CI step fails instead of passing on "No scannable files found". A file is not a
    // project root either; name it instead of failing deeper with a generic error.
    if (!existsSync(resolve(path))) {
      console.error(`\n  Error: path not found: ${path}\n`)
      process.exit(2)
    }
    if (!statSync(resolve(path)).isDirectory()) {
      console.error(`\n  Error: not a directory: ${path} (pass the project folder, e.g. "." or "dist/")\n`)
      process.exit(2)
    }

    if (opts.diff !== undefined || opts.failOn !== undefined || opts.workingTree) {
      await runDiffCommand(path, level, opts)
      return
    }

    const displayName = basename(resolve(path))

    const spinner = opts.json
      ? null
      : ora({ text: `Scanning ${displayName}`, indent: 2 }).start()

    try {
      const result = await runScan({
        path,
        level,
        standard,
        include: opts.include,
        exclude: opts.exclude,
        disableScanners: opts.readability === false ? ['readability'] : [],
        limits: opts.limits,
      })

      spinner?.stop()

      // Surface the engine's non-fatal scan warnings on stderr (the engine no longer writes to
      // stderr itself; they also travel on result.diagnostics for --json / programmatic consumers).
      for (const d of result.diagnostics ?? []) console.warn(`  ${printableText(d)}`)

      if (result.summary.files_scanned === 0) {
        if (opts.json) {
          printJson(result)
          console.error(`✓ JSON report written (${result.issues.length} issues)`)
        } else {
          console.log('\n  No scannable files found (.html, .htm, .jsx, .tsx, .vue, .svelte, .astro)')
          console.log('  Check the path or use --include to specify patterns.\n')
        }
        if (opts.jsonOut !== undefined) await writeJsonOut(opts.jsonOut, result)
        await exitWithGate(result, minScore)
      }

      if (opts.json) {
        printJson(result)
        console.error(`✓ JSON report written (${result.issues.length} issues)`)
      } else {
        printResult(result, { showIgnored: opts.showIgnored, verbose: opts.verbose, all: opts.all, showManual: opts.showManual, showReview: opts.showReview, targetLevel: level, standard, color: shouldUseColor({ flag: opts.color }) })
      }
      if (opts.jsonOut !== undefined) await writeJsonOut(opts.jsonOut, result)

      // A scan that ran successfully exits 0. The score gate is opt-in (--min-score)
      // so interactive runs never look like a failure and CI can choose its threshold.
      await exitWithGate(result, minScore)
    } catch (error) {
      spinner?.stop()
      const msg = error instanceof Error ? error.message : String(error)
      console.error(`\n  Error: ${printableText(msg)}\n`)
      process.exit(2)
    }
  })

program
  .command('ignore')
  .description('Add, list, or remove equall-ignore comments')
  .argument('[target]', 'File:line to ignore (e.g. src/Modal.tsx:89)')
  .argument('[rule-id]', 'Optional rule ID (e.g. jsx-a11y/alt-text)')
  .option('-p, --path <path>', 'Path to project root', '.')
  .option('--remove <target>', 'Remove ignore at file:line or all ignores in a file')
  .option('--clear', 'Remove all equall-ignore comments from the project')
  .option('--list', 'List all equall-ignore comments')
  .action(async (target: string | undefined, ruleId: string | undefined, opts: { path: string; remove?: string; clear?: boolean; list?: boolean }) => {
    setColorEnabled(shouldUseColor())
    const rootPath = resolve(opts.path)

    if (opts.clear) {
      const removed = await clearAllIgnores(rootPath)
      if (removed.length === 0) {
        console.log('\n  No equall-ignore comments found.\n')
      } else {
        console.log(`\n  ${GREEN}Removed ${removed.length} ignore comment${removed.length > 1 ? 's' : ''}${RESET}\n`)
      }
      return
    }

    if (opts.remove) {
      const { removed, notFound } = printable(await removeIgnore(rootPath, opts.remove))
      if (notFound) {
        console.error(`\n  No equall-ignore found at ${opts.remove}\n`)
        process.exit(1)
      }
      for (const entry of removed) {
        const location = entry.type === 'file' ? '' : `:${entry.line}`
        console.log(`  ${GREEN}Removed${RESET} ${entry.file_path}${location}  ${GRAY}${entry.raw}${RESET}`)
      }
      console.log()
      return
    }

    // Add an ignore
    if (target && target.includes(':')) {
      // Line-level comments do not apply to axe-core findings: refuse instead of adding a
      // comment that silently does nothing, and say how to skip them.
      const coverage = await checkLineIgnore(rootPath, target, ruleId)
      const targetFile = target.slice(0, target.lastIndexOf(':'))
      if (coverage && coverage.axeRules.length > 0 && coverage.otherCount === 0) {
        console.error(`\n  ${YELLOW}Not added.${RESET} The findings at ${target} come from axe-core (${coverage.axeRules.join(', ')}),`)
        console.error(`  and line-level ignore comments do not apply to axe-core findings yet.`)
        console.error(`  ${GRAY}To skip them, ignore the whole file:${RESET} equall ignore ${targetFile}\n`)
        process.exit(1)
      }
      const result = await addIgnore(rootPath, target, ruleId)
      if (!result) {
        console.error(`\n  Could not add ignore at ${target}. Check that the file and line exist.\n`)
        process.exit(1)
      }
      console.log(`\n  ${GREEN}Added${RESET} ${result.file}:${result.line}`)
      console.log(`  ${GRAY}${result.comment.trim()}${RESET}`)
      if (coverage && coverage.axeRules.length > 0) {
        console.log(`  ${YELLOW}Note:${RESET} it does not cover the axe-core findings on that line (${coverage.axeRules.join(', ')}).`)
        console.log(`  ${GRAY}Line-level ignore comments do not apply to axe-core findings yet; ignore the whole file to skip them.${RESET}`)
      }
      console.log()
      return
    }

    // Target looks like a file path without :line — add equall-ignore-file
    const isDirectory = target && existsSync(resolve(rootPath, target)) && statSync(resolve(rootPath, target)).isDirectory()
    if (target && !isDirectory && (target.includes('/') || target.match(/\.\w+$/))) {
      const result = await addIgnoreFile(rootPath, target)
      if (!result) {
        console.error(`\n  Could not ignore ${target}. File not found or already ignored.\n`)
        process.exit(1)
      }
      console.log(`\n  ${GREEN}Added${RESET} ${result.file}`)
      console.log(`  ${GRAY}${result.comment}${RESET}\n`)
      return
    }

    // List all ignores (default, or --list, or bare path)
    const listPath = target ? resolve(target) : rootPath
    const ignores = printable(await findIgnores(listPath))
    if (ignores.length === 0) {
      console.log('\n  No equall-ignore comments found.\n')
      return
    }

    console.log(`\n  ${BOLD}${ignores.length} ignore${ignores.length > 1 ? 's' : ''}${RESET}\n`)
    for (const entry of ignores) {
      const location = `:${entry.line}`
      const type = entry.type === 'file'
        ? `${YELLOW}equall-ignore-file${RESET}`
        : `equall-ignore-next-line`
      const rule = entry.rule_id ? `  ${GRAY}${entry.rule_id}${RESET}` : `  ${GRAY}(all rules)${RESET}`
      console.log(`  ${entry.file_path}${location}${' '.repeat(Math.max(1, 40 - entry.file_path.length - location.length))}${type}${rule}`)
    }
    console.log()
  })

// `--json-out <file>`: the report --json would print, written to a file as given (relative to
// the working directory, not to the scanned path) while the terminal output, annotations,
// job summary and exit code stay as they are. A write failure exits 2: the step asked for
// the file, so a missing file must not look like a passed check. The path is checked before
// the scan runs, so an empty value (an unset CI input) or a typo in the folder fails at once
// instead of after a full scan.
function checkJsonOutPath(file: string): void {
  if (file.trim() === '') {
    console.error('\n  Error: --json-out expects a file path.\n')
    process.exit(2)
  }
  const dir = dirname(resolve(file))
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error(`\n  Error: could not write ${file}: folder not found (${dir})\n`)
    process.exit(2)
  }
}

async function writeJsonOut(file: string, data: unknown): Promise<void> {
  try {
    writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.error(`\n  Error: could not write ${file}: ${msg}\n`)
    await finish(2)
  }
}

// Apply the score gate, and say why when it could not be applied (exit 2).
function exitWithGate(result: ScanResult, minScore: number | null): Promise<never> {
  const code = computeExitCode(result, minScore)
  if (code === 2) console.error(`\n  Error: --min-score could not be checked: ${incompleteScanReason(result)}\n`)
  return finish(code)
}

// `scan --diff`: report only what a change introduced, and gate on it with --fail-on.
// Exit codes: 0 = no new violation at the threshold (or report only), 1 = the change
// introduced one, 2 = the check could not run (bad option, missing base, shallow clone).
async function runDiffCommand(
  path: string,
  level: WcagLevel,
  opts: { json?: boolean; jsonOut?: string; color?: boolean; minScore?: string; diff?: string | true; failOn?: string; readability?: boolean; workingTree?: boolean; limits?: boolean },
): Promise<void> {
  const fail = (message: string): never => {
    console.error(`\n  Error: ${printableText(message)}\n`)
    process.exit(2)
  }
  if (opts.diff === undefined && opts.workingTree) fail('--working-tree only applies with --diff (it sets the head side of the comparison).')
  if (opts.diff === undefined) fail('--fail-on only applies with --diff (it gates what a change introduces).')
  if (opts.minScore !== undefined) fail('--min-score does not apply with --diff: use --fail-on <severity>.')
  let failOn: Severity | null = null
  if (opts.failOn !== undefined) {
    const value = opts.failOn.toLowerCase()
    if (!isSeverity(value)) fail(`Invalid --fail-on "${opts.failOn}". Use ${SEVERITIES.join(', ')}.`)
    failOn = value as Severity
  }

  let base = ''
  try {
    base = resolveBaseRef(opts.diff as string | true)
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }

  const scope = opts.workingTree ? ' (working tree)' : ''
  const spinner = opts.json ? null : ora({ text: `Scanning changes since ${base}${scope}`, indent: 2 }).start()
  try {
    const { result, dating } = await diffScan({ base, cwd: resolve(path), level, disableScanners: opts.readability === false ? ['readability'] : [], limits: opts.limits, ...(opts.workingTree ? { workingTree: true } : {}) })
    spinner?.stop()
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2))
    } else {
      printDiffResult(result, { base, failOn, color: shouldUseColor({ flag: opts.color }) }, dating)
      // Annotations are read from stdout by the Actions runner; never mixed into --json.
      if (process.env.GITHUB_ACTIONS === 'true') for (const line of formatAnnotations(result, failOn, dating)) console.log(line)
    }
    // The job summary lists every finding (annotations are capped per step). Best effort: a
    // summary that cannot be written never changes the check's result.
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatStepSummary(result, base, failOn, dating) + '\n')
      } catch {
        // ignore
      }
    }
    // The file is for a later step (an upload, a report): the same JSON --json prints, written
    // next to the normal output instead of replacing it. After the summary, so a write failure
    // (exit 2) still leaves the reviewer the summary to read. Never a silent pass.
    if (opts.jsonOut !== undefined) await writeJsonOut(opts.jsonOut, result)
    await finish(computeDiffExitCode(result, failOn))
  } catch (error) {
    spinner?.stop()
    fail(error instanceof Error ? error.message : String(error))
  }
}

program.parse()
