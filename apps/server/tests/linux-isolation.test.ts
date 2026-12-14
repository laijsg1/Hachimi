import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertLinuxProcessHardening, bwrapSupportsDisableUserns, detectKernelAppArmorState, linuxRouterBwrapArgs,
  linuxRouterHookCommand, readIsolationManifest, resolveLinuxIsolationBackend,
} from '../src/acp/linux-isolation.ts'
import { routerCommandHooksConfig } from '../src/acp/router-profile.ts'
import { routerDropInDigests } from '../src/acp/router-vps.ts'

describe('linux isolation backend abstraction', () => {
  it('detects kernel AppArmor states including trailing newlines, absent, and indeterminate values', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-aa-state-'))
    try {
      const yFile = join(dir, 'enabled-y')
      const nFile = join(dir, 'enabled-n')
      const weirdFile = join(dir, 'enabled-weird')
      const dirAsFile = join(dir, 'dir')
      await Promise.all([
        writeFile(yFile, 'Y\n'),
        writeFile(nFile, 'N\n'),
        writeFile(weirdFile, 'maybe\n'),
        mkdir(dirAsFile),
      ])
      expect(detectKernelAppArmorState(yFile)).toBe('enabled')
      expect(detectKernelAppArmorState(nFile)).toBe('disabled')
      expect(detectKernelAppArmorState(join(dir, 'missing'))).toBe('absent')
      expect(detectKernelAppArmorState(weirdFile)).toBe('indeterminate')
      expect(detectKernelAppArmorState(dirAsFile)).toBe('indeterminate')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects non-root isolation manifests via rootFile and returns undefined when absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-manifest-'))
    try {
      expect(readIsolationManifest(join(dir, 'missing.json'))).toBeUndefined()
      const nonRoot = join(dir, 'isolation-backend.json')
      await writeFile(nonRoot, JSON.stringify({ version: 1, backend: 'bwrap-systemd', policyVersion: 'v2' }))
      if (process.getuid?.() !== 0) {
        expect(() => readIsolationManifest(nonRoot)).toThrow('linux_isolation_manifest_invalid')
        expect(() => resolveLinuxIsolationBackend({ kernelState: 'absent', manifestPath: nonRoot }))
          .toThrow('linux_isolation_manifest_invalid')
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('enforces fail-closed cross-checks and prevents silent downgrades', () => {
    expect(() => resolveLinuxIsolationBackend({ kernelState: 'indeterminate', manifest: undefined }))
      .toThrow('linux_isolation_indeterminate')
    expect(() => resolveLinuxIsolationBackend({
      kernelState: 'enabled',
      manifest: { version: 1, backend: 'bwrap-systemd', policyVersion: 'v2' },
    })).toThrow('linux_isolation_backend_mismatch')
    expect(resolveLinuxIsolationBackend({
      kernelState: 'enabled',
      manifest: { version: 1, backend: 'apparmor', policyVersion: 'v2' },
    })).toBe('apparmor')
    expect(resolveLinuxIsolationBackend({ kernelState: 'enabled', manifest: undefined })).toBe('apparmor')

    expect(() => resolveLinuxIsolationBackend({ kernelState: 'absent', manifest: undefined }))
      .toThrow('linux_isolation_backend_unavailable')
    expect(() => resolveLinuxIsolationBackend({ kernelState: 'disabled', manifest: undefined }))
      .toThrow('linux_isolation_backend_unavailable')
    expect(() => resolveLinuxIsolationBackend({
      kernelState: 'disabled',
      manifest: { version: 1, backend: 'apparmor', policyVersion: 'v2' },
    })).toThrow('linux_isolation_backend_unavailable')
    expect(resolveLinuxIsolationBackend({
      kernelState: 'absent',
      manifest: { version: 1, backend: 'bwrap-systemd', policyVersion: 'v2' },
    })).toBe('bwrap-systemd')
    expect(resolveLinuxIsolationBackend({
      kernelState: 'disabled',
      manifest: { version: 1, backend: 'bwrap-systemd', policyVersion: 'v2' },
    })).toBe('bwrap-systemd')
  })

  it('verifies NoNewPrivs, zero capabilities, and hidden paths in assertLinuxProcessHardening', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-hardening-'))
    try {
      const okStatus = join(dir, 'status-ok')
      const badPrivs = join(dir, 'status-bad-privs')
      const badCaps = join(dir, 'status-bad-caps')
      const accessible = join(dir, 'exposed')
      await Promise.all([
        writeFile(okStatus, 'Name:\tnode\nNoNewPrivs:\t1\nCapBnd:\t0000000000000000\nCapEff:\t0000000000000000\n'),
        writeFile(badPrivs, 'Name:\tnode\nNoNewPrivs:\t0\nCapBnd:\t0000000000000000\nCapEff:\t0000000000000000\n'),
        writeFile(badCaps, 'Name:\tnode\nNoNewPrivs:\t1\nCapBnd:\t0000000000000001\nCapEff:\t0000000000000000\n'),
        writeFile(accessible, 'secret'),
      ])
      await chmod(accessible, 0o600)
      expect(() => assertLinuxProcessHardening([join(dir, 'missing-secret')], {
        statusPath: okStatus,
        verifyRootBwrap: false,
      })).not.toThrow()
      expect(() => assertLinuxProcessHardening([join(dir, 'missing-secret')], {
        statusPath: badPrivs,
        verifyRootBwrap: false,
      })).toThrow('linux_process_hardening_invalid')
      expect(() => assertLinuxProcessHardening([join(dir, 'missing-secret')], {
        statusPath: badCaps,
        verifyRootBwrap: false,
      })).toThrow('linux_process_hardening_invalid')
      expect(() => assertLinuxProcessHardening([accessible], {
        statusPath: okStatus,
        verifyRootBwrap: false,
      })).toThrow('linux_hidden_path_exposed')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('builds minimal outer Router bwrap args with no blanket /opt or /usr/local mounts and RO credentials', () => {
    const home = '/run/hachimi-router/router-home-test'
    const args = linuxRouterBwrapArgs({
      home,
      cwd: '/var/lib/hachimi/router-empty',
      executable: '/usr/local/bin/agy',
      nodePath: '/opt/node-v24.13.0/bin/node',
      gateDir: '/etc/hachimi/router',
      bwrapPath: '/usr/bin/bwrap',
    })
    expect(args).toContain('--unshare-user')
    expect(args).toContain('--unshare-pid')
    expect(args).toContain('--proc')
    expect(args).not.toContain('--unshare-net')
    expect(args).not.toContain('--disable-userns')
    expect(args).toContain('/etc/crypto-policies')

    for (let i = 0; i < args.length; i++) {
      if ((args[i] === '--ro-bind' || args[i] === '--ro-bind-try' || args[i] === '--bind') && i + 1 < args.length) {
        expect(args[i + 1]).not.toBe('/opt')
        expect(args[i + 1]).not.toBe('/usr/local')
      }
    }

    expect(() => linuxRouterBwrapArgs({ home, runtimePaths: ['/opt'] })).toThrow('linux_router_blanket_mount_forbidden')
    expect(() => linuxRouterBwrapArgs({ home, runtimePaths: ['/usr/local'] })).toThrow('linux_router_blanket_mount_forbidden')

    const bindHomeIdx = args.findIndex((_, i) => args[i] === '--bind' && args[i + 1] === home)
    expect(bindHomeIdx).toBeGreaterThanOrEqual(0)
    for (const roTarget of [
      join(home, '.gemini/config'),
      join(home, '.gemini/antigravity-cli/settings.json'),
      join(home, '.gemini/antigravity-cli/antigravity-oauth-token'),
    ]) {
      const roIdx = args.findIndex((_, i) => args[i] === '--ro-bind' && args[i + 1] === roTarget)
      expect(roIdx).toBeGreaterThan(bindHomeIdx)
    }
    expect(args.slice(-3)).toEqual(['--chdir', '/var/lib/hachimi/router-empty', '--'])
  })

  it('builds network-isolated and credential-free inner Hook bwrap command with --clearenv', () => {
    const cmdWithDisable = linuxRouterHookCommand('/opt/node-v24.13.0/bin/node', '/etc/hachimi/router/tool-gate.mjs', {
      disableUserns: true,
    })
    expect(cmdWithDisable).toContain("'/usr/bin/bwrap'")
    expect(cmdWithDisable).toContain("'--unshare-user'")
    expect(cmdWithDisable).toContain("'--unshare-net'")
    expect(cmdWithDisable).toContain("'--unshare-pid'")
    expect(cmdWithDisable).toContain("'--disable-userns'")
    expect(cmdWithDisable).toContain("'--clearenv' '--setenv' 'PATH' '/usr/bin:/bin' '--setenv' 'LANG' 'C.UTF-8'")
    expect(cmdWithDisable).toContain("'/opt/node-v24.13.0/bin'")
    expect(cmdWithDisable).toContain("'/etc/hachimi/router/tool-gate.mjs'")
    expect(cmdWithDisable).not.toContain('/run/hachimi-router')
    expect(cmdWithDisable).not.toContain('/var/lib/hachimi')
    expect(cmdWithDisable).not.toContain('router-home')

    const cmdWithoutDisable = linuxRouterHookCommand('/usr/bin/node', '/etc/hachimi/router/tool-gate.mjs', {
      disableUserns: false,
    })
    expect(cmdWithoutDisable).not.toContain('--disable-userns')
    expect(cmdWithoutDisable).toContain("'--unshare-net'")
    expect(cmdWithoutDisable).toContain("'--clearenv'")

    const hooksJson = JSON.parse(routerCommandHooksConfig(cmdWithDisable)) as {
      hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> }
    }
    expect(hooksJson.hooks.PreToolUse[0]?.hooks[0]?.command).toBe(cmdWithDisable)
  })

  it('fails closed on bwrap --disable-userns probe errors without caching false and hashes router drop-ins', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-bwrap-probe-'))
    try {
      const mockBwrap = join(dir, 'bwrap')
      await writeFile(mockBwrap, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      expect(() => bwrapSupportsDisableUserns(mockBwrap)).toThrow('linux_bwrap_probe_failed')

      await writeFile(mockBwrap, '#!/bin/sh\necho "  --disable-userns"\n', { mode: 0o755 })
      expect(bwrapSupportsDisableUserns(mockBwrap)).toBe(true)

      await writeFile(mockBwrap, '#!/bin/sh\necho "  --unshare-user"\n', { mode: 0o755 })
      expect(bwrapSupportsDisableUserns(mockBwrap)).toBe(false)

      expect(routerDropInDigests(join(dir, 'missing.d'))).toEqual([])
      const dropInDir = join(dir, 'router.d')
      await mkdir(dropInDir)
      await writeFile(join(dropInDir, '10-extra.conf'), '[Service]\n')
      if (process.getuid?.() !== 0) {
        expect(() => routerDropInDigests(dropInDir)).toThrow('router_deployment_file_invalid')
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
