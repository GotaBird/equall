# Changelog

All notable changes to Equall CLI are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.6.1] - 2027-01-02

Very large files are now left out of a scan by default, and the report names them. `--diff` no longer
calls a finding new when it could not read the earlier version of the file. The formula of the score
is the same (`score_model` stays 3), and findings keep their fingerprints.

**Before upgrading**

- **Files over a limit are no longer checked.** A file is left out when it is larger than 2 MB, or has
  more than 10,000 tags (2,000 for Astro). No new file is started after 10 minutes. This can concern
  generated pages and components, and large exported HTML files. To check everything, as 0.6.0 does,
  add `--no-limits`, or `limits: false` in the API.
- **To see if a file was left out**, look for the line that starts with `[limits]` in the output, such
  as `[limits] Big.tsx was not checked: it has more than 10000 tags`. The report also says next to the
  score how many files a limit left out. In the JSON result, these files are in `unchecked` with the
  reason `limit_reached`.
- **The score can go up without a fix**, because the findings of a file that was left out are missing.
  If you track findings from one scan to the next, treat a missing finding as fixed only when
  `unchecked` has no entry for its file and its scanner.
- **A `--diff` job that passes git settings through variables can now exit `2`.** This concerns
  `GIT_DIR`, and `safe.directory` set with `GIT_CONFIG_COUNT` or `GIT_CONFIG_GLOBAL`. Put the setting in
  a git configuration file instead, for example with `git config --global`.
- **A `^0.6.0` range includes this version.** So does `npx equall-cli` without a version. To choose
  when to upgrade, name a version, as in `npx equall-cli@0.6.0`.

### Changed

- **A very large file no longer holds up the whole scan.** The limits are 2 MB and 10,000 tags per file
  (2,000 tags for Astro), and 10 minutes per scan. Every `<` followed by a letter counts as a tag, in
  comments, scripts and TypeScript generics too. Files left out are listed in `unchecked` with a new
  reason, `limit_reached`, so no criterion reads `Supports (automated)` because of them. When the time
  limit is reached, `diagnostics` says how many files were not fully checked, and `unchecked` names
  them. `--no-limits`, or `limits: false` in the API, lifts all the limits. `timeLimitMs`, in `runScan`
  and `scanBuffer`, sets another time limit.
- **`--min-score` can pass when a file is left out by a limit.** The score covers only what was checked,
  so it can be higher than with `--no-limits`. The report says so next to the score. When no file at
  all could be checked, `--min-score` exits `2`.
- **The same limits apply to `--diff`, and the 10 minutes cover the whole diff.** What a limit left
  out never fails `--fail-on`, so a long diff can pass with files that were not fully checked: they
  are listed in `unchecked`. When only the earlier version of a file was left out, its findings are
  not reported as new, and the report says that it could not tell whether they were.
- **The `--diff` report is clearer about what it does not block.** The terminal and the GitHub job
  summary count the findings that existed before the change apart from those whose age is unknown, in
  the same words. For a file that was not fully checked, they say whether findings may have been missed
  or could not be compared. Scripts that match the old sentences need an update.

### Fixed

- **`--diff` no longer reports old findings as new when only the earlier version of a file could not be
  read.** This happened, for example, when a change fixed a syntax error, and it could fail
  `--fail-on`. When Equall cannot tell whether a finding is new, the report now says so and names its
  rule and line, the file is listed in `unchecked`, and the finding does not block. So when the earlier
  version has a syntax error, a violation added in the same change to that file can pass `--fail-on`.
  When both versions fail for the same reason, findings are still compared, and an old one can be
  reported as new. `unchecked_legacy` now also lists a file where the scanner failed on the earlier
  version only, when that scanner reports a finding of unknown age in the new version (except for
  `limit_reached`).
- **A scanner that failed on every file no longer leaves a criterion marked as supported.** When two
  scanners cover a criterion and one of them could read none of its files, the criterion now reads
  `Not evaluated`, as it already did when that scanner missed only some files. Fewer criteria can read
  `Supports (automated)`, and `summary.criteria_tested` can be shorter. The score,
  `conformance_level`, findings and their fingerprints do not change.
- **`--diff` always reads the repository of the scanned folder.** Git variables set by a shell, a hook
  or a CI job, and the diff settings of the user, no longer change what is compared. When git reads
  another folder, or cannot read a changed file, the command exits `2` instead of comparing less.
- **Git settings passed only through variables are no longer read by `--diff`.** A CI job that sets
  `safe.directory` with `GIT_CONFIG_COUNT` or `GIT_CONFIG_GLOBAL`, or that points to the repository with
  `GIT_DIR`, now exits `2` with a message that says so. Put the setting in a git configuration file, for
  example with `git config --global`, and scan a folder of the repository.

### Known limitations

- **One file can still be slow.** The time limit is checked between files: the check of a file that has
  started is never interrupted. A file just under the limits can take many seconds, mostly when many
  elements sit side by side under the same parent. To leave it out, use `--exclude`.

## [0.6.0] - 2026-12-29

axe-core now reads all the markup of JSX and TSX files, and the report lists the files that could
not be fully checked. The formula of the score is the same (`score_model` stays 3), but the findings
change, so some scores do too.

**Before upgrading**

- **A CI job that passed can now exit `2`.** `--min-score` exits `2` when no file could be analysed,
  when a scanner failed on every file it should have read, or when its value is empty.
  `--diff --fail-on` exits `2` when the change makes a scanner crash on a file (see Known
  limitations for Astro). Any command-line error exits `2` instead of `1`.
- **Findings and scores change on JSX, TSX and Astro code.** The score can go down, because findings
  that were missed are now reported, or up, because two lint rules no longer count and a label
  counts once. Scores can also move on pages with an open `<dialog>`. The list of findings to
  review, which are never counted, gets longer.
- **Options set in an inline lint comment are ignored.** Such a comment can still turn an
  accessibility rule on or off, or change its severity. A finding that its options hid is reported
  again.
- **Files reached through a symbolic link are no longer scanned.** To check a linked folder, scan it
  directly.
- **Fewer criteria read `Supports (automated)`.** 3.3.2 no longer does, and a criterion does not
  when a scanner that covers it left a file unchecked. `conformance_level` can then read `None`
  instead of `AA`. Read the list of `unchecked` files with the verdicts.
