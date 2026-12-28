// Text from the scanned project (file names, attribute values, messages that quote them) before
// it is printed. A terminal acts on control characters, and a CI log on some lines: printed text
// must never do either. What is removed shows as an escape (`\u001b`), so a name stays recognisable.
// The JSON report is not concerned: it carries the exact values.

// Control characters, line separators and the characters that change the reading direction.
// Zero-width joiners stay: several scripts and emoji need them.
const ACTIVE = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff]/g

const escaped = (char: string) =>
  char === '\n' ? '\\n' : char === '\r' ? '\\r' : char === '\t' ? '\\t' : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`

export function printableText(text: string): string {
  return text
    .replace(ACTIVE, escaped)
    // The two forms of a GitHub Actions command: at the start of a line, and anywhere in it.
    .replace(/^(\s*):(?=:)/, '$1\\u003a')
    .replace(/##\[/g, '#\\u0023[')
}

// The same for every text of a result, in a copy. A suggestion has several lines on purpose: the
// report splits them itself.
export function printable<T>(value: T): T {
  if (typeof value === 'string') return printableText(value) as T
  if (Array.isArray(value)) return value.map((item) => printable(item)) as T
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    key === 'suggestion' && typeof item === 'string' ? item.split('\n').map(printableText).join('\n') : printable(item),
  ])) as T
}
