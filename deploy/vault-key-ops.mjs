import { randomBytes } from 'node:crypto'
import { existsSync, fchmodSync, fchownSync, readFileSync, watch } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { replaceFile, syncParent } from '../apps/server/src/security/durable-file.ts'
import { defaultVaultKeysPath, readVaultKeys } from '../apps/server/src/security/vault-keys.ts'
import { verifyVault } from '../apps/server/src/security/vault-records.ts'

const serviceDirectory = '/var/lib/hachimi/gateway'
const envPath = '/etc/hachimi/gateway/gateway.env'
const mode = process.argv[2]
const group = Number(process.argv[3])

function writeKeys(path, ring) {
  replaceFile(path, JSON.stringify(ring) + '\n', {
    mode: 0o640,
    verify: readVaultKeys,
    owner(fd) {
      fchownSync(fd, 0, group)
      fchmodSync(fd, 0o640)
    },
  })
}

function nextKey() {
  return { id: randomBytes(12).toString('hex'), value: randomBytes(32).toString('base64') }
}

function verifyRotation(ciphertext, ring) {
  return new Promise((resolve, reject) => {
    const deadline = AbortSignal.timeout(60_000)
    const watcher = watch(dirname(ciphertext), { signal: deadline }, check)
    function check() {
      let records
      try {
        records = verifyVault(ciphertext, ring).records
      } catch {
        return
      }
      try {
        syncParent(ciphertext)
        watcher.close()
        resolve(records.length)
      } catch (error) {
        watcher.close()
        reject(error)
      }
    }
    deadline.addEventListener('abort', () => reject(new Error('vault_rotation_unverified')), { once: true })
    watcher.once('error', reject)
    check()
  })
}

async function main() {
  if (!['--provision', '--stage', '--retire'].includes(mode) || !Number.isSafeInteger(group) || group <= 0) {
    throw new Error('vault_ops_arguments')
  }
  const text = readFileSync(envPath, 'utf8')
  const env = parseEnv(text)
  const path = resolve(serviceDirectory, env.HACHIMI_VAULT_KEYS_PATH ?? defaultVaultKeysPath)
  const gatewayData = resolve(serviceDirectory, env.HACHIMI_DATA_DIR ?? dirname(env.HACHIMI_DATABASE ?? 'hachimi.sqlite'))
  const ciphertext = join(gatewayData, 'vault.enc')
  if (mode === '--provision') {
    if (!env.HACHIMI_VAULT_OPS_TOKEN) {
      replaceFile(envPath, text + '\nHACHIMI_VAULT_OPS_TOKEN=' + randomBytes(32).toString('hex') + '\n', { mode: 0o600 })
    }
    if (existsSync(path)) return void readVaultKeys(path)
    if (existsSync(ciphertext)) throw new Error('vault_keys_missing')
    const key = nextKey()
    writeKeys(path, { currentKeyId: key.id, keys: { [key.id]: key.value } })
    return
  }
  const ring = readVaultKeys(path)
  if (mode === '--stage') {
    if (Object.keys(ring.keys).length === 2) return
    const key = nextKey()
    ring.currentKeyId = key.id
    ring.keys[key.id] = key.value
    writeKeys(path, ring)
    return
  }
  if (Object.keys(ring.keys).length !== 2) throw new Error('vault_rotation_unstaged')
  const current = { currentKeyId: ring.currentKeyId, keys: { [ring.currentKeyId]: ring.keys[ring.currentKeyId] } }
  const count = await verifyRotation(ciphertext, current)
  writeKeys(path, current)
  process.stdout.write('Vault records verified: ' + count + '\n')
}

try {
  await main()
} catch {
  process.stderr.write('Vault key operation failed. Inspect the Gateway vault status before retrying.\n')
  process.exitCode = 1
}
