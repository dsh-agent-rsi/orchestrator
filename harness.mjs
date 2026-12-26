import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { writeJsonAtomic, writeTextAtomic } from './archive.mjs'
import { VARIANT_FIELDS, hashObject, isPlainObject } from './config.mjs'

const MAX_SNAPSHOT_FILES = 128
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024
const LCS_MAX_CELLS = 400000
const SKIP_DIRS = new Set(['.git', 'node_modules'])
const CODE_EXTS = new Set(['.mjs', '.js', '.cjs'])
const DATA_EXTS = new Set(['.yml', '.yaml', '.json'])
const RESOLVE_EXTS = ['', '.mjs', '.js', '.cjs', '.json']
const INLINE_TEXT_FIELDS = ['system', 'prompt', 'inject']
const realpathNative = realpathSync.native ?? realpathSync

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function normalizeText(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n')
}

function countLines(text) {
  const n = normalizeText(text)
  if (!n.length) return 0
  const lines = n.split('\n')
  return n.endsWith('\n') ? lines.length - 1 : lines.length
}

function isFile(p) {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

function isDir(p) {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

function isSameOrInsidePath(childPath, rootPath) {
  const a = process.platform === 'win32' ? rootPath.toLowerCase() : rootPath
  const b = process.platform === 'win32' ? childPath.toLowerCase() : childPath
  if (a === b) return true
  const rel = relative(a, b)
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel) && !/^[A-Za-z]:/.test(rel)
}

function isStrictlyInsidePath(childPath, rootPath) {
  const a = process.platform === 'win32' ? rootPath.toLowerCase() : rootPath
  const b = process.platform === 'win32' ? childPath.toLowerCase() : childPath
  if (a === b) return false
  const rel = relative(a, b)
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel) && !/^[A-Za-z]:/.test(rel)
}

function permissionDeniedError(message) {
  const err = new Error(message)
  err.code = 'PERMISSION_DENIED'
  return err
}

function buildSnapshotPathGuard({ allowedPatchRoot = null, forbiddenRoots = [], forbiddenFiles = [] } = {}) {
  const allowedLexicalRoot = allowedPatchRoot ? resolve(allowedPatchRoot) : null
  const allowedRealRoot = allowedLexicalRoot && existsSync(allowedLexicalRoot)
    ? realpathNative(allowedLexicalRoot)
    : allowedLexicalRoot

  const forbiddenRootPaths = []
  for (const r of forbiddenRoots) {
    if (!r) continue
    const abs = resolve(r)
    forbiddenRootPaths.push(abs)
    if (existsSync(abs)) {
      try { forbiddenRootPaths.push(realpathNative(abs)) } catch { /* ignore */ }
    }
  }

  const forbiddenFileSet = new Set()
  for (const f of forbiddenFiles) {
    if (!f) continue
    const abs = resolve(f)
    forbiddenFileSet.add(process.platform === 'win32' ? abs.toLowerCase() : abs)
    if (existsSync(abs)) {
      try {
        const real = realpathNative(abs)
        forbiddenFileSet.add(process.platform === 'win32' ? real.toLowerCase() : real)
      } catch { /* ignore */ }
    }
  }

  function assertLexicalPatchCandidate(candidatePath) {
    if (!allowedLexicalRoot) return
    const abs = resolve(candidatePath)
    if (!isStrictlyInsidePath(abs, allowedLexicalRoot) && !isStrictlyInsidePath(abs, allowedRealRoot)) {
      throw permissionDeniedError(`Permission denied: patch file escapes research workspace: ${candidatePath}`)
    }
  }

  function assertAllowedFile(filePath, { enforcePatchRoot = false } = {}) {
    const abs = resolve(filePath)
    if (enforcePatchRoot) assertLexicalPatchCandidate(abs)

    let real
    try {
      real = realpathNative(abs)
    } catch {
      const lst = lstatSync(abs, { throwIfNoEntry: false })
      if (enforcePatchRoot && lst?.isSymbolicLink()) {
        throw permissionDeniedError(`Permission denied: broken or external symlink in harness patch: ${filePath}`)
      }
      throw new Error(`Variant patch file not found: ${abs}`)
    }

    if (enforcePatchRoot && allowedRealRoot && !isStrictlyInsidePath(real, allowedRealRoot)) {
      throw permissionDeniedError(`Permission denied: patch file escapes research workspace: ${filePath}`)
    }

    const normAbs = process.platform === 'win32' ? abs.toLowerCase() : abs
    const normReal = process.platform === 'win32' ? real.toLowerCase() : real
    if (forbiddenFileSet.has(normAbs) || forbiddenFileSet.has(normReal)) {
      throw permissionDeniedError(`Permission denied: harness snapshot cannot include protected evaluation file: ${filePath}`)
    }
    for (const fRoot of forbiddenRootPaths) {
      if (isSameOrInsidePath(abs, fRoot) || isSameOrInsidePath(real, fRoot)) {
        throw permissionDeniedError(`Permission denied: harness snapshot cannot include vault file: ${filePath}`)
      }
    }
    return real
  }

  return {
    enforcePatchRoot: Boolean(allowedLexicalRoot),
    assertLexicalPatchCandidate,
    assertAllowedFile
  }
}

