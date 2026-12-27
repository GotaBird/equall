// The one way the engine lists files on disk. It stays inside the given folder: symbolic links
// are not followed, whether they are files or folders, and a pattern cannot climb out of it.
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { globby } from 'globby'

// Folders globby itself never searches for .gitignore files.
const NO_GITIGNORE_IN = ['**/node_modules', '**/flow-typed', '**/coverage', '**/.git']

// The characters fast-glob unescapes: an escape before any other one would stay in the name.
const escapeGlob = (path: string): string => path.replace(/[*?|(){}[\]]|^!/g, '\\$&')

// Whether a relative path stays under the root and is reached without any symbolic link.
// `known` keeps the answer for each folder, so a list of files checks each folder once.
export async function isInTree(rootPath: string, relativePath: string, known = new Map<string, boolean>()): Promise<boolean> {
  const segments = relativePath.split('/')
  if (segments.includes('..')) return false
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

// Files matching the patterns, relative to the root, without those .gitignore excludes.
export async function listTreeFiles(rootPath: string, patterns: string[], ignore: string[]): Promise<string[]> {
  // globby's own `gitignore` option looks for .gitignore files with a search that always
  // follows links. They are found here first, then handed over by name, parents before children.
  const gitignores = await globby('**/.gitignore', {
    cwd: rootPath,
    ignore: [...ignore, ...NO_GITIGNORE_IN],
    dot: true,
    followSymbolicLinks: false,
  })
  const depth = (path: string) => path.split('/').length
  gitignores.sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1))

  const paths = await globby(patterns, {
    cwd: rootPath,
    ignore,
    absolute: false,
    followSymbolicLinks: false,
    ignoreFiles: gitignores.map(escapeGlob),
  })

  // A pattern without wildcard is looked up directly, link or not.
  const known = new Map<string, boolean>()
  const inside: string[] = []
  for (const path of paths) if (await isInTree(rootPath, path, known)) inside.push(path)
  return inside
}
