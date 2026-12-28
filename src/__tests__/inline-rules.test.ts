import * as tsParser from '@typescript-eslint/parser'
import { Linter, SourceCode } from 'eslint'
import { builtinRules } from 'eslint/use-at-your-own-risk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScan } from '../scan.js'
import { a11ySeveritiesOnly } from '../utils/inline-rules.js'

// An inline `/* eslint … */` comment turns jsx-a11y rules on or off, and nothing else.

afterEach(() => vi.restoreAllMocks())

const field = '<main><input aria-label="a" autoFocus /></main>'
const jsx = (comment: string) => `${comment}\nvar unused = 1\nexport const A = () => ${field}\n`
const autofocus = async (path: string, content: string) =>
  (await runScan({ files: [{ path, content }] })).issues.filter((i) => i.scanner_rule_id === 'jsx-a11y/no-autofocus')

// One file, one rule: it reports the options it was given.
function verify(comment: string): Linter.LintMessage[] {
  const rule = {
    meta: { schema: false as const },
    create: (context: { options: unknown[]; report: (d: object) => void }) => ({
      JSXElement: (node: object) => context.report({ node, message: JSON.stringify(context.options) }),
    }),
  }
  const rules = { 'no-autofocus': rule as never }
  return new Linter().verify(`${comment}\nvar a = <p />`, {
    files: ['**/*.jsx'],
    plugins: { 'jsx-a11y': { rules } },
    rules: { 'jsx-a11y/no-autofocus': ['error', { from: 'scan' }] },
    languageOptions: { parser: a11ySeveritiesOnly(tsParser, rules), parserOptions: { ecmaFeatures: { jsx: true } } },
  }, { filename: 'a.jsx' })
}

describe('inline rule configuration', () => {
  it.each([
    ['A.jsx', jsx('/* eslint no-var: "error" */')],
    ['A.tsx', jsx('/* eslint no-var: 2, jsx-a11y/no-autofocus: "off" */')],
    ['A.astro', `---\n/* eslint no-var: "error" */\nvar unused = 1\n---\n${field}\n`],
  ])('does not run another rule in %s', async (path, content) => {
    const create = vi.spyOn(builtinRules.get('no-var')!, 'create')
    const [issue] = await autofocus(path, content)
    expect(create).not.toHaveBeenCalled()
    expect(issue).toBeDefined()
    if (content.includes('"off"')) expect(issue).toMatchObject({ ignored: true, ignore_source: 'lint-config' })
    else expect(issue.ignored).toBeFalsy()
  }, 60_000)

  // What ESLint reads from the comment: the severity of each known jsx-a11y rule. The options stay
  // the ones of the scan.
  it.each([
    ['jsx-a11y/no-autofocus: off, no-var: error', 0],
    ['no-var: 2 jsx-a11y/no-autofocus: 0', 0],
    ['"no-restricted-syntax": ["error", "a:b, c"], "jsx-a11y/no-autofocus": "off"', 0],
    ['jsx-a11y/no-autofocus: off', 0],
    ['jsx-a11y/no-autofocus: [off]', 0],
    ['jsx-a11y/no-autofocus: warn', 1],
    ['"no-var": "error", "jsx-a11y/no-autofocus": ["warn", { "from": "comment" }] -- why: a, b', 1],
    ['jsx-a11y/no-autofocus: ["error", { "from": "comment" }]', 2],
    ['jsx-a11y/no-autofocus: sometimes', 2],
    ['no-var: error', 2],
    ['jsx-a11y/other: error', 2],
    ['jsx-a11y/toString: error', 2],
    ['"jsx-a11y/a/no-autofocus": "error", "jsx-a11y /no-autofocus": "off"', 2],
    ['not a configuration {', 2],
  ])('%s', (config, severity) => {
    const messages = verify(`/* eslint ${config} */`)
    expect(messages.map((m) => [m.ruleId, m.severity])).toEqual(severity ? [['jsx-a11y/no-autofocus', severity]] : [])
    for (const m of messages) expect(m.message).toBe('[{"from":"scan"}]')
  })

  it.each([
    ['no list', {}],
    ['a list of something else', { configs: [{ settings: {} }] }],
  ])('reports the file as not parsed when ESLint answers in another form: %s', (_, answer) => {
    vi.spyOn(SourceCode.prototype as unknown as { applyInlineConfig(): unknown }, 'applyInlineConfig').mockReturnValue(answer)
    expect(verify('/* eslint no-var: error */')).toMatchObject([{ fatal: true, ruleId: null }])
  })

  it('does not apply an option to a scan, and keeps the finding', async () => {
    const custom = (comment: string) => `${comment}\nexport const A = () => <main><Field autoFocus /></main>\n`
    for (const comment of ['', '/* eslint jsx-a11y/no-autofocus: ["error", { "ignoreNonDOM": true }] */']) {
      const [issue] = await autofocus('A.jsx', custom(comment))
      expect(issue).toBeDefined()
      expect(issue.ignored).toBeFalsy()
    }
  }, 60_000)
})