function resolveWithExts(baseDir, ref, pathGuard = null) {
  if (typeof ref !== 'string' || !ref.trim() || ref.includes('\0')) return null
  const clean = ref.split(/[?#]/)[0]
  if (!clean || (!clean.startsWith('./') && !clean.startsWith('../') && !clean.startsWith('.\\') && !clean.startsWith('..\\'))) {
    return null
  }
  if (pathGuard?.enforcePatchRoot) {
    pathGuard.assertLexicalPatchCandidate(resolve(baseDir, clean))
  }
  for (const ext of RESOLVE_EXTS) {
    const candidate = resolve(baseDir, clean + ext)
    if (pathGuard?.enforcePatchRoot) {
      pathGuard.assertLexicalPatchCandidate(candidate)
    }
    const lst = lstatSync(candidate, { throwIfNoEntry: false })
    if (!lst) continue
    if (lst.isSymbolicLink()) {
      if (pathGuard) pathGuard.assertAllowedFile(candidate, { enforcePatchRoot: pathGuard.enforcePatchRoot })
      if (isFile(candidate)) return candidate
      continue
    }
    if (lst.isFile()) {
      if (pathGuard) pathGuard.assertAllowedFile(candidate, { enforcePatchRoot: pathGuard.enforcePatchRoot })
      return candidate
    }
  }
  return null
}

function splitPathParts(absPath) {
  const normalized = absPath.replaceAll('\\', '/')
  const winDrive = /^[A-Za-z]:/.exec(normalized)
  if (winDrive) {
    const rawRoot = winDrive[0] + '/'
    const root = rawRoot.toLowerCase()
    const rest = normalized.slice(2).replace(/^\/+/, '').split('/').filter(Boolean)
    return { rawRoot, root, parts: rest, isWin: true }
  }
  const parts = normalized.replace(/^\/+/, '').split('/').filter(Boolean)
  return { rawRoot: '/', root: '/', parts, isWin: false }
}

function computeCommonAncestor(absPaths) {
  if (absPaths.length === 0) return null
  if (absPaths.length === 1) return dirname(absPaths[0])
  const parsed = absPaths.map(p => splitPathParts(dirname(p)))
  const first = parsed[0]
  // Compute ancestor over files sharing the entry path's root/drive so cross-drive
  // includeFiles fall back to ext-<hash>/ without breaking patch relative imports.
  const sameRoot = parsed.filter(p => p.root === first.root)
  if (sameRoot.length === 1) return dirname(absPaths[0])
  let commonLen = first.parts.length
  for (let i = 1; i < sameRoot.length; i++) {
    const other = sameRoot[i]
    let j = 0
    while (j < commonLen && j < other.parts.length) {
      const a = first.isWin ? first.parts[j].toLowerCase() : first.parts[j]
      const b = first.isWin ? other.parts[j].toLowerCase() : other.parts[j]
      if (a !== b) break
      j++
    }
    commonLen = j
  }
  const joined = first.parts.slice(0, commonLen).join('/')
  return resolve(first.rawRoot + joined)
}

function toLogicalPosixPath(absPath, baseDir) {
  const rel = relative(baseDir, absPath)
  // On Windows, relative() returns an absolute path when crossing drives.
  if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) {
    return absPath.replaceAll('\\', '/')
  }
  return rel.replaceAll('\\', '/')
}

function snapshotRelForFile(absPath, lcaDir, usedRels) {
  let rel
  if (lcaDir) {
    const candidate = relative(lcaDir, absPath)
    if (!isAbsolute(candidate) && !candidate.startsWith('..') && !/^[A-Za-z]:/.test(candidate)) {
      rel = candidate.replaceAll('\\', '/')
    }
  }
  if (!rel) {
    const hash = sha256Hex(Buffer.from(absPath)).slice(0, 10)
    const parts = splitPathParts(absPath).parts
    const base = parts.at(-1) || 'file'
    rel = `ext-${hash}/${base}`
  }
  if (usedRels.has(rel.toLowerCase())) {
    const hash = sha256Hex(Buffer.from(absPath)).slice(0, 8)
    const ext = extname(rel)
    rel = `${rel.slice(0, rel.length - ext.length)}-${hash}${ext}`
  }
  usedRels.add(rel.toLowerCase())
  return rel
}

function extractJsRelativeImports(source) {
  const refs = new Set()
  const patterns = [
    /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.\.?[\\/][^'"]+)['"]/g,
    /\b(?:import|require)\s*\(\s*['"](\.\.?[\\/][^'"]+)['"]\s*\)/g,
    /\bnew\s+URL\s*\(\s*['"](\.\.?[\\/][^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g
  ]
  for (const re of patterns) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(source)) !== null) {
      refs.add(m[1])
    }
  }
  return [...refs]
}

function collectYamlRelativeRefs(node, out = []) {
  if (typeof node === 'string') {
    if (node.startsWith('./') || node.startsWith('../') || node.startsWith('.\\') || node.startsWith('..\\')) {
      out.push(node)
    }
  } else if (Array.isArray(node)) {
    for (const item of node) collectYamlRelativeRefs(item, out)
  } else if (isPlainObject(node)) {
    for (const val of Object.values(node)) collectYamlRelativeRefs(val, out)
  }
  return out
}

function walkDirectoryFiles(dirPath, out, seen) {
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      walkDirectoryFiles(full, out, seen)
    } else if (entry.isFile() && !seen.has(full)) {
      seen.add(full)
      out.push(full)
    }
  }
}

function walkTransitiveFiles(entryFile, out, seen, pathGuard = null) {
  const abs = resolve(entryFile)
  if (seen.has(abs)) return
  if (pathGuard) {
    pathGuard.assertAllowedFile(abs, { enforcePatchRoot: pathGuard.enforcePatchRoot })
  }
  if (!isFile(abs)) return
  seen.add(abs)
  out.push(abs)
  if (out.length > MAX_SNAPSHOT_FILES) {
    throw new Error(`Harness snapshot exceeded max file limit (${MAX_SNAPSHOT_FILES})`)
  }
  const ext = extname(abs).toLowerCase()
  if (!CODE_EXTS.has(ext) && !DATA_EXTS.has(ext)) return

  let text
  try {
    text = readFileSync(abs, 'utf8')
  } catch {
    return
  }
  const dir = dirname(abs)
  if (DATA_EXTS.has(ext)) {
    let parsed = null
    try {
      parsed = ext === '.json' ? JSON.parse(text.replace(/^\uFEFF/, '')) : parseYaml(text.replace(/^\uFEFF/, ''))
    } catch {
      parsed = null
    }
    if (parsed !== null) {
      for (const ref of collectYamlRelativeRefs(parsed)) {
        const target = resolveWithExts(dir, ref, pathGuard)
        if (target) walkTransitiveFiles(target, out, seen, pathGuard)
      }
    }
  } else {
    for (const ref of extractJsRelativeImports(text)) {
      const target = resolveWithExts(dir, ref, pathGuard)
      if (target) walkTransitiveFiles(target, out, seen, pathGuard)
    }
  }
}

