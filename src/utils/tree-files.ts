// The one way the engine lists files on disk. It stays inside the given folder: symbolic links
// are not followed, whether they are files or folders, and a pattern cannot climb out of it.
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { globby } from 'globby'

// Folders globby itself never searches for .gitignore files.
const NO_GITIGNORE_IN = ['**/node_modules', '**/flow-typed', '**/coverage', '**/.git']

// The characters fast-glob unescapes: an escape before any other one would stay in the name.
const escapeGlob = (path: string): string => path.replace(/[*?|(){}[\]]|^!/g, '\\$&')

// Whether a relative path stays under the root and is reached without any symbolic link.
// `known` keeps the answer for each folder, so a list of files checks each folder once.
export async function isInTree(rootPath: string, relativePath: string, known = new Map<string, boolean>()): Promise<boolean> {
  const segments = relativePath.split('/')
  if (isAbsolute(relativePath) || segments.includes('..')) return false
  let path = ''
  for (const segment of segments) {
    path = path ? `${path}/${segment}` : segment
    let plain = known.get(path)
    if (plain === undefined) {
      plain = await lstat(join(rootPath, path)).then((s) => !s.isSymbolicLink(), () => false)
      known.set(path, plain)
    }
    if (!plain) return false
  }
  return true
}

// The path of a file given by the caller, relative to the root, or null when it is not in the
// tree (see isInTree). The given path may be absolute.
export async function pathInTree(rootPath: string, path: string): Promise<string | null> {
  const inside = toPosix(relative(rootPath, resolve(rootPath, path)))
  return inside && (await isInTree(rootPath, inside)) ? inside : null
}

const toPosix = (path: string): string => (sep === '/' ? path : path.split(sep).join('/'))
const isOutside = (path: string): boolean => path === '..' || path.startsWith('../') || isAbsolute(path)

// A pattern relative to the root, or null when it points outside. `roots` holds the root as
// given and with its own links resolved: an absolute pattern may use either.
function patternInTree(roots: string[], pattern: string): string | null {
  if (!isAbsolute(pattern) && !pattern.split('/').includes('..')) return pattern
  for (const root of roots) {
    const inside = toPosix(relative(root, resolve(root, pattern)))
    if (!isOutside(inside)) return inside || '**'
  }
  return null
}

export interface TreeListing {
  paths: string[]
  links: number // symbolic links met and not followed, without those .gitignore excludes
}

// Files matching the patterns, relative to the root, without those .gitignore excludes.
// Throws when a pattern points outside the root.
export async function listTree(rootPath: string, patterns: string[], ignore: string[]): Promise<TreeListing> {
  const roots = [resolve(rootPath), await realpath(rootPath).catch(() => rootPath)]
  const include: string[] = []
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!') && !pattern.startsWith('!(')
    const inside = patternInTree(roots, negated ? pattern.slice(1) : pattern)
    if (inside !== null) include.push(negated ? `!${inside}` : inside)
    // Leaving out what is outside changes nothing; asking for it is a mistake to report.
    else if (!negated) throw new Error(`Include pattern outside the scanned folder: ${pattern}`)
  }
  const exclude = ignore.map((pattern) => patternInTree(roots, pattern)).filter((pattern) => pattern !== null)

  // globby's own `gitignore` option looks for .gitignore files with a search that always
  // follows links. They are found here first, then handed over by name, parents before children.
  const entries = await globby('**', {
    cwd: rootPath,
    ignore: [...exclude, ...NO_GITIGNORE_IN],
    dot: true,
    onlyFiles: false,
    objectMode: true,
    followSymbolicLinks: false,
  })
  const gitignores = entries.filter((e) => e.name === '.gitignore' && e.dirent.isFile()).map((e) => e.path)
  const depth = (path: string) => path.split('/').length
  gitignores.sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1))
  const ignoreFiles = gitignores.map(escapeGlob)

  const found = await globby(include, {
    cwd: rootPath,
    ignore: exclude,
    absolute: false,
    followSymbolicLinks: false,
    ignoreFiles,
  })

  // A pattern without wildcard is looked up directly, link or not. An absolute path inside
  // braces is only known once expanded.
  const known = new Map<string, boolean>()
  const paths: string[] = []
  for (const path of found) {
    const inside = patternInTree(roots, path)
    if (inside !== null && (await isInTree(rootPath, inside, known))) paths.push(inside)
  }

  // Hidden entries are not scanned, so a link among them changes nothing.
  const linked = entries.filter((e) => e.dirent.isSymbolicLink() && !e.path.split('/').some((s) => s.startsWith('.')))
  const links = linked.length === 0 ? [] : await globby(linked.map((e) => escapeGlob(e.path)), {
    cwd: rootPath,
    onlyFiles: false,
    expandDirectories: false,
    followSymbolicLinks: false,
    ignoreFiles,
  })
  return { paths, links: links.length }
}

export async function listTreeFiles(rootPath: string, patterns: string[], ignore: string[]): Promise<string[]> {
  return (await listTree(rootPath, patterns, ignore)).paths
}
