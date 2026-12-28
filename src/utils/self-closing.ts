// JSX, Svelte and Astro let any element close itself; the HTML parser does not, and reads what
// follows `<Icon aria-hidden="true" />` as the content of the icon. The text of a button is then
// hidden with it, and the button is reported without a name.
//
// Same rule as for Vue (see vue-template.ts): an element gets an end tag only when it hides what
// it contains and content follows it. Closing the others would change the snippets, and so the
// fingerprints, of the findings around them without changing what assistive technology is told.
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
// The HTML parser honours `/>` in these.
const FOREIGN = new Set(['svg', 'math'])
const HIDES = /\s(?:aria-hidden\s*=\s*(?:"true"|'true'|true(?=[\s/]|$))|(?:hidden|inert)(?=[\s=/]))/

// Index just past the tag whose name ends at `i`, or -1 when the tag is not closed. Quoted and
// brace values are skipped whole.
function tagEnd(text: string, i: number): number {
  let depth = 0
  for (; i < text.length; i++) {
    const c = text[i]
    if (c === '"' || c === "'" || (c === '`' && depth > 0)) {
      i = text.indexOf(c, i + 1)
      if (i === -1) return -1
    } else if (c === '{') depth++
    else if (c === '}') depth = Math.max(0, depth - 1)
    else if (c === '>' && depth === 0) return i + 1
  }
  return -1
}

// Reads the text once, left to right.
export function closeHidingElements(html: string): string {
  if (!html.includes('/>')) return html
  let out = ''
  let cursor = 0
  const opening = /<!--|<([a-zA-Z][\w:.-]*)/g
  for (let m = opening.exec(html); m; m = opening.exec(html)) {
    if (!m[1]) {
      const end = html.indexOf('-->', opening.lastIndex)
      if (end === -1) break
      opening.lastIndex = end + 3
      continue
    }
    const nameEnd = opening.lastIndex
    const end = tagEnd(html, nameEnd)
    if (end === -1) break
    opening.lastIndex = end
    const name = m[1].toLowerCase()
    const closesItself = html[end - 2] === '/'
    if (FOREIGN.has(name)) {
      const close = closesItself ? end : html.indexOf(`</${m[1]}`, end)
      if (close === -1) break
      opening.lastIndex = close
      continue
    }
    if (!closesItself || VOID.has(name)) continue
    // The text of a value is not an attribute: `class="md:block hidden"` hides nothing here.
    const attributes = html.slice(nameEnd, end - 1)
      .replace(/"[^"]*"|'[^']*'/g, (value) => (value.slice(1, -1) === 'true' ? value : '""'))
      .replace(/\{[^{}]*\}/g, '{}')
    if (!HIDES.test(attributes)) continue
    const next = /\S/g
    next.lastIndex = end
    const at = next.exec(html)?.index ?? -1
    if (at === -1 || html.startsWith('</', at)) continue
    out += `${html.slice(cursor, end - 2)}></${m[1]}>`
    cursor = end
  }
  return out + html.slice(cursor)
}