function computeFileMeta(absPath, { logicalPath, snapshotRelPath }) {
  const buf = readFileSync(absPath)
  const sha256 = sha256Hex(buf)
  const text = normalizeText(buf.toString('utf8'))
  return {
    logicalPath,
    snapshotRelPath,
    sha256,
    bytes: buf.length,
    chars: text.length,
    lines: countLines(text)
  }
}

function computeComplexity(variant, files) {
  const systemChars = variant.system !== undefined ? normalizeText(variant.system).length : 0
  const promptChars = variant.prompt !== undefined ? normalizeText(variant.prompt).length : 0
  const injectChars = variant.inject !== undefined ? normalizeText(variant.inject).length : 0
  const systemLines = variant.system !== undefined ? countLines(variant.system) : 0
  const promptLines = variant.prompt !== undefined ? countLines(variant.prompt) : 0
  const injectLines = variant.inject !== undefined ? countLines(variant.inject) : 0
  const inlineChars = systemChars + promptChars + injectChars
  const inlineLines = systemLines + promptLines + injectLines
  const fileChars = files.reduce((s, f) => s + f.chars, 0)
  const fileLines = files.reduce((s, f) => s + f.lines, 0)
  return {
    systemChars,
    promptChars,
    injectChars,
    inlineChars,
    inlineLines,
    fileCount: files.length,
    fileChars,
    fileLines,
    totalChars: inlineChars + fileChars,
    totalLines: inlineLines + fileLines
  }
}

function computeFilesHash(files) {
  const summary = files
    .map(f => ({ logicalPath: f.logicalPath, sha256: f.sha256 }))
    .sort((a, b) => a.logicalPath.localeCompare(b.logicalPath))
  return sha256Hex(Buffer.from(JSON.stringify(summary)))
}

function computeManifestHash({ variant, filesHash }) {
  const inlineObj = {}
  for (const key of VARIANT_FIELDS) {
    if (key === 'patch') continue
    if (variant[key] !== undefined) inlineObj[key] = variant[key]
  }
  return sha256Hex(Buffer.from(JSON.stringify({ inline: inlineObj, filesHash })))
}

function harnessTamperError(message) {
  const err = new Error(`Harness snapshot violation: ${message}`)
  err.code = 'HARNESS_SNAPSHOT_TAMPERED'
  return err
}

export function verifyHarnessSnapshot(candidate) {
  if (!candidate?.harness) return null
  const h = candidate.harness
  if (
    !isPlainObject(h) ||
    typeof h.dir !== 'string' || !h.dir ||
    typeof h.manifestPath !== 'string' || !h.manifestPath ||
    typeof h.manifestHash !== 'string' || !h.manifestHash ||
    typeof h.filesHash !== 'string' || !h.filesHash
  ) {
    throw harnessTamperError(`candidate "${candidate.id ?? 'unknown'}" has incomplete harness summary metadata`)
  }
  if (candidate.variant !== undefined && !isPlainObject(candidate.variant)) {
    throw harnessTamperError(`invalid variant metadata for candidate "${candidate.id ?? 'unknown'}"`)
  }
  const harnessDir = resolve(h.dir)
  const manifestPath = resolve(h.manifestPath)
  if (!isFile(manifestPath)) {
    throw harnessTamperError(`missing manifest.json for candidate "${candidate.id ?? 'unknown'}": ${manifestPath}`)
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (err) {
    throw harnessTamperError(`unparseable manifest.json for candidate "${candidate.id ?? 'unknown'}": ${err.message}`)
  }
  if (!isPlainObject(manifest) || !Array.isArray(manifest.files)) {
    throw harnessTamperError(`invalid manifest structure for candidate "${candidate.id ?? 'unknown'}"`)
  }
  if (candidate.id !== undefined && manifest.candidateId !== candidate.id) {
    throw harnessTamperError(`manifest candidateId "${manifest.candidateId}" does not match "${candidate.id}"`)
  }
  if (candidate.variant !== undefined) {
    for (const field of INLINE_TEXT_FIELDS) {
      if (candidate.variant[field] === undefined) continue
      const mdPath = join(harnessDir, `${field}.md`)
      if (!isFile(mdPath)) {
        throw harnessTamperError(`missing inline snapshot file ${field}.md for candidate "${candidate.id ?? 'unknown'}"`)
      }
      const actualText = normalizeText(readFileSync(mdPath, 'utf8'))
      const expectedText = normalizeText(candidate.variant[field])
      if (actualText !== expectedText) {
        throw harnessTamperError(`inline snapshot file ${field}.md modified for candidate "${candidate.id ?? 'unknown'}"`)
      }
    }
  }

  for (const f of manifest.files) {
    if (
      !isPlainObject(f) ||
      typeof f.snapshotRelPath !== 'string' || !f.snapshotRelPath ||
      typeof f.logicalPath !== 'string' || !f.logicalPath ||
      typeof f.sha256 !== 'string' || !f.sha256
    ) {
      throw harnessTamperError(`invalid file entry in manifest for candidate "${candidate.id ?? 'unknown'}"`)
    }
    const abs = resolve(harnessDir, f.snapshotRelPath)
    const rel = relative(harnessDir, abs)
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) {
      throw harnessTamperError(`file path escapes harness directory for candidate "${candidate.id ?? 'unknown'}": ${f.snapshotRelPath}`)
    }
    if (!isFile(abs)) {
      throw harnessTamperError(`missing snapshot file for candidate "${candidate.id ?? 'unknown'}": ${f.snapshotRelPath}`)
    }
    const actualSha = sha256Hex(readFileSync(abs))
    if (actualSha !== f.sha256) {
      throw harnessTamperError(`snapshot file modified for candidate "${candidate.id ?? 'unknown'}": ${f.snapshotRelPath}`)
    }
  }

  const actualFilesHash = computeFilesHash(manifest.files)
  if (actualFilesHash !== manifest.filesHash || actualFilesHash !== h.filesHash) {
    throw harnessTamperError(`filesHash mismatch for candidate "${candidate.id ?? 'unknown'}"`)
  }
  if (candidate.variant !== undefined) {
    if (candidate.variant.patch !== undefined && !manifest.patchSnapshotRelPath) {
      throw harnessTamperError(`missing patchSnapshotRelPath for patched candidate "${candidate.id ?? 'unknown'}"`)
    }
    if (candidate.variant.patch === undefined && manifest.patchSnapshotRelPath) {
      throw harnessTamperError(`unexpected patchSnapshotRelPath for unpatched candidate "${candidate.id ?? 'unknown'}"`)
    }
  }
  if (manifest.patchSnapshotRelPath) {
    if (
      typeof manifest.patchSnapshotRelPath !== 'string' ||
      !manifest.files.some(f => f.snapshotRelPath === manifest.patchSnapshotRelPath)
    ) {
      throw harnessTamperError(`patchSnapshotRelPath missing from manifest files for candidate "${candidate.id ?? 'unknown'}"`)
    }
  }
  if (candidate.variant !== undefined) {
    const actualManifestHash = computeManifestHash({ variant: candidate.variant, filesHash: actualFilesHash })
    if (actualManifestHash !== manifest.manifestHash || actualManifestHash !== h.manifestHash) {
      throw harnessTamperError(`manifestHash mismatch for candidate "${candidate.id ?? 'unknown'}"`)
    }
  } else if (manifest.manifestHash !== h.manifestHash) {
    throw harnessTamperError(`manifestHash mismatch for candidate "${candidate.id ?? 'unknown'}"`)
  }
  return manifest
}

