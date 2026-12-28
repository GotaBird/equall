import * as tsParser from '@typescript-eslint/parser'
import { Linter } from 'eslint'
import { builtinRules } from 'eslint/use-at-your-own-risk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScan } from '../scan.js'
import { a11yRulesOnly } from '../utils/inline-rules.js'

// An inline `/* eslint … */` comment sets jsx-a11y rules only.

afterEach(() => vi.restoreAllMocks())

const field = '<main><input aria-label="a" autoFocus /></main>'
const jsx = (comment: string) => `${comment}\nvar unused = 1\nexport const A = () => ${field}\n`
const autofocus = async (path: string, content: string) =>
  (await runScan({ files: [{ path, content }] })).issues.filter((i) => i.scanner_rule_id === 'jsx-a11y/no-autofocus')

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

  // What ESLint reads from the comment: the setting of each jsx-a11y rule, unchanged.
  it.each([
    ['jsx-a11y/no-autofocus: off, no-var: error', false],
    ['no-var: 2 jsx-a11y/no-autofocus: 0', false],
    ['"no-var": "error", "jsx-a11y/no-autofocus": ["error", { "ignoreNonDOM": true }] -- why: a, b', true],
    ['"no-restricted-syntax": ["error", "a:b, c"], "jsx-a11y/no-autofocus": "off"', false],
    ['jsx-a11y/no-autofocus: off', false],
    ['no-var: error', true],
    ['not a configuration {', true],
  ])('%s', (config, reported) => {
    const seen: unknown[] = []
    const rule = { meta: { schema: false as const }, create: (context: { options: unknown[]; report: (d: object) => void }) => ({ JSXElement: (node: object) => { seen.push(context.options); context.report({ node, message: 'x' }) } }) }
    const messages = new Linter().verify(`/* eslint ${config} */\nvar a = <p />`, {
      files: ['**/*.jsx'],
      plugins: { 'jsx-a11y': { rules: { 'no-autofocus': rule as never } } },
      rules: { 'jsx-a11y/no-autofocus': 'error' },
      languageOptions: { parser: a11yRulesOnly(tsParser), parserOptions: { ecmaFeatures: { jsx: true } } },
    }, { filename: 'a.jsx' }).filter((m) => m.ruleId)
    expect(messages.map((m) => m.ruleId)).toEqual(reported ? ['jsx-a11y/no-autofocus'] : [])
    if (config.includes('ignoreNonDOM')) expect(seen).toEqual([[{ ignoreNonDOM: true }]])
  })
})
