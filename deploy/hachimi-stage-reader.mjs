#!/usr/bin/env node
import { lstatSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_WORKSPACE_ROOT,
  depsManifestSha256,
  encodeFrame,
  fileSha256Strict,
  isAllowedAppPath,
  isDepsManifestPath,
  isProtectedIgnoredPath,
  MAX_SINGLE_FILE_BYTES,
  MAX_STAGE_FILES,
  MAX_TOTAL_STAGE_BYTES,
  readGitInfo,
  UpdaterError,
  validateSourceDir,
} from './hachimi-updater-lib.mjs'

export function walkSourceToStream(sourceDir, writeChunk, workspaceRoot = DEFAULT_WORKSPACE_ROOT) {
  const validated = validateSourceDir(sourceDir, workspaceRoot)
  const rootDir = validated.sourceDir
  const gitInfo = readGitInfo(rootDir, validated.workspaceRoot)
  writeChunk(encodeFrame({ type: 'meta', gitInfo }))

  let fileCount = 0
  let totalBytes = 0

  function visitToolsDeps(toolsAbs, toolsRel) {
    for (const pkg of readdirSync(toolsAbs).sort()) {
      const pkgDirAbs = join(toolsAbs, pkg)
      const dirSt = lstatSync(pkgDirAbs)
      if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) continue
      const pkgJsonRel = `${toolsRel}/${pkg}/package.json`
      const pkgJsonAbs = join(pkgDirAbs, 'package.json')
      let st
      try { st = lstatSync(pkgJsonAbs) } catch { continue }
      if (st.isSymbolicLink()) throw new UpdaterError(422, 'symlink_rejected', `禁止包含符号链接: ${pkgJsonRel}`)
      if (!st.isFile()) throw new UpdaterError(422, 'non_regular_file_rejected', `禁止包含非常规文件: ${pkgJsonRel}`)
      if (st.nlink !== 1) throw new UpdaterError(422, 'hardlink_rejected', `禁止包含硬链接: ${pkgJsonRel}`)
      const { buf } = fileSha256Strict(pkgJsonAbs)
      writeChunk(encodeFrame({ type: 'deps', path: pkgJsonRel, sha256: depsManifestSha256(pkgJsonRel, buf) }))
    }
  }

  function visitProtectedDir(absDir, relPrefix) {
    for (const name of readdirSync(absDir).sort()) {
      const relPath = `${relPrefix}/${name}`
      const absPath = join(absDir, name)
      const st = lstatSync(absPath)
      if (st.isSymbolicLink()) continue
      if (isProtectedIgnoredPath(relPath) && name === 'node_modules') continue
      if (st.isDirectory()) {
        if (name === 'node_modules' || name === 'dist' || name === 'target' || name === 'xcuserdata') continue
        visitProtectedDir(absPath, relPath)
      } else if (st.isFile()) {
        if (basename(relPath).startsWith('.env')) {
          writeChunk(encodeFrame({ type: 'protected', path: relPath, sha256: null }))
        } else if (st.size <= MAX_SINGLE_FILE_BYTES) {
          const { sha256 } = fileSha256Strict(absPath)
          writeChunk(encodeFrame({ type: 'protected', path: relPath, sha256 }))
        }
      }
    }
  }

  function visitDir(absDir, relPrefix) {
    for (const name of readdirSync(absDir).sort()) {
      const relPath = relPrefix ? `${relPrefix}/${name}` : name
      const absPath = join(absDir, name)
      const st = lstatSync(absPath)

      if (isProtectedIgnoredPath(relPath)) {
        if (relPath === 'tools' && !st.isSymbolicLink() && st.isDirectory()) {
          visitToolsDeps(absPath, relPath)
        } else if (st.isFile() && !st.isSymbolicLink()) {
          if (basename(relPath).startsWith('.env')) {
            writeChunk(encodeFrame({ type: 'protected', path: relPath, sha256: null }))
          } else if (st.size <= MAX_SINGLE_FILE_BYTES) {
            const { sha256 } = fileSha256Strict(absPath)
            writeChunk(encodeFrame({ type: 'protected', path: relPath, sha256 }))
          }
        } else if (st.isDirectory() && !st.isSymbolicLink() && (relPath === 'deploy' || relPath === 'docs' || relPath === '.github')) {
          visitProtectedDir(absPath, relPath)
        }
        continue
      }

      if (st.isSymbolicLink()) throw new UpdaterError(422, 'symlink_rejected', `禁止包含符号链接: ${relPath}`)
      if (st.isDirectory()) { visitDir(absPath, relPath); continue }
      if (!st.isFile()) throw new UpdaterError(422, 'non_regular_file_rejected', `禁止包含非常规文件: ${relPath}`)
      if (st.nlink !== 1) throw new UpdaterError(422, 'hardlink_rejected', `禁止包含硬链接: ${relPath}`)

      if (isDepsManifestPath(relPath)) {
        if (st.size > MAX_SINGLE_FILE_BYTES) throw new UpdaterError(422, 'file_too_large', `文件过大: ${relPath}`)
        const { buf } = fileSha256Strict(absPath)
        writeChunk(encodeFrame({ type: 'deps', path: relPath, sha256: depsManifestSha256(relPath, buf) }))
        continue
      }

      if (!isAllowedAppPath(relPath)) {
        const { sha256 } = st.size <= MAX_SINGLE_FILE_BYTES ? fileSha256Strict(absPath) : { sha256: null }
        writeChunk(encodeFrame({ type: 'protected', path: relPath, sha256 }))
        continue
      }

      fileCount += 1
      if (fileCount > MAX_STAGE_FILES) throw new UpdaterError(422, 'too_many_files', `文件数量超过上限 ${MAX_STAGE_FILES}`)
      if (st.size > MAX_SINGLE_FILE_BYTES) throw new UpdaterError(422, 'file_too_large', `单文件超过 20 MiB 上限: ${relPath}`)
      totalBytes += st.size
      if (totalBytes > MAX_TOTAL_STAGE_BYTES) throw new UpdaterError(422, 'stage_too_large', '总大小超过 200 MiB 上限')

      const { buf, mode } = fileSha256Strict(absPath)
      if (buf.length !== st.size) throw new UpdaterError(422, 'file_changed_during_read', `读取期间文件大小变化: ${relPath}`)
      writeChunk(encodeFrame({ type: 'file', kind: 'file', nlink: st.nlink, path: relPath, size: buf.length, mode }, buf))
    }
  }

  visitDir(rootDir, '')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sourceDir = process.argv[2]
  const workspaceRoot = process.argv[3] || process.env.HACHIMI_WORKSPACE || DEFAULT_WORKSPACE_ROOT
  try {
    walkSourceToStream(sourceDir, (chunk) => {
      process.stdout.write(chunk)
    }, workspaceRoot)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
