import { existsSync } from 'node:fs'
import { win32 } from 'node:path'

// What to run for `git`. On Windows, a program given by its bare name is looked up in the working
// directory before the PATH, and here that directory is the scanned repository. So the PATH is
// read here, and git is started by its full path. Elsewhere the working directory is not part of
// the lookup, and the name is enough.
export function gitProgram(
  platform: string = process.platform,
  path: string = process.env.PATH ?? '',
  exists: (file: string) => boolean = existsSync,
): string {
  if (platform !== 'win32') return 'git'
  for (const entry of path.split(';')) {
    const folder = entry.trim().replace(/^"(.*)"$/, '$1')
    // A relative entry, `\tools` and `C:tools` included, depends on the working directory.
    if (!/^([a-z]:[\\/]|[\\/]{2})/i.test(folder)) continue
    const file = win32.join(folder, 'git.exe')
    if (exists(file)) return file
  }
  throw new Error('git was not found in the PATH')
}
