import { renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { base64Url } from '@antumi/protocol'
import { expect, it, vi } from 'vitest'
import { mobileCreateFixture } from '../../core/src/mobile-create.test-fixture'

const transport = vi.hoisted(() => vi.fn())
const app = vi.hoisted(() => ({
  currentState: 'active', listeners: new Set(),
  addEventListener(_name, onChange) { this.listeners.add(onChange); return { remove: () => this.listeners.delete(onChange) } }
}))
vi.mock('@antumi/protocol/mobile', async (original) => ({ ...await original(), connectMobile: transport }))
vi.mock('react-native', () => ({ AppState: app, Platform: { OS: 'android' } }))
vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }))
vi.mock('expo-application', () => ({ nativeApplicationVersion: '0.1' }))
vi.mock('expo-device', () => ({ deviceName: 'Phone' }))
vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }))
vi.mock('./android-connection', () => ({
  androidNotices: { clear() {}, clearComputer() {} },
  backgroundService: { available: false, listen() {}, stop() {} },
  scheduleLink(callback, delay) {
    const timer = setTimeout(callback, delay)
    return () => clearTimeout(timer)
  }
}))
const files = vi.hoisted(() => new Map())
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'fixture',
  getItemAsync: async () => null,
  setItemAsync: async () => {}
}))
vi.mock('expo-file-system', () => ({
  Paths: { document: 'fixture' },
  File: class {
    constructor(root, name) { this.path = root + '/' + name }
    get exists() { return files.has(this.path) }
    textSync() { return files.get(this.path) }
    async text() { return this.textSync() }
    writeSync(body) { files.set(this.path, body) }
    async write(body) { this.writeSync(body) }
    delete() { files.delete(this.path) }
  }
}))

const computer = {
  key: base64Url.encode(new Uint8Array(32)), name: 'Computer', port: 8000, hosts: ['localhost'], bridges: [],
  deviceId: 'phone', access: 'operate', pairedAt: 1, lastOnlineAt: null
}
async function reopen(core) {
  vi.resetModules()
  const session = await import('./session')
  await session.boot()
  session.useSession.setState({ computers: [computer] })
  const link = await core.open()
  transport.mockResolvedValueOnce(link)
  await session.connect(computer.key)
  return { session, link }
}

it('maps the original project to the first file send from a new worktree', async () => {
  files.clear()
  const fixture = mobileCreateFixture()
  const core = await fixture.serve()
  let phone
  try {
    phone = await reopen(core)
    const draftId = phone.session.NEW_CONVERSATION_DRAFT
    writeFileSync(path.join(fixture.project, 'notes.md'), 'present only in the original project')
    const [file] = await phone.link.call('conversations.searchProjectFiles', { scope: { kind: 'new', projectPaths: [fixture.project] }, query: 'notes' })
    phone.session.setDraftText(draftId, 'Read @notes')
    phone.session.pickDraftFile(draftId, 'Read @notes', { start: 5, end: 11 }, file, 'codex', fixture.project)
    const id = await phone.session.startConversation({ agent: 'codex', projectPaths: [fixture.project], worktree: true, permissionMode: 'ask' })
    expect(id).toBeTruthy()
    const { workspacePath } = core.list().find((chat) => chat.id === id)
    expect(workspacePath).not.toBe(fixture.project)
    expect(core.worktrees()).toHaveLength(2)
    await vi.waitFor(() => expect(fixture.promptWrites(), phone.session.useSession.getState().notice ?? undefined).toHaveLength(1))
    const create = core.requests.find(({ method }) => method === 'conversations.create').params
    const send = core.requests.find(({ method }) => method === 'conversations.send').params
    expect(send).toMatchObject({ id, ref: create.firstMessageRef, text: 'Read ' + file.path,
      projectFileVerification: { workspace: workspacePath, selections: [{ source: fixture.project, identity: file.identity }] } })
  } finally {
    await phone?.session.disconnect()
    await core.stop()
    fixture.cleanup()
  }
})