export function materializeHarnessSnapshot({
  archiveDir,
  harnessRootDir = null,
  baseDir,
  candidateId,
  parentId = null,
  parentIds = undefined,
  variant = {},
  variantDelta = {},
  parentCandidate = null,
  includeFiles = [],
  allowedPatchRoot = null,
  forbiddenRoots = [],
  forbiddenFiles = []
}) {
  const normalizedParentIds = Array.isArray(parentIds)
    ? [...parentIds]
    : (parentId !== null && parentId !== undefined ? [parentId] : [])
  const effectiveParentId = parentId ?? normalizedParentIds[0] ?? null
  const harnessDir = harnessRootDir
    ? resolve(harnessRootDir)
    : join(archiveDir, 'candidates', candidateId, 'harness')
  rmSync(harnessDir, { recursive: true, force: true })
  mkdirSync(harnessDir, { recursive: true })

  if (variant.system !== undefined) writeTextAtomic(join(harnessDir, 'system.md'), normalizeText(variant.system))
  if (variant.prompt !== undefined) writeTextAtomic(join(harnessDir, 'prompt.md'), normalizeText(variant.prompt))
  if (variant.inject !== undefined) writeTextAtomic(join(harnessDir, 'inject.md'), normalizeText(variant.inject))

  const execVariant = { ...variant }
  const files = []
  let patchSnapshotRelPath = null

  const canInheritParentFiles =
    candidateId !== 'seed' &&
    variantDelta?.patch === undefined &&
    includeFiles.length === 0 &&
    Boolean(parentCandidate?.harness?.dir)

  if (canInheritParentFiles) {
    const parentHarnessDir = parentCandidate.harness.dir
    const parentManifest = verifyHarnessSnapshot(parentCandidate)
    for (const f of parentManifest.files ?? []) {
      const src = join(parentHarnessDir, f.snapshotRelPath)
      const dst = join(harnessDir, f.snapshotRelPath)
      mkdirSync(dirname(dst), { recursive: true })
      copyFileSync(src, dst)
      files.push({ ...f })
    }
    if (parentManifest.patchSnapshotRelPath) {
      patchSnapshotRelPath = parentManifest.patchSnapshotRelPath
      execVariant.patch = join(harnessDir, patchSnapshotRelPath)
    }
  } else if (variant.patch !== undefined || includeFiles.length > 0) {
    const pathGuard = buildSnapshotPathGuard({
      allowedPatchRoot,
      forbiddenRoots,
      forbiddenFiles
    })
    const discovered = []
    const seen = new Set()
    let resolvedPatch = null
    if (variant.patch !== undefined) {
      resolvedPatch = resolve(variant.patch)
      if (pathGuard.enforcePatchRoot) {
        pathGuard.assertLexicalPatchCandidate(resolvedPatch)
        const lst = lstatSync(resolvedPatch, { throwIfNoEntry: false })
        if (lst?.isSymbolicLink()) {
          pathGuard.assertAllowedFile(resolvedPatch, { enforcePatchRoot: true })
        }
      }
      if (!isFile(resolvedPatch)) {
        throw new Error(`Variant patch file not found: ${resolvedPatch}`)
      }
      pathGuard.assertAllowedFile(resolvedPatch, { enforcePatchRoot: pathGuard.enforcePatchRoot })
      walkTransitiveFiles(resolvedPatch, discovered, seen, pathGuard)
    }
    for (const rawInc of includeFiles) {
      const incPath = isAbsolute(rawInc) ? resolve(rawInc) : resolve(baseDir, rawInc)
      if (isFile(incPath)) {
        pathGuard.assertAllowedFile(incPath, { enforcePatchRoot: false })
        if (!seen.has(incPath)) {
          seen.add(incPath)
          discovered.push(incPath)
        }
      } else if (isDir(incPath)) {
        const beforeLen = discovered.length
        walkDirectoryFiles(incPath, discovered, seen)
        for (let i = beforeLen; i < discovered.length; i++) {
          pathGuard.assertAllowedFile(discovered[i], { enforcePatchRoot: false })
        }
      } else {
        throw new Error(`Harness include file/directory not found: ${incPath}`)
      }
      if (discovered.length > MAX_SNAPSHOT_FILES) {
        throw new Error(`Harness snapshot exceeded max file limit (${MAX_SNAPSHOT_FILES})`)
      }
    }

    let totalBytes = 0
    for (const abs of discovered) {
      totalBytes += statSync(abs).size
      if (totalBytes > MAX_SNAPSHOT_BYTES) {
        throw new Error(`Harness snapshot exceeded max size limit (${MAX_SNAPSHOT_BYTES} bytes)`)
      }
    }

    const lcaDir = computeCommonAncestor(discovered)
    const usedRels = new Set()
    for (const abs of discovered) {
      const relUnderFiles = snapshotRelForFile(abs, lcaDir, usedRels)
      const snapshotRelPath = `files/${relUnderFiles}`
      const dst = join(harnessDir, snapshotRelPath)
      mkdirSync(dirname(dst), { recursive: true })
      copyFileSync(abs, dst)
      const meta = computeFileMeta(dst, {
        logicalPath: toLogicalPosixPath(abs, baseDir),
        snapshotRelPath
      })
      files.push(meta)
      if (resolvedPatch && abs === resolvedPatch) {
        patchSnapshotRelPath = snapshotRelPath
        execVariant.patch = dst
      }
    }
  }

  files.sort((a, b) => a.logicalPath.localeCompare(b.logicalPath))
  const complexity = computeComplexity(variant, files)
  const filesHash = computeFilesHash(files)
  const manifestHash = computeManifestHash({ variant, filesHash })
  const manifest = {
    schemaVersion: 1,
    candidateId,
    parentId: effectiveParentId,
    ...(Array.isArray(parentIds) && { parentIds: normalizedParentIds }),
    manifestHash,
    filesHash,
    patchSnapshotRelPath,
    complexity,
    files
  }
  const manifestPath = join(harnessDir, 'manifest.json')
  writeJsonAtomic(manifestPath, manifest)

  return {
    harnessDir,
    manifestPath,
    manifest,
    execVariant,
    summary: {
      dir: harnessDir,
      manifestPath,
      manifestHash,
      filesHash,
      fileCount: files.length
    },
    complexity
  }
}

