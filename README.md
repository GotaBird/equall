# Equall

> **Open-source accessibility scoring for dev teams.**

Equall aggregates `axe-core`, `eslint-plugin-jsx-a11y`, `text-readability`, and more into a single WCAG score and a per-criterion verdict.

**One command. Real score. No config.**

```bash
npx equall-cli scan .
```

```
  ◆ EQUALL — Accessibility Score

  Summary
  1 file scanned  ·  4 WCAG violations  ·  0 best-practice recommendations
  ■ 2 critical   ▲ 2 serious   ● 0 moderate   ○ 0 minor

  …grouped WCAG violations, each with how-to-fix and its scanner source…

    72.25    WCAG 2.2 · score is a trend indicator
  4 A/AA failures among the 18 criteria automatically verified (37 not evaluated).

  WCAG 2.2 Support Summary — AA target · automated basis only
  ✓ Supports (automated) 14   ✕ Does not support 4   ○ Not evaluated 37
  Automated verdicts only — a full statement needs manual + assistive-tech testing. Run --verbose for the per-criterion table.
  What each verdict means → https://equallscan.com/docs/verdicts
```

## What is Equall?

Accessibility tools today usually fall into two camps: dev tools that show violations without context (axe, Lighthouse), and enterprise platforms that cost $75K+/year (Deque, Siteimprove). Nothing in between.

Equall sits in that gap. It wraps existing open-source scanners and adds what they're missing: a **per-criterion verdict** you can act on, and a **score** to track your trend over time.

- **Aggregator, not a reinventor** — wraps axe-core, eslint-plugin-jsx-a11y, readability, and more. We don't rewrite the rules; we unify and deduplicate their results.
- **Framework-aware** — scans HTML, JSX/TSX, Vue, Svelte, and **Astro**. axe-core reads them all; the jsx-a11y lint rules run on JSX, TSX and Astro only, so a click handler without keyboard support is not detected in HTML, Vue or Svelte. In Vue and Svelte, missing names, labels and text alternatives can be counted; most other findings, such as invalid ARIA, are listed for review.
- **Per-criterion verdicts** — for every WCAG success criterion of your target level: `Supports (automated)`, `Does not support`, or `Not evaluated`. `Supports (automated)` means that the automated checks ran and counted no failure. Findings to review can still exist on that criterion. It is not given when a file could not be checked for that criterion. It's the backbone of the report; the [verdict reference](https://equallscan.com/docs/verdicts) says exactly what each claims — and what it doesn't.
- **Score is a trend, not a grade** — a 0–100 number to watch move over time. It certifies nothing.
- **Speaks the legal standard** — `--standard wcag21` renders the WCAG 2.1 AA view cited by the EU Web Accessibility Directive / EN 301 549; `wcag22` is the default. Same scan, same score — only the criteria set changes.
- **Honest about coverage** — automation covers a subset; the rest is `Not evaluated` (needs a rendered check or manual review). Page-level rules (landmarks, skip link, `<html lang>`) are reported as "not verifiable on this scan" when you scan components or partials — not as false violations.
- **Separates what it cannot confirm** — on component code (JSX/TSX, Vue, Svelte, Astro), an axe-core finding that static analysis cannot confirm (the name comes from props, a spread or a sub-component) is listed for review, not counted in the score or the verdicts. `--show-review` lists them. Lint findings are never set aside this way: a WCAG lint finding is counted even when the content comes from props, so check it before you fix it, or silence it with a comment that gives the reason.
- **Built for CI** — `--diff` reports only what a change introduced and `--fail-on` gates on it, so existing debt never blocks a pull request.

## Install

```bash
npm install -g equall-cli   # or run on demand with: npx equall-cli scan .
```

## Usage

```bash
equall scan .                      # score the current directory (WCAG 2.2, Level AA)
equall scan . --standard wcag21    # WCAG 2.1 AA — the public-sector legal bar
equall scan . --level A            # target a different conformance level
equall scan . --verbose            # full per-criterion support table
equall scan . --all                # list everything: all criteria, occurrences and files
equall scan . --show-review        # also list findings static analysis can't confirm
equall scan . --json               # machine-readable output for CI / tooling
equall scan . --json-out r.json    # same JSON written to a file, terminal output kept
equall scan . --no-color           # plain text (also automatic when output is not a terminal)
equall scan . --min-score 90       # score gate: exit 1 if the score is below 90
equall --help                      # all commands and options
```

A successful scan always exits `0`. Pass `--min-score <n>` to fail when the score drops
below a threshold; it exits `2` when the score cannot be relied on, because no file could be
analysed, or a scanner failed or had no time to check any file. A path that does not exist, or is a file rather than a folder,
exits `2`.
On a repository with existing debt, prefer the diff gate below: it fails only on what a
change introduces. Criteria above your target level (e.g. AAA under the
default AA target) are advisory and never count against the score; best-practice
recommendations (no WCAG criterion) are reported but never count either.

## In CI: fail only on what a change introduces

```bash
equall scan . --diff origin/main --fail-on critical
```

`--diff <base>` scans the files a change touched, at the change and at its merge-base with
`<base>`, and reports only the violations the change introduced. Existing debt is listed,
never blocking. In a pull request on GitHub Actions, GitLab CI or Azure Pipelines, `--diff`
with no value reads the target branch. `--fail-on <severity>` (`critical`, `serious`,
`moderate`, `minor`) exits `1` when the change introduces a counted violation at that
severity or above; `critical` is a good start, `serious` is stricter. Findings static
analysis cannot confirm, and best practices, never block. Neither does a finding silenced by a
comment in the code (`equall-ignore`, `eslint-disable*`): the report lists it as silenced by
the change, with the comment's reason. A lint comment silences the linter only, so when
axe-core finds the same defect, its finding still counts and can block.

