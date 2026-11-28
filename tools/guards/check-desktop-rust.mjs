import { fileURLToPath } from 'node:url'
import { runIsolatedCommand } from '../hachimi-ctl/src/isolated-process.ts'

const manifest = 'apps/desktop/src-tauri/Cargo.toml'
const cwd = fileURLToPath(new URL('../..', import.meta.url))

async function checkDesktopRust() {
  const run = (args) => runIsolatedCommand('cargo', args, { cwd, env: process.env })
  const version = await run(['--version']).catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!version) {
    if (process.env.HACHIMI_REQUIRE_CARGO === '1') throw new Error('cargo is required but not available on PATH.')
    console.log('Skipping desktop Rust checks: cargo is not available on PATH.')
    return
  }
  for (const command of ['check', 'test']) {
    const result = await run([command, '--manifest-path', manifest])
    if (result.output) console.log(result.output)
    if (result.errors) console.error(result.errors)
    if (result.exitCode !== 0) throw new Error('cargo ' + command + ' failed with status ' + result.exitCode)
  }
}

await checkDesktopRust()