it('sends a file picked from a registered directory alias in a new chat without a worktree', async () => {
  files.clear()
  const fixture = mobileCreateFixture()
  const alias = fixture.projectAlias()
  const core = await fixture.serve()
  let phone
  try {
    phone = await reopen(core)
    const draftId = phone.session.NEW_CONVERSATION_DRAFT
    writeFileSync(path.join(fixture.project, 'notes.md'), 'fixture')
    const [file] = await phone.link.call('conversations.searchProjectFiles', { scope: { kind: 'new', projectPaths: [alias] }, query: 'notes' })
    expect(file).toMatchObject({ root: alias, path: path.join(alias, 'notes.md'), identity: expect.stringMatching(/^[a-f0-9]{64}$/) })
    phone.session.setDraftText(draftId, 'Read @notes')
    phone.session.pickDraftFile(draftId, 'Read @notes', { start: 5, end: 11 }, file, 'codex', alias)
    const id = await phone.session.startConversation({ agent: 'codex', projectPaths: [alias], worktree: false, permissionMode: 'ask' })
    expect(id, phone.session.useSession.getState().notice ?? undefined).toBeTruthy()
    expect(core.list()).toContainEqual(expect.objectContaining({ id, workspacePath: fixture.project, projectPaths: [fixture.project] }))
    expect(core.worktrees()).toHaveLength(1)
    await vi.waitFor(() => expect(fixture.promptWrites(), phone.session.useSession.getState().notice ?? undefined).toHaveLength(1))
    expect(core.requests.filter(({ method }) => method === 'conversations.searchProjectFiles')).toHaveLength(1)
    expect(core.requests.find(({ method }) => method === 'conversations.send').params).toMatchObject({
      id, text: 'Read ' + file.path,
      projectFileVerification: { workspace: fixture.project, selections: [{ source: alias, identity: file.identity }] }
    })
  } finally {
    await phone?.session.disconnect()
    await core.stop()
    fixture.cleanup()
  }
})

it('keeps file scope and worktree creation credentials bound to the chat at the RPC boundary', async () => {
  const fixture = mobileCreateFixture()
  const alias = fixture.projectAlias()
  const other = fixture.anotherProject()
  const core = await fixture.serve()
  try {
    const phone = await core.open()
    const viewer = await core.open(undefined, false, 'viewer')
    const otherPhone = await core.open(undefined, false, 'other-phone')
    writeFileSync(path.join(fixture.project, 'notes.md'), 'fixture')
    writeFileSync(path.join(other, 'notes.md'), 'other project')
    const pick = async (project) => {
      const [file] = await phone.call('conversations.searchProjectFiles', { scope: { kind: 'new', projectPaths: [project] }, query: 'notes' })
      return { path: file.path, kind: file.kind, relative: null, identity: file.identity }
    }
    const [aliased, original, outside] = await Promise.all([pick(alias), pick(fixture.project), pick(other)])
    const firstMessageRef = crypto.randomUUID()
    const options = { agent: 'codex', projectPaths: [fixture.project], deferStart: true, permissionMode: 'ask' }
    const ordinary = await phone.call('conversations.create', options)
    const checkout = await phone.call('conversations.create', { ...options, worktree: true, firstMessageRef })
    const verify = (chat, file, source, ref) => ({
      scope: { kind: 'conversation', id: chat.id }, workspace: chat.workspacePath,
      firstMessage: { source, ...(ref ? { ref } : {}) }, targets: [file]
    })
    const send = (chat, file, source, ref) => ({
      id: chat.id, text: file.path, ref, references: [{ start: 0, end: file.path.length, target: { kind: file.kind, path: file.path, relative: null } }],
      projectFileVerification: { workspace: chat.workspacePath, selections: [{ source, identity: file.identity }] }
    })
    await expect(phone.call('conversations.validateProjectFiles', verify(ordinary, outside, other))).resolves.toEqual({ status: 'outside' })
    await expect(viewer.call('conversations.validateProjectFiles', verify(ordinary, aliased, alias))).rejects.toMatchObject({ reason: 'mobile-not-allowed' })
    await expect(viewer.call('conversations.send', send(ordinary, aliased, alias, crypto.randomUUID()))).rejects.toMatchObject({ reason: 'mobile-not-allowed' })
    await expect(phone.call('conversations.validateProjectFiles', verify(checkout, original, fixture.project, firstMessageRef))).resolves.toEqual({ status: 'valid' })
    const unrelatedRef = crypto.randomUUID()
    await expect(phone.call('conversations.validateProjectFiles', verify(checkout, original, fixture.project, unrelatedRef))).resolves.toEqual({ status: 'outside' })
    await expect(otherPhone.call('conversations.validateProjectFiles', verify(checkout, original, fixture.project, firstMessageRef))).resolves.toEqual({ status: 'outside' })
    await expect(phone.call('conversations.send', send(ordinary, outside, other, crypto.randomUUID()))).rejects.toMatchObject({ reason: 'project-file-outside' })
    await expect(phone.call('conversations.send', send(checkout, original, fixture.project, unrelatedRef))).rejects.toMatchObject({ reason: 'project-file-outside' })
    await expect(otherPhone.call('conversations.send', send(checkout, original, fixture.project, firstMessageRef))).rejects.toMatchObject({ reason: 'project-file-outside' })
    expect(fixture.promptWrites()).toHaveLength(0)
  } finally {
    await core.stop()
    fixture.cleanup()
  }
})

