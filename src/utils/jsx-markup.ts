// The markup of a JSX/TSX file, read from the syntax tree: every element the file writes,
// whatever function or variable holds it.
//
// The text stays as written, so findings keep their snippets and fingerprints, except where
// the HTML parser would misread JavaScript as markup:
//   - an attribute expression becomes `{}` (the extraction then neutralizes it by its name);
//   - a spread that holds `<` or `>` becomes `{...}`;
//   - in the code between elements (`{a <b && …}`), a `<` becomes a space.
// Markup that a function in an attribute returns (`row={() => <li>…</li>}`) is read as well, on
// its own. An element given directly (`render={<a href="/" />}`) is not: it is often a template
// that a component completes, so its missing name says nothing.
import * as tsParserModule from '@typescript-eslint/parser'
import { neutralizeCommentMarkup } from './js-comments.js'
import { SOURCE_OFFSET_MARKER } from './vue-template.js'

const tsParser = (tsParserModule as unknown as { default?: typeof tsParserModule }).default ?? tsParserModule

interface Node { type: string; range: [number, number]; [key: string]: unknown }
interface Edit { start: number; end: number; text: string }

// Several scanners read the same file: one parse per content, dropped at the end of each scan.
// The text is kept with its offset markers.
const cache = new Map<string, string | null>()

export function clearJsxMarkupCache(): void {
  cache.clear()
}

const MARKERS = new RegExp(` ${SOURCE_OFFSET_MARKER}="\\d+"`, 'g')

// Null when the file cannot be parsed. With `markSource`, each element carries its offset in the
// file, which the axe scanner reads for the line of a finding and removes before axe runs.
export function jsxMarkup(content: string, type: string, markSource = false): string | null {
  const key = `${type}\n${content}`
  let markup = cache.get(key)
  if (markup === undefined) {
    try {
      markup = readMarkup(content, type)
    } catch {
      markup = null
    }
    cache.set(key, markup)
  }
  return markup === null || markSource ? markup : markup.replace(MARKERS, '')
}

function readMarkup(content: string, type: string): string {
  if (!content.includes('<')) return ''
  const { ast, visitorKeys } = tsParser.parseForESLint(content, {
    ecmaFeatures: { jsx: true },
    ecmaVersion: 'latest',
    sourceType: 'module',
    filePath: `source.${type}`,
    range: true,
  })
  // Same offsets as the file, without the `<` of comments.
  const text = neutralizeCommentMarkup(content, type)
  let edits: Edit[] = [] // of the element being read

  const childrenOf = (node: Node): Node[] =>
    ((visitorKeys as Record<string, readonly string[] | undefined>)[node.type] ?? [])
      .flatMap((key) => node[key] as Node | Node[] | null)
      .filter((child): child is Node => !!child)
      .sort((a, b) => a.range[0] - b.range[0])

  // The outermost elements in a node, in source order.
  const elementsIn = (node: Node): Node[] =>
    node.type === 'JSXElement' || node.type === 'JSXFragment' ? [node] : childrenOf(node).flatMap(elementsIn)

  // The outermost functions in a node.
  const functionsIn = (node: Node): Node[] =>
    node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression' ? [node] : childrenOf(node).flatMap(functionsIn)

  const readAttribute = (attribute: Node): void => {
    pending.push(...functionsIn(attribute).flatMap(elementsIn))
    if (attribute.type === 'JSXSpreadAttribute') {
      if (/[<>]/.test(text.slice(...attribute.range))) edits.push({ start: attribute.range[0], end: attribute.range[1], text: '{...}' })
      return
    }
    const value = attribute.value as Node | null
    if (value && value.type !== 'Literal') edits.push({ start: value.range[0], end: value.range[1], text: '{}' })
  }

  const readCode = (start: number, end: number): void => {
    for (let at = text.indexOf('<', start); at !== -1 && at < end; at = text.indexOf('<', at + 1)) {
      edits.push({ start: at, end: at + 1, text: ' ' })
    }
  }

  const readElement = (element: Node): void => {
    const opening = element.openingElement as Node | undefined // a fragment has none
    if (opening) {
      const nameEnd = (opening.name as Node).range[1]
      // `<List<Item> …>`: a marker here would join the type argument.
      if (text[nameEnd] !== '<') edits.push({ start: nameEnd, end: nameEnd, text: ` ${SOURCE_OFFSET_MARKER}="${element.range[0]}"` })
      for (const attribute of opening.attributes as Node[]) readAttribute(attribute)
    }
    for (const child of element.children as Node[]) {
      if (child.type === 'JSXText') continue
      let cursor = child.range[0]
      for (const inner of elementsIn(child)) {
        readCode(cursor, inner.range[0])
        readElement(inner)
        cursor = inner.range[1]
      }
      if (child.type !== 'JSXElement' && child.type !== 'JSXFragment') readCode(cursor, child.range[1])
    }
  }

  // Elements to read, each on its own. Reading one can add those its attributes hold.
  const pending = elementsIn(ast as unknown as Node)
  const markup: string[] = []
  for (let i = 0; i < pending.length; i++) {
    const [start, end] = pending[i].range
    edits = []
    readElement(pending[i])
    // Edits come in source order and never overlap.
    let out = ''
    let cursor = start
    for (const edit of edits) {
      out += text.slice(cursor, edit.start) + edit.text
      cursor = edit.end
    }
    markup.push(out + text.slice(cursor, end))
  }
  return markup.join('\n')
}
