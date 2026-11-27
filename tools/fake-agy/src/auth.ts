import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout } from 'node:timers/promises'

const directory = process.env.FAKE_AGY_AUTH_DIR
const statePath = directory && join(directory, 'state')
let state = process.env.FAKE_AGY_AUTH_STATE === 'signed_out' ? 'signed_out' : 'signed_in'

export const authSimulation = Boolean(directory || process.env.FAKE_AGY_AUTH_STATE)
export const fakeAuthMethods = [{ id: 'oauth-personal', name: 'Log in with Google', description: 'Log in with your Google account' }]

export async function setAuthState(next: 'signed_in' | 'signed_out') {
  state = next
  if (statePath && directory) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const temporary = statePath + '.' + process.pid
    await writeFile(temporary, next, { mode: 0o600 })
    await rename(temporary, statePath)
  }
}

export async function isSignedIn() {
  if (statePath && directory) {
    let stored: string
    try {
      stored = await readFile(statePath, 'utf8')
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const temporary = statePath + '.seed.' + process.pid
      await writeFile(temporary, state, { mode: 0o600 })
      try {
        await link(temporary, statePath)
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
      } finally {
        await rm(temporary, { force: true })
      }
      stored = await readFile(statePath, 'utf8')
    }
    return stored === 'signed_in'
  }
  return state === 'signed_in'
}

export async function fakeAuthenticate() {
  const delay = Number(process.env.FAKE_AGY_AUTH_DELAY_MS ?? 0)
  if (Number.isFinite(delay) && delay > 0) await setTimeout(delay)
  await setAuthState('signed_in')
}

export async function runFakeLogin() {
  const url = 'https://accounts.google.com/o/oauth2/auth?client_id=test&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=fake-state-123'
  process.stdout.write('Open this link in a browser to log in with Google:\n\n  ')
  if (process.env.FAKE_AGY_LOGIN_FRAGMENTED === '1') {
    for (const segment of url.match(/.{1,13}/gu) ?? []) {
      process.stdout.write(segment)
      await setTimeout(12)
    }
  } else process.stdout.write(url)
  process.stdout.write('\n\nThen paste the authorization code...')
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of input) {
    if (!line.trim() || line.includes('invalid')) return 1
    await setAuthState('signed_in')
    return 0
  }
  return 1
}
