import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { expect, it, vi } from 'vitest'
import { createRpcClient, type Conversation, type MobileAccess } from '@antumi/protocol'
import { Rejection } from './rejection'
import { createRpcHandlers } from './rpc-handlers'
import { matchesWorkspaceFile, pathIsWithin, searchScopedFiles, validateScopedFiles } from './file-search'
import { startRpcServer } from './rpc-server'

const deniedPath = vi.hoisted(() => new Set<string>())
const unreadablePath = vi.hoisted(() => new Set<string>())
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    open: async (file: string, mode: number) => {
      if (deniedPath.has(file)) throw Object.assign(new Error('denied fixture'), { code: 'EACCES' })
      if (unreadablePath.has(file)) throw Object.assign(new Error('unreadable fixture'), { code: 'EIO' })
      return fs.open(file, mode)
    }
  }
})

it('limits paired file searches to the selected projects or the stored conversation checkout', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'antumi-phone-files-'))
  const recent = path.join(root, 'recent')
  const checkout = path.join(root, 'checkout')
  const outside = path.join(root, 'outside')
  const id = '21d98f36-e912-44ca-b990-bbac0f48895b'
  const conversation: Conversation = {
    id, taskId: 'task', title: 'Fixture', titleLocked: true, agent: 'codex', workspacePath: checkout, projectPaths: [checkout],
    managedWorkspace: true, sessionId: null, createdAt: 0, updatedAt: 0
  }
  const ignored = null as never
  const accepted = vi.fn()
  let verifyQueued: (id: string, proof: import('./chat-driver').PhoneFileProof) => Promise<void>
  const mobile = { operatingPairing: () => 1 } as never
  const handlers = createRpcHandlers(
    { setGitGuard: vi.fn(), setBranchNamer: vi.fn(), checkChatSend: vi.fn(), isLaunching: () => false } as never,
    {
      get: (key: string) => { if (key !== id) throw new Rejection('conversation-not-found'); return conversation },
      attend: vi.fn(),
      send: async (...args: unknown[]) => {
        const proof = args[10]
        if (proof) await verifyQueued(id, proof as import('./chat-driver').PhoneFileProof)
        accepted(...args)
      },
      setPhoneFileVerifier: (verify: typeof verifyQueued) => { verifyQueued = verify },
      setGitGuard: vi.fn(), setGitPreparation: vi.fn(), setTitleGenerator: vi.fn()
    } as never,
    { recent: () => [recent] } as never, ignored, ignored, ignored, {} as never, ignored,
    ignored, { setGitRemoval: vi.fn() } as never, ignored, ignored, ignored, { mark: vi.fn(), cancelFor: vi.fn() } as never,
    ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored,
    ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored,
    mobile
  )
  const sockets: WebSocket[] = []
  const server = await startRpcServer({ port: 0, token: 'fixture', handlers })
  const connect = async (access: MobileAccess) => {
    const socket = new WebSocket('ws://127.0.0.1:' + server.port + '/?token=fixture')
    sockets.push(socket)
    await once(socket, 'open')
    const connection = [...server.connections].at(-1)!
    connection.mobile = { access, deviceId: access }
    const rpc = createRpcClient((frame) => socket.send(frame))
    socket.on('message', (frame) => rpc.receive(frame.toString()))
    return rpc
  }
  try {
    await Promise.all([recent, checkout, outside].map(async (dir) => {
      await mkdir(dir)
      await writeFile(path.join(dir, path.basename(dir) + '.md'), 'fixture')
    }))
    const folder = path.join(checkout, 'docs')
    await mkdir(folder)
    await writeFile(path.join(folder, 'readme.md'), 'fixture')
    const phone = await connect('operate')
    const viewer = await connect('view')
    const search = { scope: { kind: 'new' as const, projectPaths: [recent] }, query: '' }
    await expect(phone.call('conversations.searchProjectFiles', search)).resolves.toMatchObject([
      { root: recent, path: path.join(recent, 'recent.md'), relative: 'recent.md', kind: 'file' }
    ])
    await expect(viewer.call('conversations.searchProjectFiles', search)).rejects.toMatchObject({ reason: 'mobile-not-allowed' })
    await expect(phone.call('projects.searchFiles', { roots: [outside], query: '' })).rejects.toMatchObject({ reason: 'mobile-not-allowed' })
    await expect(phone.call('conversations.searchProjectFiles', { ...search, scope: { ...search.scope, projectPaths: [recent, outside] } })).rejects.toMatchObject({ reason: 'mobile-project-not-recent' })
    const existing = { scope: { kind: 'conversation' as const, id }, query: 'checkout.md' }
    await expect(phone.call('conversations.searchProjectFiles', existing)).resolves.toMatchObject([
      { root: checkout, path: path.join(checkout, 'checkout.md'), relative: 'checkout.md', kind: 'file' }
    ])
    const [picked] = await phone.call('conversations.searchProjectFiles', existing)
    expect(picked?.identity).toMatch(/^[a-f0-9]{64}$/)
    const { path: selected, relative, kind, identity } = picked!
    const verify = { scope: existing.scope, workspace: checkout, targets: [{ path: selected, relative, kind, identity: identity! }] }
    const send = {
      id, text: relative, references: [{ start: 0, end: relative.length, target: { path: selected, relative, kind } }],
      projectFileVerification: { workspace: checkout, selections: [{ identity: identity! }] }
    }
    await expect(phone.call('conversations.validateProjectFiles', verify)).resolves.toEqual({ status: 'valid' })
    await writeFile(selected, 'edited contents, same file')
    await expect(phone.call('conversations.validateProjectFiles', verify)).resolves.toEqual({ status: 'valid' })
    await expect(phone.call('conversations.send', send)).resolves.toEqual({ ok: true })
    await expect(phone.call('conversations.send', { ...send, projectFileVerification: undefined })).rejects.toMatchObject({ reason: 'project-file-proof-required' })
    await expect(phone.call('conversations.send', { ...send, text: 'different-file.md' })).rejects.toMatchObject({ reason: 'project-file-changed' })
    await expect(viewer.call('conversations.send', send)).rejects.toMatchObject({ reason: 'mobile-not-allowed' })
    unreadablePath.add(selected)
    await expect(phone.call('conversations.send', send)).rejects.toMatchObject({ reason: 'project-file-unknown' })
    unreadablePath.clear()
    deniedPath.add(selected)
    await expect(phone.call('conversations.validateProjectFiles', verify)).resolves.toEqual({ status: 'denied' })
    deniedPath.clear()
    await expect(viewer.call('conversations.validateProjectFiles', verify)).rejects.toMatchObject({ reason: 'mobile-not-allowed' })
    await expect(phone.call('conversations.validateProjectFiles', { ...verify, scope: { ...search.scope, projectPaths: [outside] } }))
      .rejects.toMatchObject({ reason: 'mobile-project-not-recent' })
    await expect(phone.call('conversations.validateProjectFiles', {
      ...verify, targets: [{ ...verify.targets[0]!, path: path.join(outside, 'outside.md'), relative: null }]
    })).resolves.toEqual({ status: 'outside' })
    await expect(phone.call('conversations.validateProjectFiles', { ...verify, targets: [{ ...verify.targets[0]!, relative: '../outside/outside.md' }] }))
      .resolves.toEqual({ status: 'workspace-changed' })
    await expect(phone.call('conversations.validateProjectFiles', { ...verify, scope: { ...existing.scope, roots: [outside] } } as typeof verify))
      .rejects.toMatchObject({ code: -32602 })

    await rename(selected, path.join(checkout, 'moved.md'))
    await expect(phone.call('conversations.validateProjectFiles', verify)).resolves.toEqual({ status: 'missing' })
    await writeFile(selected, 'replacement')
    await expect(phone.call('conversations.validateProjectFiles', verify)).resolves.toEqual({ status: 'changed' })
    await expect(phone.call('conversations.send', send)).rejects.toMatchObject({ reason: 'project-file-changed' })
    expect(accepted).toHaveBeenCalledTimes(1)
    await rm(selected)
    await expect(phone.call('conversations.validateProjectFiles', verify)).resolves.toEqual({ status: 'missing' })

    const matches = await phone.call('conversations.searchProjectFiles', { ...existing, query: 'docs' })
    const dir = matches.find((match) => match.path === folder)
    expect(dir?.kind).toBe('directory')
    const dirVerify = { scope: existing.scope, targets: [{ path: dir!.path, kind: dir!.kind, relative: null, identity: dir!.identity! }] }
    await expect(phone.call('conversations.validateProjectFiles', dirVerify)).resolves.toEqual({ status: 'valid' })
    await rename(dir!.path, dir!.path + '-old')
    await mkdir(dir!.path)
    await expect(phone.call('conversations.validateProjectFiles', dirVerify)).resolves.toEqual({ status: 'changed' })
    conversation.workspacePath = outside
    conversation.projectPaths = [outside]
    await expect(phone.call('conversations.validateProjectFiles', verify)).resolves.toEqual({ status: 'workspace-changed' })
    conversation.workspacePath = checkout
    conversation.projectPaths = [checkout]
    const escaped = path.join(checkout, 'escape')
    await symlink(outside, escaped, 'junction')
    await expect(phone.call('conversations.validateProjectFiles', {
      ...verify, targets: [{ ...verify.targets[0]!, path: path.join(escaped, 'outside.md'), relative: null }]
    })).resolves.toEqual({ status: 'outside' })
    conversation.channel = { channelId: crypto.randomUUID(), platform: 'slack', place: 'fixture', asker: 'fixture' }
    await expect(phone.call('conversations.searchProjectFiles', existing)).rejects.toMatchObject({ reason: 'channel-managed' })
    await expect(phone.call('conversations.validateProjectFiles', verify)).rejects.toMatchObject({ reason: 'channel-managed' })
    await expect(phone.call('conversations.searchProjectFiles', { ...existing, scope: { ...existing.scope, id: crypto.randomUUID() } })).rejects.toMatchObject({ reason: 'conversation-not-found' })
  } finally {
    deniedPath.clear()
    unreadablePath.clear()
    for (const socket of sockets) socket.terminate()
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('checks Windows path components without case-folding directory names', () => {
  expect(pathIsWithin('C:\\repo\\Case', 'C:\\repo\\case\\file.md', 'win32')).toBe(false)
  expect(pathIsWithin('C:\\repo\\Case', 'C:\\repo\\Case\\file.md', 'win32')).toBe(true)
  expect(pathIsWithin('C:\\repo\\Case', 'c:\\repo\\Case\\file.md', 'win32')).toBe(true)
  expect(matchesWorkspaceFile('C:\\repo', 'case\\file.md', 'C:\\repo\\Case\\file.md', 'win32')).toBe(false)
  expect(matchesWorkspaceFile('C:\\repo', 'Case/file.md', 'c:\\repo\\Case\\file.md', 'win32')).toBe(true)
  expect(matchesWorkspaceFile('C:\\repo', 'C:Case/file.md', 'C:\\repo\\Case\\file.md', 'win32')).toBe(false)
  expect(matchesWorkspaceFile('/repo', 'part\\name.md', '/repo/part\\name.md', 'linux')).toBe(true)
  expect(matchesWorkspaceFile('/repo', 'part/name.md', '/repo/part\\name.md', 'linux')).toBe(false)
  expect(matchesWorkspaceFile('/repo', 'link/../file.md', '/repo/file.md', 'linux')).toBe(false)
})

it('blocks a case-sensitive Windows sibling when only the differently-cased root is authorized', async (context) => {
  if (process.platform !== 'win32') context.skip('requires Windows directory case sensitivity')
  const parent = await mkdtemp(path.join(tmpdir(), 'antumi-case-sensitive-'))
  const root = path.join(parent, 'Case')
  const sibling = path.join(parent, 'case')
  try {
    try {
      execFileSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', parent, 'enable'], { stdio: 'ignore' })
    } catch {
      context.skip('fsutil could not enable case sensitivity for the fixture directory')
    }
    await mkdir(root)
    try {
      await mkdir(sibling)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') context.skip('the filesystem did not create distinct case-sensitive siblings')
      throw error
    }
    await writeFile(path.join(sibling, 'secret.md'), 'fixture')
    const [match] = await searchScopedFiles([sibling], 'secret')
    expect(match?.identity).toBeDefined()
    await expect(validateScopedFiles([root], root, [{
      path: match!.path, relative: null, kind: 'file', identity: match!.identity!
    }])).resolves.toBe('outside')
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})
