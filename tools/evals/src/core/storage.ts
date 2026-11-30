import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const repository = fileURLToPath(new URL('../../../../', import.meta.url))

export async function storageRoot(value = process.env.HACHIMI_EVAL_DIR ?? join(homedir(), '.hachimi-evals')) {
  const path = resolve(value)
  let ancestor = path
  for (;;) {
    try { await lstat(ancestor); break }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      ancestor = dirname(ancestor)
    }
  }
  const canonical = resolve(await realpath(ancestor), relative(ancestor, path))
  const fromRepo = relative(await realpath(repository), canonical)
  if (fromRepo === '' || (!isAbsolute(fromRepo) && !fromRepo.startsWith('..' + sep) && fromRepo !== '..') ||
    canonical.split(sep).includes('test-results')) throw new Error('Evaluation storage must be outside the repository and test-results')
  await mkdir(canonical, { recursive: true, mode: 0o700 })
  for (const subdir of ['runs', 'cache', 'judge-packs']) {
    const folder = join(canonical, subdir)
    await mkdir(folder, { recursive: true, mode: 0o700 })
    if (await realpath(folder) !== folder) throw new Error('Evaluation storage directories must not be symbolic links')
  }
  return canonical
}

export function safeId(id: string) {
  if (!/^[a-z\d][a-z\d_-]{0,127}$/iu.test(id)) throw new Error('Invalid evaluation identifier')
  return id
}

export async function putJSON(path: string, json: unknown, exclusive = false) {
  const body = JSON.stringify(json, null, 2) + '\n'
  if (exclusive) {
    await writeFile(path, body, { mode: 0o600, flag: 'wx' })
    return
  }
  const temporary = path + '.' + randomUUID()
  try {
    await writeFile(temporary, body, { mode: 0o600, flag: 'wx' })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function makeRun(root: string, id: string) {
  const directory = join(root, 'runs', safeId(id))
  await mkdir(directory, { mode: 0o700 })
  await chmod(directory, 0o700)
  return directory
}

export async function readJSON(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8'))
}