export function countLineAndCharDiff(aText, bText) {
  const aNorm = normalizeText(aText)
  const bNorm = normalizeText(bText)
  if (aNorm === bNorm) return { changedLines: 0, changedChars: 0 }

  const aLines = aNorm.length ? aNorm.split('\n') : []
  const bLines = bNorm.length ? bNorm.split('\n') : []
  if (aNorm.endsWith('\n')) aLines.pop()
  if (bNorm.endsWith('\n')) bLines.pop()

  // Trim identical prefix and suffix to keep LCS fast and exact for typical edits.
  let start = 0
  while (start < aLines.length && start < bLines.length && aLines[start] === bLines[start]) start++
  let aEnd = aLines.length
  let bEnd = bLines.length
  while (aEnd > start && bEnd > start && aLines[aEnd - 1] === bLines[bEnd - 1]) {
    aEnd--
    bEnd--
  }

  const aMid = aLines.slice(start, aEnd)
  const bMid = bLines.slice(start, bEnd)
  const m = aMid.length
  const n = bMid.length

  if (m === 0 || n === 0) {
    const addedOrRemovedLines = m + n
    const changedChars = (m > 0 ? aMid.join('\n').length : 0) + (n > 0 ? bMid.join('\n').length : 0)
    return { changedLines: addedOrRemovedLines, changedChars }
  }

  if (m * n <= LCS_MAX_CELLS) {
    const cols = n + 1
    const dp = new Uint32Array((m + 1) * cols)
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[i * cols + j] = dp[(i + 1) * cols + j + 1] + 1
        } else {
          const down = dp[(i + 1) * cols + j]
          const right = dp[i * cols + j + 1]
          dp[i * cols + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    let changedLines = 0
    let changedChars = 0
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        i++
        j++
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        changedLines++
        changedChars += aMid[i].length
        i++
      } else {
        changedLines++
        changedChars += bMid[j].length
        j++
      }
    }
    while (i < m) {
      changedLines++
      changedChars += aMid[i].length
      i++
    }
    while (j < n) {
      changedLines++
      changedChars += bMid[j].length
      j++
    }
    return { changedLines, changedChars }
  }

  // Fallback for very large diffs: positional line comparison on the trimmed middle slice.
  const maxMid = Math.max(m, n)
  let changedLines = 0
  let changedChars = 0
  for (let k = 0; k < maxMid; k++) {
    const la = k < m ? aMid[k] : undefined
    const lb = k < n ? bMid[k] : undefined
    if (la === lb) continue
    if (la !== undefined) {
      changedLines++
      changedChars += la.length
    }
    if (lb !== undefined) {
      changedLines++
      changedChars += lb.length
    }
  }
  return { changedLines, changedChars }
}