it.each(['phone', 'desktop', 'unknown'])('reconciles a written Codex steer by protocol outcome before editing from %s', async (client) => {
  files.clear()
  const fixture = mobileCreateFixture()
  const core = await fixture.serve()
  let session
  try {
    const connected = await reopen(core)
    const phone = connected.link
    session = connected.session
    const { id } = await phone.call('conversations.create', { agent: 'codex', projectPaths: [fixture.project], deferStart: true, permissionMode: 'ask' })
    const { sessionId } = await phone.call('conversations.continue', { id })
    await phone.call('conversations.send', { id, text: 'first', ref: crypto.randomUUID() })
    fixture.emit(sessionId, { method: 'turn/started', params: { threadId: sessionId, turn: { id: 'active' } } })
    const file = path.join(fixture.project, 'note.md')
    writeFileSync(file, 'fixture')
    writeFileSync(path.join(fixture.project, 'other.md'), 'another fixture')
    const scope = { kind: 'conversation', id }
    const [match] = await phone.call('conversations.searchProjectFiles', { scope, query: 'note' })
    const { id: imageId, width, height } = await core.image()
    const image = { id: imageId, width, height }
    const ref = crypto.randomUUID()
    const attempt = crypto.randomUUID()
    const text = 'note.md'
    const references = [{ start: 0, end: text.length, target: { kind: 'file', path: match.path, relative: match.relative } }]
    const send = { id, ref, deliveryAttempt: attempt, text, images: [imageId], references, steer: true, projectFileVerification: { workspace: fixture.project, selections: [{ identity: match.identity }] } }
    await phone.call('conversations.send', send)
    if (client === 'unknown') {
      await expect(phone.call('conversations.send', send)).rejects.toMatchObject({ reason: 'delivery-uncertain' })
      const page = await phone.call('conversations.watchChat', { id, delivery: { ref, attempt } })
      expect(page.deliveryStatus).toBe('uncertain')
      expect(fixture.steerWrites()).toHaveLength(1)
      await expect(phone.call('conversations.cancelQueued', { id, ref, requireQueued: true })).rejects.toMatchObject({ reason: 'chat-nothing-queued' })
      return
    }
    fixture.emit(sessionId, { id: 'antumi-steer-1', error: { code: -32000, message: 'no active turn' } })
    renameSync(file, path.join(fixture.project, 'moved.md'))
    fixture.emit(sessionId, { method: 'turn/completed', params: { threadId: sessionId, turn: { id: 'active', status: 'completed' } } })
    const held = async () => {
      const page = await phone.call('conversations.watchChat', { id })
      return page.items.findLast((item) => item.kind === 'state')?.queue.find((entry) => entry.ref === ref)
    }
    await vi.waitFor(async () => expect(await held()).toMatchObject({ text, held: true, images: [image], references }))
    expect(fixture.promptWrites()).toHaveLength(1)
    if (client === 'phone') {
      await core.stopChat(id)
      await phone.call('conversations.continue', { id })
      const entry = await held()
      expect(entry).toMatchObject({ text, held: true, images: [image], references })
      session.unwatch(id)
      await session.watch(id)
      await session.editQueued(id, entry)
      expect(session.useSession.getState().drafts[id]).toMatchObject({ text, images: [image], references })
    } else {
      const desktop = await core.open(undefined, true)
      const { useCore } = await import('../../desktop/src/renderer/src/core-store')
      const { beginQueuedEdit } = await import('../../desktop/src/renderer/src/queued-message-edits')
      const { composerDraft } = await import('../../desktop/src/renderer/src/composer-drafts')
      vi.stubGlobal('localStorage', { setItem() {} })
      useCore.setState({ rpc: { ...desktop, features: desktop.welcome.features } })
      try {
        expect(await beginQueuedEdit(id, await held())).toBe(true)
        expect(composerDraft(id)).toMatchObject({ text, images: [image], mentions: references })
      } finally {
        useCore.setState({ rpc: null })
        vi.unstubAllGlobals()
      }
    }
    expect(await held()).toBeUndefined()
    await expect(phone.call('conversations.send', send)).resolves.toEqual({ ok: true })
    expect(await held()).toBeUndefined()
    expect(fixture.promptWrites()).toHaveLength(1)
    const conversation = await phone.call('conversations.get', { id })
    session.useSession.setState({ conversations: { [id]: conversation } })
    const [replacement] = await phone.call('conversations.searchProjectFiles', { scope, query: 'other' })
    session.setDraft(id, (draft) => ({ ...draft, text: '@other', images: [image], references: [] }))
    session.pickDraftFile(id, '@other', { start: 0, end: 6 }, replacement, 'codex', fixture.project)
    await session.submitDraft(id)
    await session.submitDraft(id)
    await vi.waitFor(() => expect(fixture.promptWrites(), session.useSession.getState().notice ?? undefined).toHaveLength(2))
    expect(fixture.steerWrites()).toHaveLength(1)
  } finally {
    await session?.disconnect()
    await core.stop()
    fixture.cleanup()
  }
})
