import { delimiter, isAbsolute, join } from 'node:path'

// Keep discovery independent of shell startup files and of which tools are installed.
// Only use this PATH for user processes, never to bootstrap an executor.
export function toolHomeEnvironment(home: string, mac = false) {
  const prefix = join(home, '.local')
  const pnpm = mac && process.env.PNPM_HOME && isAbsolute(process.env.PNPM_HOME)
    ? process.env.PNPM_HOME : join(home, mac ? 'Library/pnpm' : '.local/share/pnpm')
  const paths = [
    join(prefix, 'bin'), join(home, 'bin'), pnpm, join(home, '.cargo/bin'), join(home, 'go/bin'),
    ...(mac ? [...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute), '/opt/homebrew/bin'] : []),
    '/usr/local/bin', '/usr/bin', '/bin', ...(mac ? ['/usr/sbin', '/sbin'] : []),
  ]
  return {
    PATH: [...new Set(paths)].join(delimiter),
    NPM_CONFIG_PREFIX: prefix, PNPM_HOME: pnpm,
    MPLCONFIGDIR: join(home, '.cache', 'matplotlib'), PIP_CACHE_DIR: join(home, '.cache', 'pip'),
  }
}

export const cleanMacPath = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