export function evaluateMutationBudget({
  mutationCfg,
  parentVariant = {},
  candVariant = {},
  parentManifest,
  candManifest,
  parentHarnessDir,
  candHarnessDir
}) {
  const parentList = parentManifest?.files ?? []
  const candList = candManifest?.files ?? []
  const parentPatch = parentManifest?.patchSnapshotRelPath
    ? parentList.find(f => f.snapshotRelPath === parentManifest.patchSnapshotRelPath) ?? null
    : null
  const candPatch = candManifest?.patchSnapshotRelPath
    ? candList.find(f => f.snapshotRelPath === candManifest.patchSnapshotRelPath) ?? null
    : null

  const patchRelocated = Boolean(parentPatch && candPatch && parentPatch.logicalPath !== candPatch.logicalPath)
  const filePairs = []
  const usedParent = new Set()
  const usedCand = new Set()
  if (patchRelocated) {
    usedParent.add(parentPatch.logicalPath)
    usedCand.add(candPatch.logicalPath)
    filePairs.push({ label: candPatch.logicalPath, pf: parentPatch, cf: candPatch })
  }

  const parentByLogical = new Map(parentList.filter(f => !usedParent.has(f.logicalPath)).map(f => [f.logicalPath, f]))
  const candByLogical = new Map(candList.filter(f => !usedCand.has(f.logicalPath)).map(f => [f.logicalPath, f]))
  for (const lp of [...new Set([...parentByLogical.keys(), ...candByLogical.keys()])].sort()) {
    const pf = parentByLogical.get(lp) ?? null
    const cf = candByLogical.get(lp) ?? null
    if (pf && cf) {
      usedParent.add(lp)
      usedCand.add(lp)
      filePairs.push({ label: lp, pf, cf })
    }
  }

  if (patchRelocated) {
    const remParentBySnap = new Map(
      parentList.filter(f => !usedParent.has(f.logicalPath)).map(f => [f.snapshotRelPath, f])
    )
    for (const cf of candList.filter(f => !usedCand.has(f.logicalPath))) {
      const pf = remParentBySnap.get(cf.snapshotRelPath) ?? null
      if (pf) {
        usedParent.add(pf.logicalPath)
        usedCand.add(cf.logicalPath)
        filePairs.push({ label: cf.logicalPath, pf, cf })
      }
    }
  }

  for (const cf of candList.filter(f => !usedCand.has(f.logicalPath))) {
    usedCand.add(cf.logicalPath)
    filePairs.push({ label: cf.logicalPath, pf: null, cf })
  }
  for (const pf of parentList.filter(f => !usedParent.has(f.logicalPath))) {
    usedParent.add(pf.logicalPath)
    filePairs.push({ label: pf.logicalPath, pf, cf: null })
  }
  filePairs.sort((a, b) => a.label.localeCompare(b.label))

  let changedLines = 0
  let changedChars = 0
  const changedFiles = []
  for (const { label, pf, cf } of filePairs) {
    if (pf && cf && pf.sha256 === cf.sha256) continue
    changedFiles.push(label)
    const aText = pf && parentHarnessDir && existsSync(join(parentHarnessDir, pf.snapshotRelPath))
      ? readFileSync(join(parentHarnessDir, pf.snapshotRelPath), 'utf8')
      : ''
    const bText = cf && candHarnessDir && existsSync(join(candHarnessDir, cf.snapshotRelPath))
      ? readFileSync(join(candHarnessDir, cf.snapshotRelPath), 'utf8')
      : ''
    const diff = countLineAndCharDiff(aText, bText)
    changedLines += diff.changedLines
    changedChars += diff.changedChars
  }

  const changedFields = []
  for (const field of VARIANT_FIELDS) {
    if (field === 'patch') {
      const parentHas = parentVariant.patch !== undefined
      const candHas = candVariant.patch !== undefined
      if (parentHas !== candHas || changedFiles.length > 0) {
        changedFields.push('patch')
      }
      continue
    }
    if (parentVariant[field] !== candVariant[field]) {
      changedFields.push(field)
    }
  }

  const violations = []
  if (Array.isArray(mutationCfg.allowFields)) {
    const allowed = new Set(mutationCfg.allowFields)
    const disallowed = changedFields.filter(f => !allowed.has(f))
    if (disallowed.length > 0) {
      violations.push(`disallowed changed field(s): ${disallowed.join(', ')} (allowed: ${mutationCfg.allowFields.join(', ')})`)
    }
  }
  if (Array.isArray(mutationCfg.frozenFields)) {
    const frozen = new Set(mutationCfg.frozenFields)
    const touched = changedFields.filter(f => frozen.has(f))
    if (touched.length > 0) {
      violations.push(`frozen field(s) modified: ${touched.join(', ')}`)
    }
  }

  for (const field of INLINE_TEXT_FIELDS) {
    if (parentVariant[field] !== candVariant[field]) {
      const diff = countLineAndCharDiff(parentVariant[field] ?? '', candVariant[field] ?? '')
      changedLines += diff.changedLines
      changedChars += diff.changedChars
    }
  }

  const complexity = candManifest.complexity ?? { totalChars: 0, totalLines: 0, systemChars: 0 }
  if (mutationCfg.maxChangedFiles !== undefined && changedFiles.length > mutationCfg.maxChangedFiles) {
    violations.push(`changedFiles ${changedFiles.length} > maxChangedFiles ${mutationCfg.maxChangedFiles}`)
  }
  if (mutationCfg.maxChangedLines !== undefined && changedLines > mutationCfg.maxChangedLines) {
    violations.push(`changedLines ${changedLines} > maxChangedLines ${mutationCfg.maxChangedLines}`)
  }
  if (mutationCfg.maxChangedChars !== undefined && changedChars > mutationCfg.maxChangedChars) {
    violations.push(`changedChars ${changedChars} > maxChangedChars ${mutationCfg.maxChangedChars}`)
  }
  if (mutationCfg.maxTotalChars !== undefined && complexity.totalChars > mutationCfg.maxTotalChars) {
    violations.push(`totalChars ${complexity.totalChars} > maxTotalChars ${mutationCfg.maxTotalChars}`)
  }
  if (mutationCfg.maxTotalLines !== undefined && complexity.totalLines > mutationCfg.maxTotalLines) {
    violations.push(`totalLines ${complexity.totalLines} > maxTotalLines ${mutationCfg.maxTotalLines}`)
  }
  if (mutationCfg.maxSystemChars !== undefined && complexity.systemChars > mutationCfg.maxSystemChars) {
    violations.push(`systemChars ${complexity.systemChars} > maxSystemChars ${mutationCfg.maxSystemChars}`)
  }

  return {
    passed: violations.length === 0,
    changedFields,
    changedFiles,
    changedLines,
    changedChars,
    totalChars: complexity.totalChars,
    totalLines: complexity.totalLines,
    violations
  }
}