On GitHub Actions, each new finding is annotated on its file and line. GitHub shows a limited number of
annotations per step: the terminal and the job summary list every finding that is new or could be new.
The base branch must be in the clone: use `actions/checkout` with `fetch-depth: 0`.

`--json-out <file>` writes the diff result to a file for a later step (an upload, a report)
while keeping the terminal output, the annotations, the job summary and the exit code. The
file is what `--json` prints, at a path relative to the working directory (not to the
scanned path). An empty path, a missing folder or a file that cannot be written exits `2`;
the file is only written when the scan ran, so check the exit code before reading it. It
also works on a full scan.

### Before committing: check the working tree

```bash
equall scan . --diff main --working-tree
```

`--working-tree` compares `<base>` with the files on disk instead of the last commit:
modified and staged files are read as they are, untracked files count as added (files
`.gitignore` excludes are skipped), deleted files are ignored. The JSON result carries
`"working_tree": true`. `--fail-on` and the exit codes work the same way. Git filters set in your
configuration apply first, as in `git diff`: a change that a filter removes is not reported.

Exit codes: `0` no new violation at the threshold, `1` the change introduced one, `2` the check
could not run or be completed (invalid option, base not found, shallow clone, a scanner that
crashed on a file because of the change).

## Programmatic use

```typescript
import { runScan } from 'equall-cli'

const result = await runScan({
  path: './my-project',
  level: 'AA',
})

console.log('Score:', result.score)
console.log('Verdicts:', result.criterion_conformance)
```

`ScanResult` carries `criterion_conformance` (the per-criterion verdicts), `coverage`
(what was actually exercised), `summary`, `standard`, and `engine_version` / `score_model`
version stamps so results stay comparable across releases.

Each issue carries a stable `fingerprint` (it survives reformatting, so the same issue can be
tracked across commits). An issue static analysis cannot confirm has `review_only: true` and
a `review_reason`, and is never counted. An issue silenced by a comment in the code stays in
the report with `ignored: true` and is never counted either: `ignore_source` says which
comment (`equall-ignore`, `lint-directive` for `eslint-disable*`, `lint-config` for an inline
rule configuration such as `/* eslint jsx-a11y/alt-text: "off" */`), and `ignore_reason`
carries the text a lint directive gives after `--`. `summary.ignored_count` counts every
ignored issue and `summary.ignored_by_source` splits it by source. A merged issue lists the fingerprint it absorbed in
`merged_fingerprints`. The result also says what could not be checked: `unchecked` lists
`{ scanner, file_path, reason }` per file (`reason` is `parse_error`, `analysis_error`,
`read_error`, `language_skipped` or `limit_reached`; `read_error` means that the file was found but
could not be read), and `diagnostics` says it in plain
text (for the time limit, only how many files).
A file larger than 2 MB, or with more than 10,000 tags (2,000 for Astro), is not checked. Every `<`
followed by a letter in the source counts as a tag: comments, scripts and TypeScript generics too. No
new file is started after 10 minutes, counted over the whole scan, or over the whole diff in a diff
scan. `--no-limits`, or `limits: false`, checks everything. The findings of a file that was not
checked are missing from `issues`, so the score can go up without a fix. If you track findings from
one scan to the next, treat a missing finding as fixed only when `unchecked` has no entry with its
`file_path` and its `scanner` (any of its `scanners` for a merged finding). In a diff scan, when a
scanner could not fully read the base version of a file (a syntax error, a crash, a limit) but read the
new one, what it finds may be old. Unless another scanner can tell, it is not reported as new: the
terminal and the job summary list it as "could be new" with its rule and line, and the file is listed in
`unchecked` with the reason. If a comment silences such a finding, it is in no list, `new_ignored`
included: only its file is in `unchecked`. So when the base version has a
syntax error, a violation added in the same change to that file can pass `--fail-on`. When both
versions fail for the same reason, findings are still compared, and an old one can be reported as new.
What a limit left out never fails
`--fail-on`, so a long diff can pass with files that were not fully checked. It does not weigh on the
score either, so `--min-score` can pass when it would fail with `--no-limits`. Read `unchecked`.
`scanner_failures` names a scanner that could read none of the files it should have read, and
`summary.files_analysed` counts the files at least one scanner analysed: when it is 0, nothing
was checked and `score`, which keeps its value, says nothing about the code.

```typescript
import { scanBuffer, runDiffScan } from 'equall-cli'

// Scan code in memory, without touching the disk.
const one = await scanBuffer('<button></button>', 'Button.html')

// Only what a change introduced, against the merge-base with main.
const diff = await runDiffScan({ base: 'origin/main', cwd: './my-project' })
diff.new_issues      // counted violations the change introduced
diff.new_review_only // introduced, but static analysis cannot confirm them
diff.legacy_issues   // already there before the change, or not comparable (see unchecked)
diff.new_ignored     // silenced by a comment the change added, never counted
diff.unchecked       // changed files a scanner did not fully check
diff.unchecked_legacy // the ones it already could not check before the change
```

Disk scans also carry `routes` — the URL patterns the project's file-based routing defines
(Next.js App/Pages Router, Astro, plain `.html`), each as `{ pattern, file, framework,
dynamic }` with dynamic segments keeping their bracket syntax (`/products/[slug]`). The
field is tri-state: absent when detection was not attempted (in-memory input), `[]` when
the tree had no supported routing — both declared on `diagnostics`. Routes are inventory
metadata only and never affect the score, verdicts, or coverage.

## Documentation

Full guide — scanners, the scoring model, the verdict reference, ignoring issues, CI gates
and the API: **https://equallscan.com/docs**

## License

MIT © Kevin Delval
