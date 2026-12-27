// The two parsers the engine loads from its own dependencies. Both look for a newer copy of
// some modules in the working directory of the process, when they load and when they parse.
// The engine never runs code from there: while one of them is running, the working directory it
// sees is its own folder, so it only finds the modules installed with it.
import { createRequire } from 'node:module'
import { dirname } from 'node:path'

const load = createRequire(import.meta.url)

// Synchronous on purpose: nothing else in the process can run, and read the replaced value,
// before it is restored.
function fromOwnFolder<T>(folder: string, run: () => T): T {
  const original = process.cwd
  process.cwd = () => folder
  try {
    return run()
  } finally {
    process.cwd = original
  }
}

type Parser = Record<string, any>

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
