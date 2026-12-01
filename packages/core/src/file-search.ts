import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { access, open, opendir, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { MAX_FILE_MATCHES, type ProjectFileMatch, type ProjectFileTarget, type RpcResult, type ScopedProjectFileMatch } from '@antumi/protocol'
import { gitOrNull } from './git-changes'

const MAX_MATCHES = 20
// Each keystroke in the @ menu asks again; a listing this fresh is answered from memory.
const LISTING_TTL_MS = 5_000
// A folder git does not know is walked, but only so far.
const MAX_WALKED = 5_000
const UNWALKED = new Set(['node_modules'])

// Files under these folders that a name refers to: the name as written, or the tail of a longer
// path. Only what git knows or would add (tracked, or untracked and not ignored), so node_modules
// and build output stay out. The shallowest match comes first: `src/a.json` over `src/x/y/a.json`.
export async function findFiles(roots: readonly string[], name: string): Promise<string[]> {
  const tail = name.replace(/^\.\//, '').replace(/^\/+/, '')
  if (!tail) return []
  const found = await Promise.all(roots.map(async (root) => {
    const listed = await gitOrNull(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
    if (listed === null) return []
    return listed.split('\0')
      .filter((file) => file === tail || file.endsWith(`/${tail}`))
      .map((file) => path.join(root, file))
  }))
  const unique = [...new Set(found.flat())]
  return unique
    .sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length || a.localeCompare(b))
    .slice(0, MAX_MATCHES)
}

type Listing = { files: string[]; directories: string[] }
const listings = new Map<string, { at: number; listing: Promise<Listing> }>()

// The files and folders of each root that fuzzily match `query`, best first: the query starting a
// name, then inside a name, then inside the path, then its letters spread along a name in order
// (along the whole path, nearly everything would match); within each, the shallowest and shortest. An empty query gives each root's top level, folders first.
export async function searchFiles(roots: readonly string[], query: string): Promise<ProjectFileMatch[]> {
  const needle = query.trim().replace(/^\.\//, '').toLowerCase()
  const found = await Promise.all(roots.map(async (root) => {
    const { files, directories } = await listingOf(root)
    const entries = [
      ...directories.map((relative) => ({ relative, kind: 'directory' as const })),
      ...files.map((relative) => ({ relative, kind: 'file' as const }))
    ]
    return entries.flatMap((entry) => {
      const tier = needle ? matchTier(entry.relative.toLowerCase(), needle) : entry.relative.includes('/') ? null : entry.kind === 'directory' ? 0 : 1
      return tier === null ? [] : [{ match: { path: path.join(root, entry.relative), root, relative: entry.relative, kind: entry.kind }, tier }]
    })
  }))
  const seen = new Set<string>()
  return found.flat()
    .sort((a, b) => a.tier - b.tier || depth(a.match.relative) - depth(b.match.relative)
      || a.match.relative.length - b.match.relative.length || a.match.relative.localeCompare(b.match.relative))
    .map((each) => each.match)
    .filter((match) => !seen.has(match.path) && seen.add(match.path))
    .slice(0, MAX_FILE_MATCHES)
}

function resolvedPath(file: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return path.posix.resolve(file)
  return path.win32.resolve(file).replace(/^[A-Z](?=:)/, (drive) => drive.toLowerCase())
}

// Windows can have case-sensitive directories. Only the drive letter ignores case.
export function pathIsWithin(root: string, file: string, platform: NodeJS.Platform = process.platform): boolean {
  const sep = platform === 'win32' ? path.win32.sep : path.posix.sep
  const folder = resolvedPath(root, platform)
  const prefix = folder.endsWith(sep) ? folder : folder + sep
  const target = resolvedPath(file, platform)
  return target.length > prefix.length && target.startsWith(prefix)
}

export function matchesWorkspaceFile(workspace: string, relative: string, file: string, platform: NodeJS.Platform = process.platform): boolean {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const components = relative.split(platform === 'win32' ? /[\\/]/ : '/')
  return !relative.includes('\0') && !paths.parse(relative).root && !components.includes('..') &&
    resolvedPath(paths.resolve(workspace, relative), platform) === resolvedPath(file, platform)
}

function fileIdentity(real: string, info: BigIntStats): string | null {
  if (info.ino === 0n || info.birthtimeNs === 0n) return null
  // Content edits do not change the referenced object. The birth time also guards against reused inodes.
  return createHash('sha256').update(JSON.stringify([real, String(info.dev), String(info.ino), String(info.birthtimeNs)])).digest('hex').slice(0, 32)
}

type Verification = RpcResult<'conversations.validateProjectFiles'>['status']
type FileProblem = Exclude<Verification, 'valid' | 'workspace-changed'>

function fileProblem(error: unknown): FileProblem {
  if (!(error instanceof Error) || !('code' in error)) return 'unknown'
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return 'missing'
  if (error.code === 'EACCES' || error.code === 'EPERM') return 'denied'
  return 'unknown'
}

async function readRoot(root: string) {
  try {
    const real = await realpath(root)
    const info = await stat(real, { bigint: true })
    if (!info.isDirectory()) return { problem: 'changed' as const }
    return { real, identity: fileIdentity(real, info) }
  } catch (error) {
    return { problem: fileProblem(error) }
  }
}

async function readTarget(root: string, target: Pick<ProjectFileMatch, 'path' | 'kind'>) {
  try {
    const real = await realpath(target.path)
    if (!pathIsWithin(root, real)) return { problem: 'outside' as const }
    const info = await stat(real, { bigint: true })
    const identity = fileIdentity(real, info)
    const unchanged = async () => {
      const current = await realpath(target.path)
      return current === real && fileIdentity(current, await stat(current, { bigint: true })) === identity
    }
    if (target.kind === 'directory') {
      if (!info.isDirectory()) return { problem: 'changed' as const }
      const dir = await opendir(real)
      await dir.close()
      if (process.platform !== 'win32') await access(real, constants.X_OK)
      return await unchanged() ? { identity } : { problem: 'changed' as const }
    }
    if (!info.isFile()) return { problem: 'changed' as const }
    const mode = process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
    const file = await open(real, mode)
    try {
      const readable = await file.stat({ bigint: true })
      if (!readable.isFile() || fileIdentity(real, readable) !== identity || !await unchanged()) return { problem: 'changed' as const }
      return { identity }
    } finally {
      await file.close()
    }
  } catch (error) {
    return { problem: fileProblem(error) }
  }
}

// Search results may include tracked symlinks or paths that disappeared since the cached listing.
export async function searchScopedFiles(roots: readonly string[], query: string): Promise<ScopedProjectFileMatch[]> {
  const matches = await searchFiles(roots, query)
  const resolved = new Map(roots.map((root) => [root, readRoot(root)]))
  const picked = await Promise.all(matches.map(async (match) => {
    const root = await resolved.get(match.root)
    if (!root || root.problem) return null
    const target = await readTarget(root.real, match)
    if (target.problem) return null
    return root.identity && target.identity ? { ...match, identity: root.identity + target.identity } : match
  }))
  return picked.filter((match) => match !== null)
}

export async function validateScopedFiles(roots: readonly string[], workspace: string | undefined, targets: readonly ProjectFileTarget[], alias?: string): Promise<Verification> {
  if (alias !== undefined && (!path.isAbsolute(alias) || alias.includes('\0'))) return 'outside'
  const resolved = new Map<string, ReturnType<typeof readRoot>>()
  let aliasRoot: ReturnType<typeof readRoot> | undefined
  for (const target of targets) {
    if (!path.isAbsolute(target.path) || target.path.includes('\0')) return 'outside'
    if (target.relative !== null && (!workspace || !matchesWorkspaceFile(workspace, target.relative, target.path))) return 'workspace-changed'
    if (alias !== undefined && (target.relative !== null || !pathIsWithin(alias, target.path))) return 'outside'
    const candidates = alias === undefined ? roots.filter((root) => pathIsWithin(root, target.path)) : roots
    if (!candidates.length) return 'outside'
    const aliased = alias === undefined ? null : await (aliasRoot ??= readRoot(alias))
    if (aliased && !aliased.identity) return 'outside'
    let status: Verification = aliased ? 'outside' : 'changed'
    for (const candidate of candidates) {
      let root = resolved.get(candidate)
      if (!root) {
        root = readRoot(candidate)
        resolved.set(candidate, root)
      }
      const location = await root
      // An alias must resolve to the same directory as an approved root.
      if (aliased && aliased.identity !== location.identity) continue
      if (location.problem) { status = location.problem; continue }
      if (!location.identity) { status = 'unknown'; continue }
      // If an approved root itself has been swapped, don't resolve targets below its new location.
      if (location.identity !== target.identity.slice(0, 32)) { status = 'changed'; continue }
      const current = await readTarget(location.real, target)
      status = current.problem ?? (!current.identity ? 'unknown' : location.identity + current.identity === target.identity ? 'valid' : 'changed')
      if (status === 'valid') {
        const latest = await readRoot(candidate)
        status = latest.problem ?? (!latest.identity ? 'unknown' : latest.identity === location.identity ? 'valid' : 'changed')
      }
      if (status === 'valid' && alias !== undefined) {
        const latest = await readRoot(alias)
        if (latest.identity !== location.identity) status = 'changed'
      }
      break
    }
    if (status !== 'valid') return status
  }
  return 'valid'
}

function matchTier(relative: string, needle: string): number | null {
  const name = relative.slice(relative.lastIndexOf('/') + 1)
  if (name.startsWith(needle)) return 0
  if (name.includes(needle)) return 1
  if (relative.includes(needle)) return 2
  let at = 0
  for (const char of name) {
    if (char === needle[at]) at += 1
    if (at === needle.length) return 3
  }
  return null
}

function depth(relative: string): number {
  return relative.split('/').length
}

function listingOf(root: string): Promise<Listing> {
  const cached = listings.get(root)
  if (cached && Date.now() - cached.at < LISTING_TTL_MS) return cached.listing
  const listing = listRoot(root)
  listings.set(root, { at: Date.now(), listing })
  listing.catch(() => listings.delete(root))
  return listing
}

// What git knows or would add, so ignored output stays out; a folder outside git is walked instead.
async function listRoot(root: string): Promise<Listing> {
  const listed = await gitOrNull(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
  const files = listed === null ? await walk(root) : listed.split('\0').filter(Boolean)
  const directories = new Set<string>()
  for (const file of files) {
    for (let slash = file.indexOf('/'); slash > 0; slash = file.indexOf('/', slash + 1)) directories.add(file.slice(0, slash))
  }
  return { files, directories: [...directories] }
}

// Breadth first, skipping dot folders and node_modules, so a huge folder still lists its top.
async function walk(root: string): Promise<string[]> {
  const files: string[] = []
  const queue = ['']
  let seen = 0
  for (let folder = queue.shift(); folder !== undefined && seen < MAX_WALKED; folder = queue.shift()) {
    const entries = await readdir(path.join(root, folder), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.name.startsWith('.') || seen >= MAX_WALKED) continue
      seen += 1
      const relative = folder ? `${folder}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!UNWALKED.has(entry.name)) queue.push(relative)
      } else if (entry.isFile()) {
        files.push(relative)
      }
    }
  }
  return files
}