- **If you track issues by fingerprint**, most counted findings keep theirs. Some axe-core findings,
  mostly those to review, disappear or get a new fingerprint: in JSX and TSX files, those whose
  markup was cut or misread; in JSX, TSX, Svelte and Astro files, those whose markup holds a hidden
  icon written as a self-closing tag. An axe-core finding matched with a lint finding is dropped,
  and its fingerprint is listed in the lint finding's `merged_fingerprints`. So is the 3.3.2
  fingerprint of a label tied to no field.
- **A `^0.5.0` range does not include 0.6.0.** Raise the range to `^0.6.0` to upgrade. A job that
  runs `npx equall-cli` without a version runs 0.4.0 today. It gets 0.6.0, with the changes of
  0.5.0, when `latest` points to 0.6.0. To choose when, name a version, as in
  `npx equall-cli@0.4.0`. A job on `equall-cli@next`, or on an open range such as `>=0.5.0`, gets it
  as soon as it is published.

### Added

- **The JSON result tells a clean result from one where nothing was checked.**
  `summary.files_analysed` counts the files at least one scanner analysed. `scanner_failures` names
  the scanners that crashed on, or could not parse, every file they should have read. When
  `files_analysed` is 0, `score` in the JSON keeps its value (100 when there is no finding), so read
  `files_analysed` before using it.
- **The diff result separates files that already failed before the change.** `unchecked_legacy`
  lists the files of `unchecked` where the same scanner already failed on the base version.

### Changed

- **Breaking: exit code `2` now also means that the check could not be evaluated.** It used to mean
  a usage or tool error only. `--min-score` exits `2` when no file could be analysed, or when a
  scanner crashed on, or could not parse, every file it should have read. Remove the option from
  jobs on packages without UI files, or with only hooks and helpers in `.tsx` files: they used to
  pass.
- **Breaking: `--fail-on` exits `2` when the change makes a scanner crash on a file.** A crash that
  the base version already had, or a file that cannot be parsed or read, is only a warning.
- **Any command-line error exits `2` instead of `1`.** This covers an unknown command, `equall`
  without a command, an unknown option of `equall scan` or `equall ignore`, and an invalid value of
  `--level`, `--standard` or `--min-score`.
- **A scanner that analysed nothing no longer counts as a pass.** A scanner that analysed no file
  supports no criterion. For a folder with nothing to scan, or with only empty files,
  `conformance_level` reads `None`, and the terminal report shows no score. When some files could
  not be fully checked, their number is printed next to the score. A component file without markup,
  such as a hook, does not count as analysed.
- **axe-core reads all the markup of a JSX or TSX file.** It used to read only the first
  `return ( … )`, and not always to its end. Arrow functions without a `return`, components after a
  helper, and everything after a handler, a condition or a list could be left out. Findings of
  axe-core in an element given in an attribute, as in `<Route element={<main>…</main>} />`, are
  always listed for review.
- **A label and a field with the same id in two components of one file are no longer linked.** The
  field is listed for review.
- **A finding reported by both engines counts once, however many the file has.** The two findings
  are matched by their line, and both stay when the match is not certain. Before, they were only
  matched when each side had one in the file. The score can go up where a finding was counted twice.
- **The result lists more of what was not read.** `unchecked` now has every file of a scanner that
  failed outright, a file that cannot be read, for example without the permission (its `reason` is
  the new value `read_error`), and a JSX or TSX file that cannot be parsed, for axe-core too. A Vue
  file whose template is not written in HTML is listed as `language_skipped` instead of
  `parse_error`. The score and `--min-score` still apply to the other files.
- **Focusable content inside `aria-hidden="true"` is listed for review** (`aria-hidden-focus`, WCAG
  4.1.2). It is not counted, since stylesheets are not loaded.
- **A missing main landmark is reported as a best practice**, and so is a missing level-one heading
  when the page has a main landmark. axe-core could not finish these rules before.
- **A scan stays inside the scanned folder.** Symbolic links are no longer followed, for files and
  for folders, and `diagnostics` says how many were met. An include pattern that points outside the
  folder is an error. `equall ignore` does not add a comment through a link. To check a linked
  folder, scan it directly.
- **Two lint rules no longer count as WCAG failures: `no-autofocus` and `prefer-tag-over-role`.**
  Like `no-redundant-roles`, they are now minor best practices: listed as advice, outside the score
  and the verdicts, and without effect on `--fail-on`. Their fingerprints do not change.
- **A label tied to no field is one finding instead of two.** `label-has-associated-control` counts
  against 1.3.1 only. The finding keeps its fingerprint, and lists the one of the former 3.3.2
  finding in `merged_fingerprints`.
- **3.3.2 Labels or Instructions reads `Not evaluated` unless a finding fails it.** A field without
  a name still fails 4.1.2.
- **A criterion no longer reads `Supports (automated)` when a file was left unchecked.** If a
  scanner that covers the criterion could not check one of the files, the verdict is
  `Not evaluated`, and its reason points to `unchecked`. This also holds when another scanner covers
  the criterion and read every file, unless the first scanner failed on every file: it is then left
  out, and `scanner_failures` names it.
- **In the JSON result, `coverage` marks these criteria `partial`.** `summary.criteria_tested` is
  shorter, and `conformance_level` reads `None` when no criterion is left fully tested. Failures and
  the score do not change. `--verbose` and `--show-manual` say which criteria are concerned. A
  criterion that already fails is no longer listed by `--show-manual`.

### Fixed

- **axe-core reads some files it used to stop on**, such as a component with type arguments, as in
  `<Select<Item> items={items} />`. The file was listed in `unchecked` without any finding of
  axe-core, so new findings can appear.
- **`--no-readability` also applies with `--diff`.** The option was ignored there, so reading-level
  findings no longer appear with both options. `runDiffScan` accepts `disableScanners`, as `runScan`
  does.
- **The diff report counts each file that was not checked once.** It used to count it once per
  scanner.
- **`--json` is no longer cut when another program reads it.** Through a pipe, a report over 64 KB
  could stop in the middle, with exit code `0`.
- **An empty `--min-score` is an error.** `--min-score ""`, as with a CI variable that is not set,
  counted as 0, so the gate always passed. It now exits `2`.
- **Findings are no longer lost on a page with an open dialog.** In HTML, Vue and Svelte files, an
  open `<dialog>` made most axe-core rules fail without a word, and the page could score 100. JSX
  and Astro files lost part of their findings.
- **A button or a link with a hidden icon before its text is no longer reported without a name** in
  JSX, TSX, Svelte and Astro files, as in `<button><Icon aria-hidden="true" /> Save</button>`. What
  follows such an icon is checked again, so findings can also appear, such as an empty button after
  it. The score can go up or down.