export function diffCandidateSnapshots(candA, candB) {
  if (!candA || typeof candA !== 'object') throw new Error('diffCandidateSnapshots requires candidateA')
  if (!candB || typeof candB !== 'object') throw new Error('diffCandidateSnapshots requires candidateB')

  const manifestA = candA.harness ? verifyHarnessSnapshot(candA) : { files: [], complexity: null }
  const manifestB = candB.harness ? verifyHarnessSnapshot(candB) : { files: [], complexity: null }
  const varA = candA.variant ?? {}
  const varB = candB.variant ?? {}
  const dirA = candA.harness?.dir ?? null
  const dirB = candB.harness?.dir ?? null

  let totalChangedLines = 0
  let totalChangedChars = 0
  const inlineChanges = []
  const changedFields = []

  for (const field of VARIANT_FIELDS) {
    if (field === 'patch') continue
    if (varA[field] === varB[field]) continue
    changedFields.push(field)
    let changedLines = 0
    let changedChars = 0
    if (INLINE_TEXT_FIELDS.includes(field)) {
      const d = countLineAndCharDiff(varA[field] ?? '', varB[field] ?? '')
      changedLines = d.changedLines
      changedChars = d.changedChars
      totalChangedLines += changedLines
      totalChangedChars += changedChars
    }
    inlineChanges.push({
      field,
      before: varA[field] ?? null,
      after: varB[field] ?? null,
      changedLines,
      changedChars
    })
  }

  const filesA = new Map((manifestA.files ?? []).map(f => [f.logicalPath, f]))
  const filesB = new Map((manifestB.files ?? []).map(f => [f.logicalPath, f]))
  const allLogical = [...new Set([...filesA.keys(), ...filesB.keys()])].sort()
  const fileChanges = []
  const changedFiles = []

  for (const logicalPath of allLogical) {
    const fa = filesA.get(logicalPath) ?? null
    const fb = filesB.get(logicalPath) ?? null
    if (fa && fb && fa.sha256 === fb.sha256) continue
    changedFiles.push(logicalPath)
    const status = !fa ? 'added' : (!fb ? 'removed' : 'modified')
    const textA = fa && dirA && existsSync(join(dirA, fa.snapshotRelPath))
      ? readFileSync(join(dirA, fa.snapshotRelPath), 'utf8')
      : ''
    const textB = fb && dirB && existsSync(join(dirB, fb.snapshotRelPath))
      ? readFileSync(join(dirB, fb.snapshotRelPath), 'utf8')
      : ''
    const diff = countLineAndCharDiff(textA, textB)
    totalChangedLines += diff.changedLines
    totalChangedChars += diff.changedChars
    fileChanges.push({
      logicalPath,
      status,
      sha256Before: fa?.sha256 ?? null,
      sha256After: fb?.sha256 ?? null,
      changedLines: diff.changedLines,
      changedChars: diff.changedChars
    })
  }

  if ((varA.patch !== undefined) !== (varB.patch !== undefined) || changedFiles.length > 0) {
    changedFields.push('patch')
  }

  const compA = candA.complexity ?? manifestA.complexity ?? null
  const compB = candB.complexity ?? manifestB.complexity ?? null
  const complexityDelta = compA && compB
    ? {
      totalCharsDelta: (compB.totalChars ?? 0) - (compA.totalChars ?? 0),
      totalLinesDelta: (compB.totalLines ?? 0) - (compA.totalLines ?? 0),
      fileCountDelta: (compB.fileCount ?? 0) - (compA.fileCount ?? 0),
      systemCharsDelta: (compB.systemChars ?? 0) - (compA.systemChars ?? 0)
    }
    : null

  return {
    candidateA: candA.id ?? null,
    candidateB: candB.id ?? null,
    manifestHashA: candA.harness?.manifestHash ?? manifestA.manifestHash ?? null,
    manifestHashB: candB.harness?.manifestHash ?? manifestB.manifestHash ?? null,
    identical: changedFields.length === 0 && changedFiles.length === 0,
    changedFields,
    changedFiles,
    inlineChanges,
    fileChanges,
    totalChangedFiles: changedFiles.length,
    totalChangedLines,
    totalChangedChars,
    complexityDelta
  }
}

function addFrozenFile(map, absPath, role) {
  const full = resolve(absPath)
  if (map.has(full)) return
  if (!isFile(full)) {
    throw new Error(`Frozen eval file not found (${role}): ${full}`)
  }
  const bytes = readFileSync(full)
  map.set(full, {
    path: full,
    role,
    sha256: sha256Hex(bytes),
    bytes: bytes.length
  })
}

