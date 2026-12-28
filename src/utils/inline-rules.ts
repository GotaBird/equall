// Inline configuration comments (`/* eslint <rule>: … */`) can set any rule ESLint ships. Only
// the jsx-a11y rules are part of a scan: the others are taken out before ESLint reads them, so
// they never run. `eslint-disable*` comments are not concerned.
import { SourceCode, type AST, type Linter } from 'eslint'

type Comment = NonNullable<AST.Program['comments']>[number]

const RULE_CONFIG = /^\s*eslint\s/
const AT = { line: 1, column: 0 }

// The rules a comment sets, read by ESLint itself; none when it cannot read the comment.
function rulesOf(comment: Comment): Linter.RulesRecord {
  const ast = { type: 'Program', body: [], tokens: [], comments: [comment], sourceType: 'module', range: [0, 0], loc: { start: AT, end: AT } }
  // `applyInlineConfig` is what ESLint calls on the same object; its types do not list it.
  const source = new SourceCode('', ast as unknown as AST.Program) as unknown as {
    applyInlineConfig(): { configs: { config: { rules?: Linter.RulesRecord } }[] }
  }
  return Object.assign({}, ...source.applyInlineConfig().configs.map(({ config }) => config.rules))
}

// The comment as ESLint should see it: unchanged when it only sets jsx-a11y rules.
function withA11yRulesOnly(comment: Comment): Comment {
  if (comment.type !== 'Block' || !RULE_CONFIG.test(comment.value)) return comment
  const rules = Object.entries(rulesOf(comment))
  const kept = rules.filter(([rule]) => rule.startsWith('jsx-a11y/'))
  if (kept.length === rules.length) return comment
  const value = kept.map(([rule, setting]) => `${JSON.stringify(rule)}: ${JSON.stringify(setting)}`).join(', ')
  return { ...comment, value: value ? `eslint ${value}` : '' }
}

// The same parser, whose comments only set jsx-a11y rules.
export function a11yRulesOnly(parser: any): Linter.Parser {
  return {
    ...(parser.meta ? { meta: parser.meta } : {}),
    parseForESLint(text: string, options?: unknown) {
      const result = parser.parseForESLint(text, options)
      if (result.ast.comments) result.ast.comments = result.ast.comments.map(withA11yRulesOnly)
      return result
    },
  } as Linter.Parser
}
