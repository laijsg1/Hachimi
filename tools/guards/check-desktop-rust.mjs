import { fileURLToPath } from 'node:url'
import { runIsolatedCommand } from '../hachimi-ctl/src/isolated-process.ts'

const manifest = 'apps/desktop/src-tauri/Cargo.toml'
const iosSceneDelegate = 'apps/web/ios/App/App/SceneDelegate.swift'
const cwd = fileURLToPath(new URL('../..', import.meta.url))

async function runChecked(command, args, label) {
  const result = await runIsolatedCommand(command, args, { cwd, env: process.env })
  if (result.output) console.log(result.output)
  if (result.errors) console.error(result.errors)
  if (result.exitCode !== 0) throw new Error(label + ' failed with status ' + result.exitCode)
}

async function checkDesktopRust() {
  const version = await runIsolatedCommand('cargo', ['--version'], { cwd, env: process.env }).catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!version) {
    if (process.env.HACHIMI_REQUIRE_CARGO === '1') throw new Error('cargo is required but not available on PATH.')
    console.log('Skipping desktop Rust checks: cargo is not available on PATH.')
  } else {
    await runChecked('cargo', ['check', '--manifest-path', manifest], 'cargo check')
    const clippy = await runIsolatedCommand('cargo', ['clippy', '--version'], { cwd, env: process.env })
    if (clippy.exitCode === 0) {
      await runChecked('cargo', ['clippy', '--manifest-path', manifest, '--all-targets', '--', '-D', 'warnings'], 'cargo clippy')
    } else if (process.env.HACHIMI_REQUIRE_CARGO === '1') {
      throw new Error('cargo clippy is required but not available.')
    } else {
      console.log('Skipping cargo clippy: clippy component is not installed.')
    }
    await runChecked('cargo', ['test', '--manifest-path', manifest], 'cargo test')
  }

  if (process.platform === 'darwin') {
    const swiftc = await runIsolatedCommand('swiftc', ['--version'], { cwd, env: process.env }).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (swiftc && swiftc.exitCode === 0) {
      await runChecked('swiftc', ['-parse', iosSceneDelegate], 'swiftc -parse')
    } else {
      console.log('Skipping iOS Swift syntax check: swiftc is not available on PATH.')
    }
  }
}

await checkDesktopRust()
