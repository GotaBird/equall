import { readFile, stat } from 'node:fs/promises'
import { resolve, extname } from 'node:path'
import { normalize as posixNormalize } from 'node:path/posix'
import { OVER_LIMIT_REASON, sizeLimitText } from './utils/limits.js'
import { listTree } from './utils/tree-files.js'
import type { FileEntry, FileType, ScanOptions, UncheckedFile } from './types.js'

// A file that was found and not handed to the scanners, and why.
export type UnreadFile = Pick<FileEntry, 'path' | 'type'> & Pick<UncheckedFile, 'reason'>

// Map file extensions to our FileType
const EXT_MAP: Record<string, FileType> = {
  '.html': 'html',
  '.htm': 'html',
  '.jsx': 'jsx',
  '.tsx': 'tsx',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.astro': 'astro',
}

// Resolve a file path to our FileType from its extension. Shared by disk discovery
// and the in-memory input path so both classify files identically.
export function fileTypeForPath(filePath: string): FileType {
  return EXT_MAP[extname(filePath).toLowerCase()] ?? 'other'
}

// Sanitize a caller-supplied path from in-memory input (T1.1). Buffer paths are
// untrusted: they must stay relative to a virtual root, never escape it via
// traversal, and never be absolute. Returns a clean POSIX relative path or throws.
export function sanitizeVirtualPath(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, '/').trim()
  if (!cleaned) throw new Error('Empty file path in buffer input')

  // Drop any Windows drive prefix and leading slashes so the path can't be absolute.
  const relative = cleaned.replace(/^[a-zA-Z]:/, '').replace(/^\/+/, '')
  const normalized = posixNormalize(relative).replace(/^\.\//, '')

  if (normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Unsafe file path (path traversal): ${rawPath}`)
  }
  return normalized
}

// Default patterns for web project files
const DEFAULT_INCLUDE = [
  '**/*.html',
  '**/*.htm',
  '**/*.jsx',
  '**/*.tsx',
  '**/*.vue',
  '**/*.svelte',
  '**/*.astro',
]

// Shared with route detection (routes.ts) so a gitignored or built page never
// becomes a route either.
export const DEFAULT_EXCLUDE = [
  '**/node_modules/**',
  '**/dist/**',
  '**/build/**',
  '**/.next/**',
  '**/.nuxt/**',
  '**/coverage/**',
  '**/*.min.*',
  '**/*.test.*',
  '**/*.spec.*',
  '**/__tests__/**',
  '**/*.stories.*',
  '**/storybook-static/**',
]

// Glob → RegExp for the DEFAULT_EXCLUDE forms (`**/dir/**`, `**/*.x.*`): `**/` matches any
// leading directories, `/**` anything below, `*` one path segment. Used where there is no
// directory to walk (the diff scan reads files from git, not from disk).
function excludePatternToRegExp(pattern: string): RegExp {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    if (pattern.startsWith('**/', i)) { re += '(?:.*/)?'; i += 2 }
    else if (pattern.startsWith('/**', i)) { re += '/.*'; i += 2 }
    else if (pattern[i] === '*') re += '[^/]*'
    else re += pattern[i].replace(/[.+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

const DEFAULT_EXCLUDE_RES = DEFAULT_EXCLUDE.map(excludePatternToRegExp)

// True when a repo-relative POSIX path falls under DEFAULT_EXCLUDE (tests, stories, builds…).
export function isDefaultExcluded(path: string): boolean {
  return DEFAULT_EXCLUDE_RES.some((re) => re.test(path))
}

export async function discoverFiles(
  rootPath: string,
  options: ScanOptions,
  diagnostics?: string[],
  unread?: UnreadFile[], // filled with the files that could not be read
  limits = true,         // leave out the files over the size limit, without reading them
): Promise<FileEntry[]> {
  const includePatterns = options.include_patterns.length > 0
    ? options.include_patterns
    : DEFAULT_INCLUDE

  const excludePatterns = [
    ...DEFAULT_EXCLUDE,
    ...options.exclude_patterns,
  ]

  const { paths, links } = await listTree(rootPath, includePatterns, excludePatterns)
  if (links > 0) {
    // Only how many: where a link leads is not the report's business.
    diagnostics?.push(`[discovery] ${links} symbolic link${links > 1 ? 's were' : ' was'} not followed. To check a linked folder, scan it directly.`)
  }

  const files: FileEntry[] = []

  // The files come in filesystem-walk order, which varies between runs and machines.
  // Sort so every scan of the same tree sees the same files in the same order.
  for (const relativePath of [...paths].sort()) {
    const absolutePath = resolve(rootPath, relativePath)
    try {
      const over = limits ? sizeLimitText((await stat(absolutePath)).size) : null
      if (over) {
        unread?.push({ path: relativePath, type: fileTypeForPath(relativePath), reason: OVER_LIMIT_REASON })
        diagnostics?.push(`[limits] ${relativePath} was not checked: ${over}`)
        continue
      }
      const content = await readFile(absolutePath, 'utf-8')
      const type = fileTypeForPath(relativePath)

      files.push({
        path: relativePath,
        absolute_path: absolutePath,
        content,
        type,
      })
    } catch (error) {
      // The other files are still scanned, and the result says that this one was not.
      const code = (error as NodeJS.ErrnoException).code
      unread?.push({ path: relativePath, type: fileTypeForPath(relativePath), reason: 'read_error' })
      diagnostics?.push(`[discovery] ${relativePath} could not be read and was not checked${code ? ` (${code})` : ''}`)
    }
  }

  return files
}
