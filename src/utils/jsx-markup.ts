// The markup of a JSX/TSX file, read from the syntax tree: every element the file writes,
// whatever function or variable holds it. Each outermost element is a root; the roots are
// joined in one document.
//
// The text stays as written, so findings keep their snippets and fingerprints, except where
// the HTML parser would misread it:
//   - an attribute expression becomes `{}` (the extraction then neutralizes it by its name);
//   - a spread that holds `<` or `>` becomes `{...}`;
//   - in the code between elements (`{a <b && …}`), a `<` becomes a space;
//   - an element that closes itself gets an end tag when the parser would put what follows
//     inside it (see closesBadly).
//
// Markup held by an attribute is a root of its own. What a function returns there
// (`row={() => <li>…</li>}`) is read like the rest. An element given directly
// (`render={<a href="/" />}`) is often completed by the component that receives it, so findings
// in it are for review only.
//
// Two roots can use the same id without ending up on the same page: ids and the references to
// them are kept apart (see scopeIds).
import * as tsParserModule from '@typescript-eslint/parser'
import { neutralizeCommentMarkup } from './js-comments.js'
import { COMPONENT_MARKER } from './markers.js'
import { SOURCE_OFFSET_MARKER } from './vue-template.js'

const tsParser = (tsParserModule as unknown as { default?: typeof tsParserModule }).default ?? tsParserModule

interface Node { type: string; range: [number, number]; [key: string]: unknown }
interface Edit { start: number; end: number; text: string }
interface Root { node: Node; given: boolean } // given: an element passed directly in an attribute

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
// Component names the HTML parser takes for an element that keeps everything after it, end tags
// included: raw text, and elements that ignore the end tags of their ancestors.
const KEEPS_ALL = new Set(['iframe', 'noembed', 'noframes', 'noscript', 'object', 'plaintext', 'script', 'select', 'style', 'table', 'template', 'textarea', 'title', 'xmp'])

// Elements whose end tag also closes what is still open inside them. The end tag of the others
// (<label>, <a>, <span>…) is ignored while a block is open.
const CLOSES_CONTENT = new Set(['article', 'aside', 'button', 'div', 'fieldset', 'figure', 'footer', 'form', 'header', 'main', 'nav', 'ol', 'section', 'ul'])

const ID_ATTRIBUTES = new Set(['id', 'htmlFor', 'for', 'list', 'form', 'headers', 'aria-activedescendant', 'aria-controls', 'aria-describedby', 'aria-details', 'aria-errormessage', 'aria-flowto', 'aria-labelledby', 'aria-owns'])

// Several scanners read the same file: one parse per content, dropped at the end of each scan.
// The text is kept with its markers.
const cache = new Map<string, string | null>()

export function clearJsxMarkupCache(): void {
  cache.clear()
}

const MARKERS = new RegExp(` ${SOURCE_OFFSET_MARKER}="\\d+"| ${COMPONENT_MARKER}=""`, 'g')

// What scopeIds appends to an id: an invisible separator and one character for the root.
const SCOPE = /\u2063[\uE000-\uF8FF]/g
export const withoutIdScopes = (text: string): string => text.replace(SCOPE, '')

// Null when the file cannot be parsed. With `mark`, for the axe scanner: each element carries
// its offset in the file, those that cannot be verified carry COMPONENT_MARKER, and shared ids
// are scoped. The scanner removes all of it from what it reports.
export function jsxMarkup(content: string, type: string, mark = false): string | null {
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
  return markup === null || mark ? markup : withoutIdScopes(markup.replace(MARKERS, ''))
}

