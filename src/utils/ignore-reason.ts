// The justification a lint directive gives (`eslint-disable-next-line rule -- reason`) is free
// text written in the scanned code: untrusted. It is reduced to one line of plain text before it
// leaves the engine, so every surface (JSON, terminal, CI annotations, job summary) receives the
// same safe string and only has to apply its own escaping.

export const MAX_IGNORE_REASON_LENGTH = 500

// C0 and C1 controls (newline, tab and carriage return are whitespace and collapse below), plus
// zero-width and bidirectional formatting characters, which can make displayed text read
// differently from what it is.
const INVISIBLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g

// Strip invisible characters, collapse whitespace runs (a multi-line block comment included) to
// one space, trim, and cap at MAX_IGNORE_REASON_LENGTH characters with a trailing ellipsis.
// Undefined when nothing readable is left: the directive gave no reason.
export function sanitizeIgnoreReason(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const text = raw.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim()
  if (!text) return undefined
  const chars = Array.from(text) // code points, so a cut never splits a surrogate pair
  if (chars.length <= MAX_IGNORE_REASON_LENGTH) return text
  return chars.slice(0, MAX_IGNORE_REASON_LENGTH - 1).join('').trimEnd() + '…'
}