function discoverCommandDeps(ev, specDir, map, seenScripts) {
  const cmdBase = ev.cwd && ev.cwd !== 'spec_dir'
    ? (isAbsolute(ev.cwd) ? resolve(ev.cwd) : resolve(specDir, ev.cwd))
    : specDir
  const tokens = Array.isArray(ev.command)
    ? ev.command
    : (typeof ev.command === 'string'
      ? (ev.command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(t => t.replace(/^['"]|['"]$/g, ''))
      : [])
  for (const tok of tokens) {
    if (typeof tok !== 'string' || !tok.trim() || tok.startsWith('-')) continue
    const candidate = isAbsolute(tok) ? resolve(tok) : resolve(cmdBase, tok)
    const fallbackSpec = !isAbsolute(tok) ? resolve(specDir, tok) : null
    const hit = isFile(candidate) ? candidate : (fallbackSpec && isFile(fallbackSpec) ? fallbackSpec : null)
    if (!hit) continue
    const hitExt = extname(hit).toLowerCase()
    if (CODE_EXTS.has(hitExt) || DATA_EXTS.has(hitExt)) {
      const deps = []
      walkTransitiveFiles(hit, deps, seenScripts)
      for (const dep of deps) addFrozenFile(map, dep, `evaluator:${ev.id}:dep`)
    } else if (!tok.includes(' ')) {
      addFrozenFile(map, hit, `evaluator:${ev.id}:arg`)
    }
  }
}

function freezeSpecAndDeps(specPath, map) {
  const absSpec = resolve(specPath)
  addFrozenFile(map, absSpec, 'spec')
  let parsed = null
  try {
    const raw = readFileSync(absSpec, 'utf8').replace(/^\uFEFF/, '')
    parsed = /\.json$/i.test(absSpec) ? JSON.parse(raw) : parseYaml(raw)
  } catch {
    return
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.evaluators)) return
  const specDir = dirname(absSpec)
  const seenScripts = new Set()
  for (const ev of parsed.evaluators) {
    if (!isPlainObject(ev)) continue
    if (ev.type === 'command' && Array.isArray(ev.overlay)) {
      for (const ov of ev.overlay) {
        if (!ov?.from) continue
        const fromAbs = isAbsolute(ov.from) ? resolve(ov.from) : resolve(specDir, ov.from)
        if (isFile(fromAbs)) {
          addFrozenFile(map, fromAbs, `evaluator:${ev.id}:overlay`)
        } else if (isDir(fromAbs)) {
          const nested = []
          const seen = new Set()
          walkDirectoryFiles(fromAbs, nested, seen)
          for (const f of nested) addFrozenFile(map, f, `evaluator:${ev.id}:overlay`)
        }
      }
    }
    if ((ev.type === 'command' || ev.type === 'external') && ev.command) {
      discoverCommandDeps(ev, specDir, map, seenScripts)
    }
  }
}

export function buildEvalFreezeManifest(config, { baseDir, extraSpecs = [], includeHoldout = true } = {}) {
  const fileMap = new Map()
  const specPaths = [
    ...(config.tasks ?? []).map(t => t.spec),
    ...(config.validation?.tasks ?? []).map(t => t.spec),
    ...(includeHoldout ? (config.holdout?.tasks ?? []).map(t => t.spec) : []),
    ...extraSpecs
  ]
  for (const sp of specPaths) {
    if (typeof sp === 'string' && sp.trim()) freezeSpecAndDeps(sp, fileMap)
  }
  const aggPaths = [
    config.aggregateConfig,
    config.canary?.aggregateConfig,
    config.validation?.aggregateConfig,
    ...(includeHoldout ? [config.holdout?.aggregateConfig] : [])
  ]
  for (const agg of aggPaths) {
    if (typeof agg === 'string' && agg.trim()) addFrozenFile(fileMap, agg, 'aggregateConfig')
  }
  for (const extra of config.mutation?.extraFrozenFiles ?? []) {
    const abs = isAbsolute(extra) ? resolve(extra) : resolve(baseDir, extra)
    if (isFile(abs)) {
      addFrozenFile(fileMap, abs, 'extraFrozenFile')
    } else if (isDir(abs)) {
      const nested = []
      const seen = new Set()
      walkDirectoryFiles(abs, nested, seen)
      for (const f of nested) addFrozenFile(fileMap, f, 'extraFrozenFile')
    } else {
      throw new Error(`Frozen extra file/directory not found: ${abs}`)
    }
  }

  const files = [...fileMap.values()].sort((a, b) => a.path.localeCompare(b.path))
  return {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    filesHash: sha256Hex(Buffer.from(JSON.stringify(files.map(f => ({ path: f.path, sha256: f.sha256 }))))),
    files
  }
}

function collectHoldoutEvalFiles(holdout) {
  const fileMap = new Map()
  for (const task of holdout.tasks ?? []) {
    if (typeof task.spec !== 'string' || !task.spec.trim()) continue
    const abs = resolve(task.spec)
    if (isFile(abs)) {
      freezeSpecAndDeps(abs, fileMap)
    } else {
      fileMap.set(abs, { path: abs, role: 'spec', missing: true })
    }
  }
  if (typeof holdout.aggregateConfig === 'string' && holdout.aggregateConfig.trim()) {
    const abs = resolve(holdout.aggregateConfig)
    if (isFile(abs)) {
      addFrozenFile(fileMap, abs, 'aggregateConfig')
    } else {
      fileMap.set(abs, { path: abs, role: 'aggregateConfig', missing: true })
    }
  }
  return [...fileMap.values()].sort((a, b) => a.path.localeCompare(b.path))
}

export function computeHoldoutHash(holdout, { candidate = null, seedCandidate = null } = {}) {
  const evalFiles = collectHoldoutEvalFiles(holdout)
  const evalFilesHash = sha256Hex(
    Buffer.from(JSON.stringify(evalFiles.map(e => ({ path: e.path, sha256: e.sha256 ?? null, missing: Boolean(e.missing) }))))
  )
  return hashObject({
    holdout: {
      ...(holdout.project !== undefined && { project: holdout.project }),
      tasks: holdout.tasks,
      repeats: holdout.repeats,
      admission: holdout.admission,
      aggregateConfig: holdout.aggregateConfig
    },
    evalFilesHash,
    candidateManifestHash: candidate?.harness?.manifestHash ?? null,
    seedManifestHash: seedCandidate?.harness?.manifestHash ?? null
  })
}

export function computeHoldoutDatasetHash(holdout) {
  const evalFiles = collectHoldoutEvalFiles(holdout)
  const evalFilesHash = sha256Hex(
    Buffer.from(JSON.stringify(evalFiles.map(e => ({ path: e.path, sha256: e.sha256 ?? null, missing: Boolean(e.missing) }))))
  )
  const normalizedTasks = [...(holdout.tasks ?? [])]
    .map(t => ({
      id: t.id,
      sessionId: t.sessionId,
      at: t.at ?? null,
      turn: t.turn ?? null,
      targetMode: t.targetMode ?? 'root',
      specSha256: t.spec ? (evalFiles.find(e => e.path === resolve(t.spec))?.sha256 ?? null) : null
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  return `sha256:${hashObject({
    ...(holdout.project !== undefined && { project: holdout.project }),
    tasks: normalizedTasks,
    evalFilesHash
  })}`
}

export function verifyEvalFreeze(freezeManifest) {
  if (!freezeManifest || !Array.isArray(freezeManifest.files)) return
  for (const entry of freezeManifest.files) {
    if (!isFile(entry.path)) {
      const err = new Error(`Eval freeze violation: frozen file missing (${entry.role}): ${entry.path}`)
      err.code = 'EVAL_FREEZE_VIOLATION'
      throw err
    }
    const actual = sha256Hex(readFileSync(entry.path))
    if (actual !== entry.sha256) {
      const err = new Error(`Eval freeze violation: frozen file modified (${entry.role}): ${entry.path}`)
      err.code = 'EVAL_FREEZE_VIOLATION'
      throw err
    }
  }
}