const isElement = (node: Node) => node.type === 'JSXElement' || node.type === 'JSXFragment'
const isFunction = (node: Node) => node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression'
const attributesOf = (element: Node) => ((element.openingElement as Node | undefined)?.attributes ?? []) as Node[]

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

  const childrenOf = (node: Node): Node[] =>
    ((visitorKeys as Record<string, readonly string[] | undefined>)[node.type] ?? [])
      .flatMap((key) => node[key] as Node | Node[] | null)
      .filter((child): child is Node => !!child)
      .sort((a, b) => a.range[0] - b.range[0])

  // The outermost elements in a node, in source order.
  const elementsIn = (node: Node): Node[] => (isElement(node) ? [node] : childrenOf(node).flatMap(elementsIn))

  // The elements of a root, each before what it contains. Those in its attributes are not.
  const visit = (element: Node, see: (element: Node, foreign: boolean) => void, foreign = false): void => {
    see(element, foreign)
    const inside = foreign || /^(?:svg|math)$/.test(nameOf(element))
    for (const child of (element.children as Node[]).flatMap(elementsIn)) visit(child, see, inside)
  }
  const nameOf = (element: Node): string => {
    const opening = element.openingElement as Node | undefined
    return opening ? text.slice(...(opening.name as Node).range) : ''
  }

  // Every root, those of the attributes after the one that holds them.
  const roots: Root[] = elementsIn(ast as unknown as Node).map((node) => ({ node, given: false }))
  for (let i = 0; i < roots.length; i++) {
    const { given } = roots[i]
    // What a function returns is complete, unless the function is itself in a given element.
    const heldBy = (node: Node, inFunction: boolean): Root[] =>
      isElement(node) ? [{ node, given: given || !inFunction }]
        : childrenOf(node).flatMap((child) => heldBy(child, inFunction || isFunction(node)))
    visit(roots[i].node, (element) => {
      for (const attribute of attributesOf(element)) roots.push(...heldBy(attribute, false))
    })
  }

  const { scoped, unsure } = scopeIds(roots, visit, text)

  return roots.map(({ node: root, given }, index) => {
    const edits: Edit[] = []

    const readAttribute = (attribute: Node): void => {
      const [start, end] = attribute.range
      if (attribute.type === 'JSXSpreadAttribute') {
        if (/[<>]/.test(text.slice(start, end))) edits.push({ start, end, text: '{...}' })
        return
      }
      const value = attribute.value as Node | null
      if (!value) return
      if (value.type !== 'Literal') edits.push({ start: value.range[0], end: value.range[1], text: '{}' })
      else if (scoped.has(attribute)) {
        const suffix = `\u2063${String.fromCharCode(0xe000 + (index % 0x1900))}`
        const ids = scoped.get(attribute)!
        edits.push({
          start: value.range[0],
          end: value.range[1],
          text: text.slice(...value.range).replace(/[^\s"'#]+/g, (id) => (ids.has(id) ? id + suffix : id)),
        })
      }
    }

    const readCode = (start: number, end: number): void => {
      for (let at = text.indexOf('<', start); at !== -1 && at < end; at = text.indexOf('<', at + 1)) {
        edits.push({ start: at, end: at + 1, text: ' ' })
      }
    }

    // `followed`: something can end up inside the element. When it comes last in a parent whose
    // end tag closes both, an end tag here would only change the snippets around it.
    const closesBadly = (element: Node, name: string, foreign: boolean, followed: boolean): boolean => {
      if (foreign || VOID.has(name.toLowerCase()) || /^(?:svg|math)$/.test(name)) return false
      if (element === root || KEEPS_ALL.has(name.toLowerCase())) return true
      return followed && /^[a-z]/.test(name) && !name.includes('.')
    }

    const readElement = (element: Node, foreign: boolean, followed: boolean): void => {
      const opening = element.openingElement as Node | undefined // a fragment has none
      const name = nameOf(element)
      if (opening) {
        const nameEnd = (opening.name as Node).range[1]
        // `<List<Item> …>`: a marker here would join the type argument.
        if (text[nameEnd] !== '<') {
          const marker = given || unsure.has(element) ? ` ${COMPONENT_MARKER}=""` : ''
          edits.push({ start: nameEnd, end: nameEnd, text: ` ${SOURCE_OFFSET_MARKER}="${element.range[0]}"${marker}` })
        }
        for (const attribute of attributesOf(element)) readAttribute(attribute)
        if (opening.selfClosing && closesBadly(element, name, foreign, followed)) {
          const end = opening.range[1]
          edits.push({ start: text.lastIndexOf('/', end), end, text: `></${name}>` })
        }
      }
      const inside = foreign || /^(?:svg|math)$/.test(name)
      const children = element.children as Node[]
      let last = children.length - 1
      while (last >= 0 && children[last].type === 'JSXText' && text.slice(...children[last].range).trim() === '') last--
      // Is the last child left open without harm?
      const closesIt = CLOSES_CONTENT.has(name)
      children.forEach((child, index) => {
        if (child.type === 'JSXText') return
        let cursor = child.range[0]
        const inners = elementsIn(child)
        for (const inner of inners) {
          readCode(cursor, inner.range[0])
          readElement(inner, inside, !closesIt || index < last || inner !== inners.at(-1))
          cursor = inner.range[1]
        }
        if (!isElement(child)) readCode(cursor, child.range[1])
      })
    }
    readElement(root, false, true)

    // Edits come in source order and never overlap.
    let out = ''
    let cursor = root.range[0]
    for (const edit of edits) {
      out += text.slice(cursor, edit.start) + edit.text
      cursor = edit.end
    }
    return out + text.slice(cursor, root.range[1])
  }).join('\n')
}

// An id written in several roots is scoped to each, so a label in one component never names the
// field of another. But the two components can also be used together. When an element is only
// linked to another root, whether the link holds cannot be known: it is `unsure`, and findings
// on it are for review only.
function scopeIds(
  roots: Root[],
  visit: (element: Node, see: (element: Node) => void) => void,
  text: string,
): { scoped: Map<Node, Set<string>>; unsure: Set<Node> } {
  interface Use { root: number; element: Node; attribute: Node; defines: boolean }
  const uses = new Map<string, Use[]>()
  roots.forEach(({ node }, root) => visit(node, (element) => {
    for (const attribute of attributesOf(element)) {
      const value = attribute.value as Node | null | undefined
      if (value?.type !== 'Literal') continue
      const name = text.slice(...(attribute.name as Node).range)
      const raw = text.slice(value.range[0] + 1, value.range[1] - 1)
      const ids = ID_ATTRIBUTES.has(name) ? raw.split(/\s+/) : name === 'href' && raw.startsWith('#') ? [raw.slice(1)] : []
      for (const id of ids) {
        if (!id) continue
        const list = uses.get(id) ?? []
        list.push({ root, element, attribute, defines: name === 'id' })
        uses.set(id, list)
      }
    }
  }))

  const scoped = new Map<Node, Set<string>>()
  const unsure = new Set<Node>()
  for (const [id, list] of uses) {
    if (list.every((use) => use.root === list[0].root)) continue
    const defined = new Set(list.filter((use) => use.defines).map((use) => use.root))
    const referenced = new Set(list.filter((use) => !use.defines).map((use) => use.root))
    for (const { root, element, attribute, defines } of list) {
      scoped.set(attribute, (scoped.get(attribute) ?? new Set()).add(id))
      if (defines ? referenced.size > 0 && !referenced.has(root) : defined.size > 0 && !defined.has(root)) unsure.add(element)
    }
  }
  return { scoped, unsure }
}
