// Inline configuration comments (`/* eslint <rule>: … */`) can set any rule ESLint ships, with
// any option. A scan only lets them turn a jsx-a11y rule on or off, or change its severity: the
// rest is taken out before ESLint reads it, so it never runs. `eslint-disable*` comments are not
// concerned.
import { SourceCode, type AST, type Linter } from 'eslint'

type Comment = NonNullable<AST.Program['comments']>[number]

const RULE_CONFIG = /^\s*eslint\s/
const AT = { line: 1, column: 0 }
const PLUGIN = 'jsx-a11y/'
const SEVERITIES: unknown[] = [0, 1, 2, 'off', 'warn', 'error']

// The rules a comment sets, read by ESLint itself; none when it cannot read the comment.
function rulesOf(comment: Comment): Record<string, unknown> {
  const ast = { type: 'Program', body: [], tokens: [], comments: [comment], sourceType: 'module', range: [0, 0], loc: { start: AT, end: AT } }
  // `applyInlineConfig` is what ESLint calls on the same object; its types do not list it. If
  // another version answers in another form, the file is reported as not parsed.
  const source = new SourceCode('', ast as unknown as AST.Program) as unknown as {
    applyInlineConfig(): { configs?: { config?: { rules?: Record<string, unknown> } }[] }
  }
  const { configs } = source.applyInlineConfig()
  if (!Array.isArray(configs)) throw new Error('inline lint configuration could not be read')
  return Object.assign({}, ...configs.map((entry) => {
    if (!entry?.config?.rules) throw new Error('inline lint configuration could not be read')
    return entry.config.rules
  }))
}

// The comment as ESLint should see it: known jsx-a11y rules and their severity. ESLint then
// keeps the options the scan sets for the rule.
function severitiesOnly(comment: Comment, known: object): Comment {
  if (comment.type !== 'Block' || !RULE_CONFIG.test(comment.value)) return comment
  const kept = Object.entries(rulesOf(comment))
    .map(([rule, setting]) => [rule, Array.isArray(setting) ? setting[0] : setting] as const)
    .filter(([rule, severity]) => rule.startsWith(PLUGIN)
      && Object.hasOwn(known, rule.slice(PLUGIN.length))
      && SEVERITIES.includes(severity))
    .map(([rule, severity]) => `${JSON.stringify(rule)}: ${JSON.stringify(severity)}`)
  return { ...comment, value: kept.length > 0 ? `eslint ${kept.join(', ')}` : '' }
}

// The same parser, whose comments only set the severity of the `known` jsx-a11y rules.
export function a11ySeveritiesOnly(parser: any, known: object): Linter.Parser {
  return {
    ...(parser.meta ? { meta: parser.meta } : {}),
    parseForESLint(text: string, options?: unknown) {
      const result = parser.parseForESLint(text, options)
      if (result.ast.comments) result.ast.comments = result.ast.comments.map((c: Comment) => severitiesOnly(c, known))
      return result
    },
  } as Linter.Parser
}