- **One file that makes a lint rule fail no longer removes the lint findings of the others.** That
  file is listed in `unchecked`, and the other files keep their findings.
- **Findings of axe-core in JSX and TSX files have their line**, also when several elements are
  alike.
- **Vue files with a `lang="tsx"` or `lang="jsx"` script are read in full**, and no longer listed in
  `unchecked`.
- **Faster scans of large files with many findings, comments or images.** The time these steps take
  now grows in proportion to the size of the file. This alone changes no finding. Some very large
  files, Astro ones in particular, can still be slow, and a JSX or TSX file can take longer than
  before because all of its markup is read.
- **A failure in the image alt advice no longer stops the scan.** The findings and the score are
  still reported, `confidence_flags` is empty, and `diagnostics` gives the reason.
- **Error messages in `diagnostics` are on one line**, even when the original message has several.

### Known limitations

- **The lint rules cannot check an Astro file with a shorthand attribute, as in
  `<Card {title} />`.** axe-core still reads it. The file is listed in `unchecked` as
  `analysis_error`, so `--diff --fail-on` exits `2` when the change adds such a file, or adds the
  attribute to a file. `--min-score` exits `2` when the lint rules can check no other file. Write
  the attribute in full, as in `<Card title={title} />`.

### Security

- **The Astro and Vue parsers only load the modules installed with `equall-cli`.**
- **Text from the scanned project is printed as plain text.** Control characters in file names and
  messages show as escapes in the terminal report, the CI log and the job summary. The JSON report
  keeps the exact values.
- **An inline lint comment can only turn the accessibility rules on or off, or change their
  severity.** Other ESLint rules named in such a comment do not run, and the options it gives to an
  accessibility rule are ignored.
- **On Windows, `--diff` only runs the `git` found in the `PATH`.**

## [0.5.0] - 2026-12-25

Findings silenced by a lint comment now appear in the report as ignored, with their source and
reason, instead of disappearing. They are not counted: `score_model` stays 3, and the same
code gets the same score as with 0.4.0.

### Added

- **Findings silenced by `eslint-disable*` are reported as ignored**, with `ignore_source:
  "lint-directive"` and the text after `--` in `ignore_reason` (plain text, one line, 500
  characters at most). Not counted in the score. `--show-ignored` prints the reason.
- **Findings hidden by an inline rule configuration** (`/* eslint jsx-a11y/alt-text: "off" */`)
  are reported as ignored with `ignore_source: "lint-config"`, without a reason.
- **`ignore_source` on every ignored issue** (`equall-ignore`, `lint-directive`, `lint-config`)
  and **`summary.ignored_by_source`**.
- **`new_ignored` and `summary.new_ignored_count` in the diff scan**: ignored findings the
  change added. They never fail `--fail-on`; CI shows each as a notice.
- **A lint comment silences the linter only**: the axe-core finding of the same defect stays
  counted, and can fail `--fail-on`.

### Changed

- **Breaking: `summary.ignored_count` counts every ignored issue, whatever silenced it.** It
  counted `equall-ignore` comments only; it now also counts findings silenced by lint
  comments, so it can grow on code that has them. `summary.ignored_by_source` gives the
  split. The terminal summary line names the source (`via lint comments`, or both counts).
- **A `^0.4.0` range does not include 0.5.0**, including the GitHub Action's default version
  range. Raise the range to `^0.5.0` to get it.

**Before upgrading**, a consumer that tracks issues by fingerprint must map a reappearing
finding with `ignored: true` to ignored, not reopened, and return a lint-ignored finding to
counted when its comment goes.

### Fixed

- **`console.error` is restored after every scan**, including when scans overlap or jsdom
  fails to build a document. A replacement the host installs during a scan is kept.

## [0.4.0] - 2026-11-15

The score now measures WCAG failures only (`score_model` 3). Scores from 0.3.x and 0.4.0 are
not comparable: rescan both sides of a before/after.

### Changed

- **Best-practice findings no longer affect the score (`score_model` 3).** Findings with no
  WCAG criterion (for example axe `region` and `heading-order`) stay in the report, the
  best-practice recommendations section, the diff's advisory list and CI notices, but carry
  no weight. The terminal's severity counts no longer include them. Issues, fingerprints,
  conformance verdicts, coverage and the diff gate are unchanged by this change.
- **Breaking: `summary.by_severity` now counts scored findings only.** Its four values can
  add up to less than `summary.total_issues`: best-practice findings and findings above the
  target level (for example a AAA criterion under an AA target) no longer count there,
  though they still count in `summary.total_issues`, `summary.by_scanner` and
  `summary.criteria_failed`, which are unchanged.
- **To count best-practice and above-target findings by severity, read `issues` directly.**
  Filter entries with `wcag_criteria: []` or a `wcag_level` above the target, leaving out
  entries marked `ignored` or `review_only`.
- **Redundant ARIA roles are best-practice recommendations, no longer WCAG 4.1.2
  violations.** `jsx-a11y/no-redundant-roles` (a role equal to the element's implicit
  role, such as `<button role="button">`) is reported as a minor best practice with an
  explanation and a link to the W3C guidance ("Avoid specifying redundant roles", ARIA in
  HTML). It no longer fails 4.1.2.
- **`role="list"` on `ul`/`ol` and `role="listitem"` on `li` are no longer reported.**
  Background: https://www.scottohara.me/blog/2019/01/12/lists-and-safari.html.
- **The terminal's best-practice section prints each rule's explanation and documentation
  link.** Under a rule, the report now shows the explanation the JSON carries as
  `suggestion` when the rule has one (for example the redundant-role explanation), the
  short built-in hint otherwise, then a `Learn more:` line with the rule's `help_url`. axe-core
  rules keep their built-in hint; an axe-core rule with no hint prints its failure summary
  instead of "See the rule documentation". The JSON output is unchanged.
- **Fixing a scored finding lowers the penalty, even when the displayed two-decimal score
  does not move.** Documented in the score charter (`docs/score-philosophy.md`).
- **The GitHub Action stays on 0.3.x.** Its default version range does not include 0.4.0;
  a release of the Action that moves to 0.4.0 follows. Until then, pull request checks run
  by the Action keep the 0.3.x findings.

### Fixed

