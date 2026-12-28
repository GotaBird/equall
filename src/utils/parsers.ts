// The Astro and Vue parsers, limited to the modules installed with them: the folder a command
// runs in never changes what they load.
import { createRequire } from 'node:module'
import { dirname } from 'node:path'

const load = createRequire(import.meta.url)

let limited = true

// Synchronous on purpose: not observable outside synchronous hooks that run during a parser's
// load or parse. A host can have made `process.cwd` read-only: the parser then runs as is, and
// parserNotice() says so.
function fromOwnFolder<T>(folder: string, run: () => T): T {
  const original = process.cwd
  const own = () => folder
  try {
    process.cwd = own
  } catch {
    // Read-only: checked just below.
  }
  if (process.cwd !== own) {
    limited = false
    return run()
  }
  try {
    return run()
  } finally {
    process.cwd = original
  }
}

// What a scan must say when the parsers could not be limited to their own modules.
export function parserNotice(): string | null {
  return limited ? null : '[parsers] the Astro and Vue parsers could not be limited to their own modules, because process.cwd is read-only in this process'
}

type Parser = Record<string, any>

// Only `parse` and `parseForESLint` are wrapped, the two functions the engine calls. Wrap any
// other export here before using it.
function loadParser(name: string): Parser {
  const folder = dirname(load.resolve(name))
  const module = fromOwnFolder(folder, () => load(name) as Parser)
  const parser: Parser = module.default ?? module
  const wrapped: Parser = { ...parser }
  for (const method of ['parse', 'parseForESLint']) {
    const original = parser[method]
    if (typeof original === 'function') wrapped[method] = (...args: unknown[]) => fromOwnFolder(folder, () => original(...args))
  }
  return wrapped
}

export const astroParser = loadParser('astro-eslint-parser')
export const vueParser = loadParser('vue-eslint-parser')