- **HTML-like text in a code comment is no longer reported as an element (`.jsx`, `.tsx`).**
  A comment such as `// no image resource to put in an <img src>` next to the JSX was read
  as an `<img>` without alternative text and reported by axe-core (`image-alt`, on the
  comment's line). A `<` inside a comment (`//`, `/* */` and `{/* */}`) can no longer open
  an element. These false findings disappear.

### Security

- **The bundled `undici` is updated from 7.29.1 to 7.30.2.** It ships inside the package
  through `cheerio`. 7.29.1 carries eight published advisories on its HTTP, TLS and
  WebSocket clients, four of them rated high (GHSA-xjj6-f33q-929c, GHSA-4w7w-5xrc-9h26,
  GHSA-2m5v-pch6-74hx, GHSA-qrxm-fqhp-jwvm), all fixed in 7.30.1. Equall parses markup in
  memory and makes no network request through it.

### Score and fingerprint impact

- **Scores rise or stay the same on projects with best-practice or redundant-role findings;
  unchanged elsewhere.**
- **A score can fall in one case**: a `.jsx` or `.tsx` file where a comment containing a `<`
  was hiding a real defect (for example an unlabelled `<input>` after a comment naming a
  `<label>`). The defect is now reported.
- **`--min-score` is checked against the new score.** A gate that failed only because of
  best-practice findings now passes.
- **`--diff` is unaffected by the model change**: it scans base and head with the same
  engine.
- **Redundant roles**: the remaining findings get a new fingerprint (their WCAG criteria
  changed from `4.1.2` to none); the `role="list"` and `role="listitem"` findings
  disappear. Consumers that track issues by fingerprint see one finding gone and one new
  per remaining occurrence.
- **Comments in `.jsx` and `.tsx`** (only in a file with a `<` inside a comment). Gone: the
  false findings. New: the real finding the phantom element was hiding. New fingerprint: a
  finding on an element that contains such a comment. Relocated: a finding once reported
  without a line, because a comment named the same tag as the real element, now reported
  on its line.
- **Everything else keeps its fingerprint.**

## [0.3.7] - 2026-11-08

### Added

- **`--working-tree` checks uncommitted changes**: `equall scan . --diff main --working-tree`
  compares the base with the files on disk. Modified, staged and untracked files are
  scanned; deleted files are ignored.
- **The JSON diff result carries `"working_tree": true`** when the flag is set. Without the
  flag, the output is unchanged.
- **Caveat**: binary files, and markup files with binary content, are listed under
  `not_testable`.

## [0.3.6] - 2026-11-04

### Changed

- **The GitHub Action now installs 0.3.6.** It follows the latest `0.3.x`; pin
  `version: 0.3.5` to stay on the previous release.
- **Vue files the parser cannot read are now listed in `unchecked`** (`parse_error`), with a
  diagnostic. They are still scanned, with a fallback extraction.

### Fixed

- **Vue templates are now read with the official parser (`vue-eslint-parser`).**
  - Markup after a nested `<template>` (`v-if`, `v-for`, `#slot`) is now scanned.
  - `<button><Icon aria-hidden="true" /> Save</button>` is no longer reported as a button
    without a name.
  - Reading level skips interpolations (`{{ $t('…') }}`); a file with too little remaining
    text is not graded.
- **axe-core findings on Vue files now carry their exact source line**, also when the same
  tag appears several times.

### Fingerprint impact (Vue files only)

- **Other file types are unchanged**: Astro, Svelte, JSX, TSX and HTML scans give the same
  findings, fingerprints and score.
- **On Vue files, findings are retired or new, never re-identified.** Retired: the false
  positives fixed above. New: findings in markup not checked before.
- **Vue scores can rise or fall**: retired false positives raise them, newly checked markup
  can lower them. `--diff` is unaffected: it scans base and head with the same engine.

### Known limitations

- A self-closing `<textarea />` in a Vue template hides the markup after it from axe-core;
  the scan reports it in a diagnostic. Write `<textarea></textarea>`.
- Other self-closing elements reach axe-core as written, and the content after them can be
  read as their children (`<MyIcon /> <li>…</li>`). Write the end tag.
- Astro text expressions (`{t('…')}`) are still graded for reading level.
- Styles are not applied: an input hidden by a CSS class is still checked.
- Vue scans take longer.

## [0.3.5] - 2026-10-25

### Added

- **axe-core findings now carry the source line when it can be determined.** The terminal
  report, `--diff`, the GitHub annotations and the JSON report (`line`, `column`) can point
  at the offending element instead of only the file.
  - On `.html` files the line comes from the parser and is exact.
  - On Astro, Svelte, Vue, JSX and TSX files the element is searched in the source by its
    tag and static attributes; the line is set only when exactly one tag matches, and stays
    `null` otherwise (identical elements, attributes only known at runtime).
  - Scores, counts and fingerprints are unchanged. axe-core findings are still grouped as
    before (by markup, not by line), and an `equall-ignore-next-line` comment still does not
    apply to them (`equall-ignore-file` does).
  - The terminal now lists axe-core occurrences one per line (`file:line:column`) where it
    used to fold those of one file under a single entry; the occurrence counts are the same.
  - With `--diff`, when a change adds a copy of a violation that already existed, the copy on
    the added line is the one reported as new, not the unchanged original. If the new copy
    cannot be tied to an added line, it is reported without a line.

### Changed

- **`equall ignore <file>:<line>` refuses a line whose findings all come from axe-core.**
  Line-level ignore comments do not apply to axe-core findings yet, so the command used to
  add a comment that did nothing. It now exits `1`, leaves the file untouched and suggests
  ignoring the whole file (`equall ignore <file>`). On a line that also has findings from
  another engine, the comment is added with a note naming the axe-core findings it skips.

## [0.3.4] - 2026-10-02

### Added

- **Write the JSON report to a file, keeping the normal output.** Pass
  `--json-out result.json` to get the report as a file for a later step, such as an upload,
  while the terminal output, the GitHub annotations, the job summary and the exit code stay
  as they are; `--json` alone prints to stdout and, with `--diff`, turns off the
  annotations. The file holds exactly what `--json` prints: the diff result with `--diff`,
  the full report otherwise.
  - The path is relative to the working directory, not to the scanned path.
  - An empty path, a missing folder or a file that cannot be written exits `2`.
  - The file is only written when the scan ran, so a later step must check the exit code
    before reading it.

### Fixed

- **Advisory issues now name your target level, not "AAA".** With `--level A`, Level AA
  issues were labelled "AAA advisory". The summary now reads `N advisory (beyond <target>)`
  and the section `Advisory — beyond your <target> target, not counted`.
- **A failing scanner is now named in the warning.** `[scanner] failed` becomes, for
  example, `[axe-core] failed and did not run: <error>`, so you know which checks are
  missing from the report. The same text is in `diagnostics` in the JSON report.
- Ignored issues now read "ignored via equall-ignore" (was "suppressed via equall-ignore").
- With `--diff`, uncounted new findings now read "to review or advisory" (was "review-only
  or advisory").
- "No scannable files found" now lists `.htm`, which the scan already supported.

## [0.3.3] - 2026-10-01

### Changed

- **A path that does not exist now exits `2`.** `equall scan <path>` prints `path not found`
  on stderr and exits `2` (the scan could not run). It used to exit `0` with "No scannable
  files found", or with `--json` an empty report scored 100, so a typo in a CI step passed
  without scanning anything. A pipeline pointing at a wrong path now fails; fix the path.
  - With `--diff` it already exited `2`, but on a misleading git-ref error; the message is
    now the same.
  - A path that is a file exits `2` with `not a directory` instead of a generic error.
  - An existing folder with no scannable files still exits `0`.

### Fixed

- **The page-level hint now names the right package.** It now reads `npx equall-cli scan
  <build-dir>`. It suggested `npx equall scan <build-dir>`, which only works when equall-cli
  is installed locally; without it, `npx` looks for a package named `equall`.
- **The type of `ScanResult.unchecked` can now be imported.** `UncheckedFile` is exported
  from the package root: `import type { UncheckedFile } from 'equall-cli'`.

## [0.3.2] - 2026-09-27

### Added

- **CI can now fail only on what a change introduces.** `equall scan . --diff origin/main
  --fail-on serious` scans the changed files and exits `1` only when the change introduces
  a counted violation at `serious` or above. Existing violations are reported as not
  blocking; findings that cannot be confirmed statically, and best practices, never block.
  `--json` writes the diff result.
  - In a pull request on GitHub Actions, GitLab CI or Azure Pipelines, `--diff` with no value
    uses the target branch; on GitLab, the merge-base commit GitLab computes
    (`CI_MERGE_REQUEST_DIFF_BASE_SHA`), which is in a merge-request clone when the target
    branch usually is not.
  - `scan <dir> --diff` only looks at changes under `<dir>`.
  - Exit code `2` means the check could not run, for example when the base branch is missing
    from a shallow clone; the message says how to fetch it.
- **On GitHub Actions, each new finding becomes an annotation on its file and line.** Every
  finding is also written to the job summary, since GitHub shows at most ten annotations of
  each kind per step.
- **Changed files the check could not analyse are listed as not checked.** They appear in the
  terminal, the summary line, a warning annotation, and `unchecked` in `--json`: a passing
  check says nothing about them.

## [0.3.1] - 2026-09-26

Same content as 0.3.0, with one change to how axe-core is injected (below). Both versions
install identically; 0.3.1 is the recommended one. Everything listed under 0.3.0 below
ships in 0.3.1.

### Changed

- **axe-core is now compiled once per process, not once per document.** It runs as one
  script through jsdom's documented VM context; 0.3.0 evaluated axe's source as a string in
  each scanned document's window. Findings are identical: every fingerprint is kept.

## [0.3.0] - 2026-09-26

Findings the engine cannot confirm by static analysis are now reported for review instead
of counted, coverage no longer claims criteria no check concludes on, and the diff scan
reports only what a change introduced.

Scores and verdicts on component code (JSX/TSX, Vue, Svelte, Astro) can rise with no change
to the code: the scoring formula is unchanged (`score_model` stays 2), but review-only
findings leave the score, the counts and the conformance verdicts, and some criteria are now
reported as partial. Compare scores from before and after 0.3.0 with care. Plain HTML is not
affected.

Fingerprints are unchanged, except for one narrow case described under the `htmlFor` entry
below.

### Added

- **Scan results now list the files a scanner could not check.** `unchecked` carries
  `{ scanner, file_path, reason }` (`parse_error`, `analysis_error`, `language_skipped`), the
  structured form of the matching `diagnostics` lines. For a tool tracking issues across
  scans, a finding missing from an unchecked file was not re-checked, not fixed. A scanner
  that failed outright is not listed per file; it is absent from `scanners_used`.
- **Merged issues now keep the fingerprint of the twin they absorbed.**
  `merged_fingerprints` holds the fingerprint of the finding a cross-engine merge absorbed
  (the axe twin of a jsx-a11y finding), exactly as it reads when unmerged, so a tracking tool
  can tell that a twin which reappears and then disappears again was merged back, not fixed.
  The issue's own fingerprint is unchanged.
- **The findings held back for review can now be listed.** `--show-review` prints the
  findings static analysis cannot confirm (see below) in a "To review" section. Without it,
  the terminal prints a single line with their count; the JSON output always carries them.

### Changed

- **Diff scan: introduced findings are now split into three lists (library API).**
  `runDiffScan`'s `new_issues` holds counted violations only; review-only findings move to
  the new `new_review_only`, and best-practice and above-target findings to `new_advisory`.
  `legacy_issues` is unchanged. The result shape only gains fields, but code that read every
  introduced finding from `new_issues` must now also read the two new lists.
  `formatDiffGuardrail` names them when there are some.
- **Findings static analysis cannot confirm are reported for review, not counted.** On
  JSX/TSX, Vue, Svelte and Astro files, an axe finding on an element whose content or name
  depends on props, runtime expressions or a component (`<Button>`, `{...props}`,
  `aria-checked={state}`), or from a rule that needs the rendered page, is now flagged
  `review_only` with a `review_reason`: axe only sees markup reconstructed from the source
  code, not a rendered page. Scores on component code can rise as a result. Plain `.html` is
  never affected.
  - The issue keeps its fingerprint and stays in the JSON output, but no longer counts in the
    score, the violation counts or the conformance verdicts.
  - The terminal report states how many were held back and lists them only with
    `--show-review`.
  - Counted findings are more often real, with no fingerprint changed.

### Fixed

- **Diff scan reports what a change introduced, and nothing else.** "New" is no longer wrong
  in either direction. Identical copies added to one file still fold into one finding, as in
  a full scan.
  - A copy of an existing violation no longer reads as pre-existing: occurrences are counted
    per fingerprint instead of comparing base and head fingerprints as sets.
  - A pre-existing defect no longer becomes a phantom new one when the cross-engine merge
    fired on one side of the diff only: base and head are compared before the merge, which
    is applied afterwards.
  - Changed test, story and build files, which a full scan skips, are now skipped too and
    listed on the new `excluded` field.
- **The same code always produces the same JSON.** Files, issues, reclassified page-level
  files and diagnostics are now sorted, so two scans of an unchanged tree differ only in
  `scanned_at` and `duration_ms`. They used to follow filesystem-walk and scanner-completion
  order (different bytes, same content). Fingerprints are unchanged.
- **A file the engine could not analyse is reported, never passed as clean.** Files skipped
  or not parsed by any scanner are now listed on `diagnostics` (printed on stderr by the CLI,
  carried in `--json`); a JSX/TSX file that failed to parse used to produce no finding and no
  warning (score 100). A scanner that fails outright is no longer credited in the coverage
  report: its criteria show as "Not evaluated" instead of tested. The engine itself no longer
  writes these warnings to stderr; they travel on the result.
- **axe no longer skips JSX files that use `autoComplete`.** Each scanned document now gets
  its own axe instance, so axe and the JSX lint rules always analyse every file, and several
  scans can run in the same process. Scans take slightly longer (about 20% on a large repo).
  The two shared axe-core's global state (`autocomplete-valid` drives axe internally):
  depending on how the engine was loaded, a lint pass could reset axe mid-run, skipping the
  file with a warning and leaving the lint rules on a torn-down window.
- **Inputs labelled with `htmlFor` in JSX are no longer reported as unlabelled.** The JSX
  spellings `htmlFor`, `httpEquiv`, `acceptCharset` and `xlinkHref` are translated to their
  HTML names before axe runs. The axe `label` finding on such an input was a false positive
  and no longer appears.
  - In a narrow case, an axe finding whose element markup is shorter than 300 characters and
    contains a `<label htmlFor>` carries `for` in its snippet instead, which changes its
    fingerprint.
- **The terminal summary counts what the report lists.** The "N WCAG violations" and
  severity counts now include only the issues that affect the score, and ignored and
  review-only findings are stated on their own lines. Ignored issues used to be counted while
  the list below excluded them.
- **Criteria are reported as automatically tested only when a check concludes.** Seven
  criteria credited as "Supports (automated)" without a real test are now "Not evaluated".
  Issues, fingerprints and the score are unchanged; only the conformance verdicts and the
  coverage counts move.
  - "Not evaluated — manual": 1.2.1, 1.3.4 and 2.5.3 (their axe rules are deprecated or
    experimental and never run).
  - "Not evaluated — needs the rendered check": 1.4.1 and 2.5.8 (the rules run but cannot
    conclude without a rendered layout — a 10×10px button passed the target-size check), and
    2.4.7 and 2.3.1 (only touched indirectly by the JSX lint rules).
- **The report no longer prints ANSI codes when colors are off.** Colors are now off with
  `--no-color` (accepted but ignored before), when `NO_COLOR` is set (no-color.org), or when
  the output is not a terminal, such as a report redirected to a file
  (`equall scan . --all > report.txt`) or read in a CI log. `FORCE_COLOR` turns them back on.
  Severity stays readable without color: every level keeps its own shape (■ ▲ ● ○).

## [0.2.3] - 2026-09-23

### Added

- **The terminal report can now show everything it would otherwise cut.**
  `equall scan . --all` lifts every default cap — the eight highest-weighted WCAG criteria,
  two occurrences of each, and two affected files per best-practice or page-level rule — so
  every critical and serious occurrence is reachable without switching to `--json`.
  `--verbose` still expands the file lists and the per-criterion support table.

### Changed

- **Truncation is always announced.** Criteria past the default top eight are now summarized
  in one line with their occurrence count and how many are critical or serious, instead of
  being dropped from the terminal report without a trace. Every cut — criteria, occurrences
  or files — now names `--all` (file-list cuts used to point at `--verbose`). The JSON
  output, score and counts are unchanged.

## [0.2.2] - 2026-09-19

### Fixed

- **A fresh install resolves only patched transitive dependencies.** The refreshed lockfile
  pins `js-yaml` 4.3.2, `brace-expansion` 1.1.21 / 5.0.12 and `@humanfs/node` 0.16.8, so a
  production audit of the tree reports zero findings; the versions the 0.2.1 lockfile
  resolved carry denial-of-service and symlink-following advisories. Scanning behavior,
  scores and output are unchanged.
  - The four packages are reached through `eslint` and `@typescript-eslint/parser`
    (`brace-expansion` on both the 1.x and 5.x lines).
  - No declared dependency range changes: the fixed releases already fall inside them.

### Known limitations

- `jsdom` 25 still depends on the deprecated `whatwg-encoding`. Dropping it requires
  `jsdom` 30, which raises the Node floor above the 20.x this release supports; that upgrade
  is tracked separately.

## [0.2.1] - 2026-07-17

### Added

- **Scans now list the routes your project defines.** A disk scan of a Next.js, Astro or
  plain-HTML project reports its URL patterns — `/products/[slug]`, `/about` — one entry per
  route as `{ pattern, file, framework, dynamic }` on `ScanResult.routes`, with a per-framework
  count in the terminal Summary. Routes are inventory only: they never touch the score,
  verdicts or coverage. New exported types: `RouteInfo`, `RouteFramework`.
  - Next.js: the App Router matches `app/**/page.*` (route groups stripped); the Pages Router
    matches `pages/**` (API routes excluded) only when the project declares Next via a
    dependency or `next.config.*`, so a bare `pages/` folder never grows phantom routes.
    Parallel/intercepting segments are declared, not guessed.
  - Astro matches `src/pages/**`; plain `.html` trees are a fallback used only when no
    framework is detected.
  - The field is absent when detection wasn't attempted (in-memory input) and `[]` when the
    tree had no supported routing, both stated on `diagnostics`. SvelteKit and Nuxt projects
    get an explicit "routes not yet mapped" diagnostic.

### Fixed

- **The score headline and the Support Summary now agree on the criteria counts.** Both
  lines now derive from the same per-criterion conformance verdicts. The "N criteria
  automatically verified (M not evaluated)" line counted every exercised criterion, including
  beyond-target ones (e.g. AAA 3.1.5 Reading Level under an AA target), against the
  level-scoped total, overstating "verified" and understating "not evaluated" by the same
  amount (e.g. 25/30 next to a Support Summary saying 23/32).

### Known limitations

- Route detection reads routing conventions, not framework config: a custom Next
  `pageExtensions` and a custom Astro `srcDir` are not parsed. Detection is anchored to the
  scanned root — for monorepo sub-apps, scan the package directory. In-memory scans
  (`scanBuffer`, buffer input) skip route detection and say so on `diagnostics`.

## [0.2.0] - 2026-07-09

### Added

- **Present-but-useless `alt` text now gets an advisory, never a failure.** When the alt of
  an `<img>` or Next.js `<Image>` looks like a file name (`alt="DSC00423"`), a placeholder
  (`alt="untitled"`), the `src` basename, or gibberish, the scan emits an advisory on
  `ScanResult.confidence_flags`, shown as a gray "Low-confidence alt text — needs human
  review, not a WCAG violation" section. It never fires on good short alts ("Menu", "Cart")
  or decorative `alt=""`, and never changes an issue, a conformance verdict (1.1.1 stays
  `Supports (automated)`), the score, or coverage.
- **You can now evaluate against WCAG 2.1 or 2.2.** `--standard wcag22` is the default;
  `--standard wcag21` renders the conformance table, coverage and verdict against WCAG 2.1
  AA, the standard cited under the EU Web Accessibility Directive / EN 301 549. The 0–100
  score is identical across standards. The chosen `standard` is stamped on `ScanResult` and
  labelled in the terminal.
  - Under `wcag21`, the 9 criteria new in 2.2 leave the table (findings on them stay visible
    as issues) and `4.1.1 Parsing` reappears as a documented pass (obsolete per W3C erratum).
- **Issues now say which engines confirmed them.** `EquallIssue.scanners` lists the engines
  that independently confirmed an issue (e.g. `["eslint-jsx-a11y", "axe-core"]`). `scanner`
  still names the engine of the surviving report, so existing consumers are unaffected.
- **Scan results now carry the engine and score-model versions.**
  `ScanResult.engine_version` and `ScanResult.score_model` make two scan outputs from
  different releases comparable. Per-scanner versions remain in `scanners_used[].version`.
- **Every WCAG criterion of the target level now gets a verdict.**
  `ScanResult.criterion_conformance` states a scan-scoped verdict per success criterion,
  derived from what the scan actually established and summing to the level's criteria total,
  so none is silently missing. It never emits a formal "Supports": that is a human
  attestation applied later, using the documented verdict → VPAT-term mapping.
  - Verdicts: `fail` (carries the failing fingerprints as `evidence`), `pass_automated` (an
    automated basis only, never a bare "pass"), `not_verifiable_on_this_scan` (a page-level
    rule needing the rendered page), `not_tested_assisted` (partially covered, e.g. contrast),
    or `not_tested_manual` (each non-fail verdict carries a `reason`).
- **Ignored issues are carried as accepted exceptions, never as failures.** Issues suppressed
  with `equall-ignore` stay out of every failing set but stay in the inventory: each
  per-criterion verdict now carries `accepted_exceptions: n` (absent = 0), so a criterion with
  suppressed findings is never presented as a bare pass. Per-exception reasons are a planned
  follow-up.
- **The terminal now closes with a "WCAG 2.2 Support Summary."** `Supports (automated) N ·
  Does not support N · Not evaluated N` prints last, after the 0–100 score (framed as a
  trend indicator). `--verbose` prints the full per-criterion table above the summary,
  keeping the bucket line the final line.
- **The Support Summary now links to a verdict reference.** The docs page defines what each
  verdict asserts (and what it does not) plus the VPAT mapping.

### Removed

- **Breaking: five internal exports are gone — build on `ScanResult` instead.**
  `computeScanResult`, `computeConformance`, `computeCoverage`, `VERDICT_VPAT_MAP` and
  `formatNoFailureVerdict` are no longer exported; consume the `ScanResult` returned by
  `runScan`, `scanBuffer` or `runDiffScan` instead — it carries everything they produced. The
  exported types now cover everything reachable from a `ScanResult` (adding `WcagStandard`,
  `ConfidenceFlag`, `ScanSummary`, `ScannerInfo`, `ReclassifiedRule`). Pin `0.1.11` if you need
  time to migrate.
- **Breaking: `pour_scores` is gone — read the per-criterion Support Summary.** The
  per-principle Perceivable / Operable / Understandable / Robust bars are removed and
  `ScanResult` no longer carries `pour_scores`; the per-issue `pour` field is unchanged. Pin
  `0.1.11` if you need time.

### Fixed

- **Empty and no-scanner scans now carry the full `ScanResult` shape.** `coverage`,
  `criterion_conformance`, `standard` and `confidence_flags` (documented in the programmatic
  API) are attached on every scan, including the early-return paths; a scan with no
  scannable files used to return them as `undefined`, contradicting the docs.

### Changed

- **Scoring model 2: file count no longer affects the score.** The score is now a function
  of the deduplicated issue set only: the file-count scaling and the 15-point per-criterion
  cap are replaced by rank-damped severity summing per criterion, so padding a repo cannot
  move the number. Small repos and single-component scans typically rise; repos with one
  heavily repeated criterion typically drop, as that criterion counts its real size. Every
  fix lowers the penalty, credited at the severity of the issue fixed; the two-decimal score
  may not move when the penalty is high.
- **Scores from different model versions are not comparable.** Results are stamped
  `score_model` `2`. The decay constant changes from 0.02 to 0.01, and the score now carries
  two decimals so small fixes inside a heavily repeated criterion are visible. Rationale:
  `docs/score-philosophy.md`.
- **The terminal report no longer repeats the failing set.** The `Coverage` line(s) and the
  coaching block are gone: they restated what the headline (score + verdict + Support
  Summary) already states, so the same count appeared up to six times. The scanner list moved
  behind `--verbose`. A default scan now reads: what was scanned → the violations (same
  detail) → the read-first headline.
- **The engine no longer writes to your stderr.** Non-fatal scan warnings (no scanners
  available, a scanner threw) are collected on the new `ScanResult.diagnostics` field instead
  of being `console.warn`'d from `runScan`, so a library or MCP consumer can capture them and
  `--json` output carries them. The CLI still prints them to stderr.
- **"Not verifiable on this scan" now tells you how to verify.** On a fragment scan,
  page-level rules (landmarks, skip link, document title, `<html lang>`) carrying the
  `not_verifiable_on_this_scan` verdict now name the next step: run `equall scan` on your
  built output (`dist/`), where they execute as real documents and move from "Not evaluated"
  to Supports / Does-not-support. Both the terminal section and the verdict `reason` carry
  the command and a link to the guide.
- **Fragments no longer falsely pass page title / language.** On a fragment scan,
  `document-title` (2.4.2) and `html-has-lang` (3.1.1) now read `not_verifiable_on_this_scan`
  instead of a masked "Supports (automated)": a component's `<title>` and `lang` live in the
  layout. They evaluate correctly on a document / built-output scan.
- **WCAG 2.2 totals drop by one: 2.5.6 is Level AAA, not A.** `2.5.6 Concurrent Input
  Mechanisms` was mis-catalogued as Level A. Level A goes from 32 to 31 and Level A+AA from
  56 to 55 (`criteria_total` in the JSON). Totals are now derived from the catalog instead of
  hardcoded.
- **The verdict now states what was actually verified, and never claims conformance.** A scan
  whose only finding was a AAA advisory used to print "Meets WCAG AA"; a clean scan reported
  "None". The score header now reads, e.g., "0 A/AA failures among the 25 criteria
  automatically verified (31 not evaluated)". The words "Meets", "conformant", "compliant" and
  the "None" verdict are gone from every output.
- **"Criteria tested" now counts exercised criteria, not failed ones.** It is sourced from
  the exercised coverage (a scanner with eligible files ran the check), minus any page-level
  rule that could not be verified on a fragment; it used to be derived from the failed set.
  `summary.criteria_failed` is unchanged.
- **A problem two engines both flag now counts once.** When axe-core and
  eslint-plugin-jsx-a11y report the same defect on the same element (canonically a missing
  `alt`, as both `image-alt` and `alt-text`), the scan keeps one issue and credits every
  engine that agreed (see `scanners` under Added). Scores on multi-engine projects may rise
  slightly since the deduplicated set is smaller; the formula is unchanged.
  - Equivalent rules are declared in a rule-equivalence table (`src/rules/equivalence.ts`);
    supporting another engine means adding rows, not merge logic.
  - In plain HTML the offending element is always locatable in the source; in JSX/TSX, Astro
    or Vue, a pair merges only when it can't be confused with another occurrence in the same
    file. Ambiguous cases keep both issues.

### Known limitations

- Consumers that track issues by fingerprint across scans will see the merged twin of a
  cross-engine duplicate (usually the axe-core one) disappear at the next scan and may mark
  it resolved. It was a duplicate being merged, not a fix — the issue itself remains open
  under its surviving fingerprint.

## [0.1.11] - 2026-07-03

### Changed

- **Fragment scans no longer report page-level rules as violations.** In components and
  partials — JSX/TSX/Vue/Svelte files, an Astro page rendered into a layout, a partial
  `.html` include — these rules are now reclassified instead of failing: landmarks, skip
  link, document title and `<html lang>` live in the composing layout. They are named in the
  honest-coverage report (`coverage.reclassified`, plus a "Not verifiable on this scan"
  terminal section) with occurrence counts and affected files.
  - Rules concerned: `region`, `landmark-one-main` and the rest of the `landmark-*`
    family, `page-has-heading-one`, `bypass`, `skip-link`, `document-title`,
    `html-has-lang`.
- **Full documents are unaffected — these rules still fire there.** A complete `.html`
  page, an Astro layout, or a component carrying its own `<html>` is scanned as before.
- **Scores rise on component-heavy projects as a result.** Reclassified findings no
  longer count against the score or the conformance level (`region` alone was previously
  the majority of reported issues on fragment-heavy codebases). The rules still apply to
  the rendered page, and the CLI names exactly which ones to verify there.

### Known limitations

- Consumers that track issues by fingerprint across scans will see previously open
  page-level issues on fragments (most commonly `region`) disappear at the next scan
  and may mark them resolved. They were reclassified as not statically verifiable —
  not fixed. Verify them on the rendered page.

## [0.1.10] - 2026-06-20

### Changed

- **A low score no longer breaks CI.** `equall scan` now exits `0` whenever the scan
  completes; previously it exited `1` when the score fell below a fixed internal
  threshold, so a successful scan of a low-scoring site looked like a failure and
  broke pipelines. Pass `--min-score <n>` to opt into a CI gate that exits `1` when
  the score is below `n`.

### Fixed

- **AAA-only findings no longer count against your conformance score.** Criteria
  above your target — for example a Level AAA reading-level finding under the
  default AA target — no longer count against the score and are no longer listed
  under "must fix to reach conformance"; they appear in a separate "Advisory"
  section instead.

## [0.1.9] - 2026-06-20

### Added

- **In-memory scanning (API).** `runScan({ files: [{ path, content }] })` and
  `scanBuffer(content, filename)` scan source held in memory, with no disk writes,
  returning the same results as scanning the files from disk.
- **Diff-aware "only-new" scanning (API).** `runDiffScan({ base, head })` reports
  only the accessibility issues a change introduced. It tells new from pre-existing
  by a content fingerprint rather than line numbers, so a reformat-only change
  produces zero false "new". Results separate `new_issues`, `legacy_issues`, and
  `not_testable` files (changed files outside the scannable set). _API only — there
  is no `equall scan` flag for this yet._
- **Honest coverage.** Scan results carry a `coverage` report (`ScanResult.coverage`)
  describing what each WCAG criterion's status actually is on this scan
  (`auto` / `partial` / `manual`) — what was exercised, not what a scanner is merely
  capable of. The CLI never claims the code is "done"; criteria it could not
  statically verify are surfaced for manual review.
- **Stable issue fingerprint.** Issues can carry a `fingerprint` that survives
  reformatting, so the same issue can be matched across commits.
- **Full Astro multi-engine support.** `.astro` files are now scanned by every
  engine — axe-core, eslint-plugin-jsx-a11y (through the Astro parser), readability,
  and error-identification — not by axe alone. Dynamic attribute expressions
  (`aria-selected={…}`, `class={…}`, …) are neutralised before axe so they no
  longer produce phantom violations.

### Known limitations

- Dynamic attribute _values_ in `.astro` / JSX / Vue are not statically asserted
  (the markup is normalised, not rendered). Full-fidelity Astro parsing via
  `@astrojs/compiler` is planned for 0.1.11.

[0.1.10]: https://github.com/GotaBird/equall/compare/v0.1.9...v0.1.10
[0.1.9]: https://github.com/GotaBird/equall/releases/tag/v0.1.9
