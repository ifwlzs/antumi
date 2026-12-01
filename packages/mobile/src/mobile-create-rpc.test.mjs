import { renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { base64Url } from '@antumi/protocol'
import { expect, it, vi } from 'vitest'
import { mobileCreateFixture } from '../../core/src/mobile-create.test-fixture'
import { loadPendingCreation } from './storage'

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
const deferred = () => {
  const { promise, resolve } = Promise.withResolvers()
  return { promise, resolve }
}

it('reconciles a committed create after losing its real RPC reply and rebuilding Core and the mobile session', async () => {
  files.clear()
  vi.resetModules()
  let session = await import('./session')
  const fixture = mobileCreateFixture()
  let core = await fixture.serve()
  const sent = deferred()
  const dropped = deferred()
  const phone = await core.open({ sent: sent.resolve, dropped: dropped.resolve })
  const concurrent = await core.open()
  const options = { agent: 'codex', projectPaths: [fixture.project], worktree: true, permissionMode: 'ask' }
  try {
    await session.boot()
    session.useSession.setState({ computers: [computer] })
    transport.mockResolvedValueOnce(concurrent)
    await session.connect(computer.key)
    const draftId = session.NEW_CONVERSATION_DRAFT

    session.setDraftText(draftId, 'reply with a fixture word')
    expect(await session.startConversation({ ...options, projectPaths: [fixture.project + '-unlisted'] })).toBeNull()
    expect(session.useSession.getState().notice).toContain('recent project')
    expect(loadPendingCreation(computer)).toBeNull()
    expect(core.list()).toEqual([])
    expect(core.worktrees()).toHaveLength(1)

    const replayLink = await core.open()
    await session.disconnect()
    transport.mockResolvedValueOnce(phone)
    await session.connect(computer.key)
    const first = session.startConversation(options)
    const params = await sent.promise
    expect(params.requestId).toBeTruthy()
    const duplicate = replayLink.call('conversations.create', params)
    expect(await session.startConversation(options)).toBeNull()
    const id = await dropped.promise
    expect(await first).toBeNull()
    expect((await duplicate).id).toBe(id)
    expect(session.useSession.getState().notice).toMatch(/创建结果未确认|Creation could not be confirmed/)
    expect(loadPendingCreation(computer)).toMatchObject({ requestId: params.requestId, draft: { text: 'reply with a fixture word' } })
    expect(core.list()).toMatchObject([{ id, sessionId: null }])
    expect(core.worktrees()).toHaveLength(2)
    const workspace = core.list()[0].workspacePath
    expect(fixture.promptWrites()).toEqual([])

    await session.disconnect()
    await core.stop()
    core = await fixture.serve()
    vi.resetModules()
    app.listeners.clear()
    session = await import('./session')
    await session.boot()
    session.useSession.setState({ computers: [computer] })
    const reopened = await core.open()
    transport.mockResolvedValueOnce(reopened)
    await session.connect(computer.key)
    expect(session.useSession.getState().drafts[draftId]?.text).toBe('reply with a fixture word')
    expect(fixture.promptWrites()).toEqual([])
    await expect(reopened.call('conversations.create', { ...params, worktree: false })).rejects.toMatchObject({ reason: 'mobile-create-request-conflict' })
    expect(await session.startConversation(options)).toBe(id)
    await vi.waitFor(() => expect(fixture.promptWrites()).toHaveLength(1))
    await vi.waitFor(() => expect(loadPendingCreation(computer)).toBeNull())
    expect(core.list()).toMatchObject([{ id, workspacePath: workspace }])
    expect(core.worktrees()).toHaveLength(2)

    session.setDraftText(draftId, 'new explicit action')
    const second = await session.startConversation(options)
    expect(second).not.toBe(id)
    await vi.waitFor(() => {
      expect(fixture.promptWrites(), session.useSession.getState().notice ?? undefined).toHaveLength(2)
      expect(loadPendingCreation(computer)).toBeNull()
    }, { timeout: 10_000 })
    expect(core.list().map(({ id }) => id)).toEqual(expect.arrayContaining([id, second]))
    expect(core.list()).toHaveLength(2)
    expect(core.worktrees()).toHaveLength(3)
  } finally {
    await session.disconnect()
    await core.stop()
    fixture.cleanup()
  }
})

async function reopen(core, fault, legacy = false) {
  vi.resetModules()
  const session = await import('./session')
  await session.boot()
  session.useSession.setState({ computers: [computer] })
  const link = await core.open(fault)
  if (legacy) link.welcome.features = link.welcome.features.filter((feature) => feature !== 'mobile-first-send-recovery')
  transport.mockResolvedValueOnce(link)
  await session.connect(computer.key)
  return { session, link }
}

function counts(core, fixture) {
  return ['conversations.create', 'conversations.send'].map((name) => core.requests.filter(({ method }) => method === name).length)
    .concat(fixture.promptWrites().length)
}

it.each(['conversations.create', 'conversations.continue', 'conversations.send'])('recovers the complete Android first draft across a dropped %s reply', async (method) => {
  files.clear()
  const fixture = mobileCreateFixture()
  const core = await fixture.serve()
  const dropped = deferred()
  let phone
  try {
    phone = await reopen(core, { method, dropped: dropped.resolve })
    const options = { agent: 'codex', projectPaths: [fixture.project], worktree: false, permissionMode: 'ask' }
    const key = phone.session.NEW_CONVERSATION_DRAFT
    const { id: imageId, width, height } = await core.image()
    const original = { text: 'first draft', images: [{ id: imageId, width, height }], references: [{ start: 0, end: 5, target: { kind: 'conversation', id: crypto.randomUUID(), title: 'First' } }] }
    phone.session.setDraft(key, () => original)
    await phone.session.startConversation(options)
    await dropped.promise
    const [{ id }] = core.list()
    const createRef = core.requests.find(({ method }) => method === 'conversations.create').params.requestId
    const before = method === 'conversations.send' ? 1 : 0
    let draft = original
    if (method === 'conversations.create') {
      writeFileSync(path.join(fixture.project, 'note.md'), 'fixture')
      const link = await core.open()
      const [match] = await link.call('conversations.searchProjectFiles', { scope: { kind: 'new', projectPaths: [fixture.project] }, query: 'note' })
      phone.session.setDraft(key, () => ({ ...original, text: 'first edited @note' }))
      phone.session.pickDraftFile(key, 'first edited @note', { start: 13, end: 18 }, match, 'codex', fixture.project)
      draft = phone.session.useSession.getState().drafts[key]
      expect(draft.references).toHaveLength(2)
    }
    await phone.session.disconnect()
    phone = await reopen(core)
    const { session } = phone
    expect(counts(core, fixture)).toEqual([1, before, before])
    if (method === 'conversations.create') {
      expect(session.useSession.getState().drafts[key]).toEqual(draft)
      expect(await session.startConversation(options)).toBe(id)
      expect(core.requests.filter(({ method }) => method === 'conversations.create').map(({ params }) => params.requestId)).toEqual([createRef, createRef])
    } else {
      const pending = loadPendingCreation(computer)
      expect(pending).toMatchObject({ id, requestId: createRef, ref: expect.any(String), draft })
      if (!before) expect(session.useSession.getState().drafts[id]).toEqual(draft)
      else {
        expect(session.useSession.getState().drafts[id]).toBeUndefined()
        expect(session.useSession.getState().deliveries[id]).toMatchObject([{ ...draft, ref: pending.ref, uncertain: true }])
        session.setDraftText(id, 'independent follow-up')
      }
      await session.watch(id)
      expect(counts(core, fixture)).toEqual([1, before, before])
      if (!before) {
        session.submitDraft(id)
        session.submitDraft(id)
      } else expect(session.useSession.getState().drafts[id]?.text).toBe('independent follow-up')
      await vi.waitFor(() => expect(counts(core, fixture)).toEqual([1, 1, 1]))
      expect(core.requests.filter(({ method }) => method === 'conversations.send')).toMatchObject([{ params: { ref: pending.ref, text: draft.text, images: [imageId], references: draft.references } }])
    }
    await vi.waitFor(() => expect(loadPendingCreation(computer)).toBeNull())
    expect(counts(core, fixture)).toEqual([method === 'conversations.create' ? 2 : 1, 1, 1])
  } finally {
    await phone?.session.disconnect()
    await core.stop()
    fixture.cleanup()
  }
})

it.each([false, true])('orders drafts after an unconfirmed worktree first send (cleared=%s)', async (cleared) => {
  files.clear()
  const fixture = mobileCreateFixture()
  let core = await fixture.serve()
  const dropped = deferred()
  let phone
  try {
    phone = await reopen(core, { method: 'conversations.send', dropped: dropped.resolve })
    const options = { agent: 'codex', projectPaths: [fixture.project], worktree: true, permissionMode: 'ask' }
    const draftId = phone.session.NEW_CONVERSATION_DRAFT
    writeFileSync(path.join(fixture.project, 'notes.md'), 'present only in the original project')
    const [original] = await phone.link.call('conversations.searchProjectFiles', { scope: { kind: 'new', projectPaths: [fixture.project] }, query: 'notes' })
    phone.session.setDraftText(draftId, 'Read @notes')
    phone.session.pickDraftFile(draftId, 'Read @notes', { start: 5, end: 11 }, original, 'codex', fixture.project)
    const id = await phone.session.startConversation(options)
    expect(id).toBeTruthy()
    const { workspacePath, sessionId } = core.list().find((chat) => chat.id === id)
    expect(workspacePath).not.toBe(fixture.project)
    expect(core.worktrees()).toHaveLength(2)
    await dropped.promise
    await phone.link.closed
    const { ref, draft: first } = loadPendingCreation(computer)
    const firstRequest = core.requests.find(({ method }) => method === 'conversations.send').params
    expect(firstRequest).toMatchObject({ id, ref, text: first.text.trim(),
      projectFileVerification: { workspace: workspacePath, selections: [{ source: fixture.project, identity: original.identity }] } })
    expect(core.requests.find(({ method }) => method === 'conversations.create').params.firstMessageRef).toBe(ref)
    expect(counts(core, fixture)).toEqual([1, 1, 1])
    await phone.session.disconnect()
    await core.stop()
    core = await fixture.serve()
    phone = await reopen(core)
    writeFileSync(path.join(workspacePath, 'followup.md'), 'present in the checkout')
    const [next] = await phone.link.call('conversations.searchProjectFiles', { scope: { kind: 'conversation', id }, query: 'followup' })
    const { id: imageId, width, height } = await core.image()
    phone.session.setDraft(id, () => ({ text: 'Read @followup', images: [{ id: imageId, width, height }] }))
    phone.session.pickDraftFile(id, 'Read @followup', { start: 5, end: 14 }, next, 'codex', workspacePath)
    const earlier = phone.session.useSession.getState().drafts[id]
    const blocked = phone.session.submitDraft(id)
    expect(phone.session.useSession.getState().pendingNewConversation).toMatchObject({ ref, phase: 'submitting' })
    await blocked
    expect(phone.session.useSession.getState().drafts[id]).toEqual(earlier)
    expect(counts(core, fixture)).toEqual([0, 0, 1])
    phone.session.setDraftText(id, earlier.text + ' latest')
    const latest = phone.session.useSession.getState().drafts[id]
    expect(latest.references).toMatchObject([{ target: { kind: 'file', path: next.path }, fileSelection: { identity: next.identity } }])
    if (cleared) phone.session.setDraft(id, () => phone.session.EMPTY_DRAFT)
    expect(loadPendingCreation(computer)).toMatchObject({ draft: first, ref, phase: 'submitting' })

    await phone.session.disconnect()
    phone = await reopen(core)
    const expected = cleared ? undefined : latest
    expect(phone.session.useSession.getState().drafts[id]).toEqual(expected)
    expect(phone.session.useSession.getState().deliveries[id]).toMatchObject([{ ref, uncertain: true }])
    expect(counts(core, fixture)).toEqual([0, 0, 1])
    await phone.session.watch(id)
    await phone.session.synchronizeDelivery(id, ref)
    expect(loadPendingCreation(computer)).toBeNull()
    expect(phone.session.useSession.getState().drafts[id]).toEqual(expected)
    phone.session.restoreDelivery(id, ref)
    expect(phone.session.useSession.getState().drafts[id]).toEqual(expected)

    await phone.session.disconnect()
    phone = await reopen(core)
    expect(phone.session.useSession.getState().drafts[id]).toEqual(expected)
    if (!cleared) {
      fixture.emit(sessionId, { id: 'antumi-turn-1', result: { turn: { id: 'first' } } })
      fixture.emit(sessionId, { method: 'turn/completed', params: { turn: { id: 'first', status: 'completed' } } })
      await phone.session.submitDraft(id)
      await vi.waitFor(() => expect(counts(core, fixture)).toEqual([0, 1, 2]))
      const followup = core.requests.find(({ method }) => method === 'conversations.send').params
      expect(followup).toMatchObject({ id, text: latest.text.trim(), images: [imageId] })
      expect(followup.ref).not.toBe(ref)
    } else expect(counts(core, fixture)).toEqual([0, 0, 1])
    expect(core.list().map(({ id }) => id)).toEqual([id])
  } finally {
    await phone?.session.disconnect()
    await core.stop()
    fixture.cleanup()
  }
})

it.each([false, true])('restores a first send interrupted before Core and rejects the late request (follow-up=%s)', async (occupied) => {
  files.clear()
  const fixture = mobileCreateFixture()
  let core = await fixture.serve()
  const dropped = deferred()
  const before = deferred()
  let phone
  try {
    phone = await reopen(core, { method: 'conversations.send', dropped: dropped.resolve, before: before.resolve })
    const options = { agent: 'codex', projectPaths: [fixture.project], worktree: true, permissionMode: 'ask' }
    const { id: imageId, width, height } = await core.image()
    writeFileSync(path.join(fixture.project, 'notes.md'), 'fixture')
    const [match] = await phone.link.call('conversations.searchProjectFiles', { scope: { kind: 'new', projectPaths: [fixture.project] }, query: 'notes' })
    const draftId = phone.session.NEW_CONVERSATION_DRAFT
    phone.session.setDraft(draftId, () => ({ text: 'Read @notes', images: [{ id: imageId, width, height }] }))
    phone.session.pickDraftFile(draftId, 'Read @notes', { start: 5, end: 11 }, match, 'codex', fixture.project)
    const draft = phone.session.useSession.getState().drafts[draftId]
    const id = await phone.session.startConversation(options)
    expect(id).toBeTruthy()
    const { workspacePath } = core.list().find((chat) => chat.id === id)
    expect(workspacePath).not.toBe(fixture.project)
    await dropped.promise
    const original = await before.promise
    const references = [{ start: 5, end: 5 + match.path.length, target: { kind: 'file', path: match.path, relative: null } }]
    const proof = { workspace: workspacePath, selections: [{ identity: match.identity, source: fixture.project }] }
    const first = {
      ...draft,
      text: 'Read ' + match.path + draft.text.slice(draft.references[0].end),
      references: [{ ...references[0], fileSelection: { identity: match.identity, root: match.root, workspace: workspacePath, source: fixture.project } }]
    }
    expect(original).toMatchObject({ id, text: first.text.trim(), images: [imageId], references, projectFileVerification: proof })
    expect(loadPendingCreation(computer)).toMatchObject({ id, draft: first, ref: original.ref, attempt: original.deliveryAttempt, phase: 'submitting' })
    expect(counts(core, fixture)).toEqual([1, 0, 0])
    await phone.session.disconnect()
    phone = await reopen(core, undefined, true)
    const ref = original.ref
    const followup = { text: 'independent follow-up', images: [] }
    if (occupied) phone.session.setDraft(id, () => followup)
    await phone.session.watch(id)
    await phone.session.synchronizeDelivery(id, ref)
    expect(phone.session.useSession.getState().drafts[id]).toEqual(occupied ? followup : undefined)
    expect(core.requests.filter(({ method }) => method === 'conversations.recoverFirstSend')).toHaveLength(0)
    await phone.session.disconnect()
    phone = await reopen(core)
    await phone.session.watch(id)
    expect(phone.session.useSession.getState().deliveries[id]).toMatchObject([{ ref, uncertain: true }])
    await Promise.all([phone.session.synchronizeDelivery(id, ref), phone.session.synchronizeDelivery(id, ref)])
    if (occupied) {
      expect(phone.session.useSession.getState().drafts[id]).toEqual(followup)
      expect(phone.session.useSession.getState().deliveries[id]).toMatchObject([{ ref, uncertain: false }])
      phone.session.restoreDelivery(id, ref)
      expect(phone.session.useSession.getState().drafts[id]).toEqual(followup)
      phone.session.setDraft(id, () => phone.session.EMPTY_DRAFT)
      phone.session.restoreDelivery(id, ref)
    }
    expect(phone.session.useSession.getState().drafts[id]).toEqual(first)
    expect(loadPendingCreation(computer)).toMatchObject({ id, ref, phase: 'draft' })
    expect(counts(core, fixture)).toEqual([1, 0, 0])

    await phone.session.disconnect()
    await core.stop()
    core = await fixture.serve()
    phone = await reopen(core)
    expect(phone.session.useSession.getState().drafts[id]).toEqual(first)
    await expect(phone.link.call('conversations.send', original)).rejects.toMatchObject({ reason: 'delivery-attempt-closed' })
    const { deliveryAttempt: _attempt, ...legacyRequest } = original
    await expect(phone.link.call('conversations.send', legacyRequest)).rejects.toMatchObject({ reason: 'delivery-attempt-closed' })
    expect(counts(core, fixture)).toEqual([0, 2, 0])
    await phone.session.watch(id)
    expect(phone.session.useSession.getState().conversations[id]).toMatchObject({ workspacePath })
    const submission = phone.session.submitDraft(id)
    phone.session.submitDraft(id)
    await submission
    await vi.waitFor(() => expect(counts(core, fixture), phone.session.useSession.getState().notice ?? undefined).toEqual([0, 3, 1]))
    const retry = core.requests.filter(({ method }) => method === 'conversations.send').at(-1).params
    expect(retry).toMatchObject({ id, ref, text: first.text.trim(), images: [imageId], references, projectFileVerification: proof })
    expect(retry.deliveryAttempt).not.toBe(original.deliveryAttempt)
    await vi.waitFor(() => expect(loadPendingCreation(computer)).toBeNull())
    await phone.session.synchronizeDelivery(id, ref)
    const viewer = await core.open(undefined, false, 'viewer')
    await expect(viewer.call('conversations.recoverFirstSend', { id, ref, attempt: retry.deliveryAttempt })).rejects.toMatchObject({ reason: 'mobile-not-allowed' })
    await expect(phone.link.call('conversations.send', retry)).resolves.toEqual({ ok: true })
    expect(phone.session.useSession.getState().drafts[id]).toBeUndefined()
    expect(core.list().map(({ id }) => id)).toEqual([id])
    expect(counts(core, fixture)).toEqual([0, 4, 1])
  } finally {
    await phone?.session.disconnect()
    await core.stop()
    fixture.cleanup()
  }
})

it('does not recover or start another turn while Core is still handling the first send', async () => {
  files.clear()
  const fixture = mobileCreateFixture()
  const core = await fixture.serve()
  const entered = deferred()
  const release = deferred()
  let phone
  try {
    phone = await reopen(core)
    core.pauseSends(async () => {
      if (!core.requests.some(({ method }) => method === 'conversations.send')) return
      entered.resolve()
      await release.promise
    })
    const sends = () => core.requests.filter(({ method }) => method === 'conversations.send').map(({ params }) => params)
    const options = { agent: 'codex', projectPaths: [fixture.project], worktree: false, permissionMode: 'ask' }
    phone.session.setDraftText(phone.session.NEW_CONVERSATION_DRAFT, 'first fixture prompt')
    const id = await phone.session.startConversation(options)
    await entered.promise
    const [params] = sends()
    const { ref } = params
    expect(counts(core, fixture)).toEqual([1, 1, 0])
    await phone.session.disconnect()
    phone = await reopen(core)
    await phone.session.watch(id)
    await Promise.all([phone.session.synchronizeDelivery(id, ref), phone.session.synchronizeDelivery(id, ref)])
    phone.session.restoreDelivery(id, ref)
    expect(phone.session.useSession.getState().drafts[id]).toBeUndefined()
    const followup = 'follow-up while first send is pending'
    phone.session.setDraftText(id, followup)
    await phone.session.submitDraft(id)
    expect(sends().map((send) => send.ref)).toEqual([ref])
    expect(fixture.promptWrites()).toHaveLength(0)
    expect(phone.session.useSession.getState().drafts[id]).toMatchObject({ text: followup })
    expect(phone.session.useSession.getState().deliveries[id]).toMatchObject([{ ref, uncertain: true }])
    expect(loadPendingCreation(computer)).toMatchObject({ id, ref, phase: 'submitting' })
    await expect(phone.link.call('conversations.send', params)).rejects.toMatchObject({ reason: 'delivery-uncertain' })
    expect(counts(core, fixture)).toEqual([1, 2, 0])

    release.resolve()
    await vi.waitFor(() => expect(counts(core, fixture)).toEqual([1, 2, 1]))
    await vi.waitFor(async () => {
      await phone.session.synchronizeDelivery(id, ref)
      expect(loadPendingCreation(computer)).toBeNull()
    })
    phone.session.restoreDelivery(id, ref)
    await phone.session.synchronizeDelivery(id, ref)
    expect(phone.session.useSession.getState().drafts[id]).toMatchObject({ text: followup })
    expect(core.list().map(({ id }) => id)).toEqual([id])
    expect(counts(core, fixture)).toEqual([1, 2, 1])
    await phone.session.submitDraft(id)
    await vi.waitFor(() => {
      expect(sends()).toHaveLength(3)
      expect(sends()[2]).toMatchObject({ id, text: followup, queue: true })
      expect(sends()[2].ref).not.toBe(ref)
      expect(phone.session.useSession.getState().drafts[id]).toBeUndefined()
    })
    expect(sends().slice(0, 2).map((send) => send.ref)).toEqual([ref, ref])
    const { sessionId } = core.list().find((chat) => chat.id === id)
    fixture.emit(sessionId, { method: 'turn/started', params: { threadId: sessionId, turn: { id: 'first' } } })
    fixture.emit(sessionId, { method: 'turn/completed', params: { threadId: sessionId, turn: { id: 'first', status: 'completed' } } })
    await vi.waitFor(() => expect(counts(core, fixture)).toEqual([1, 3, 2]))
  } finally {
    release.resolve()
    await phone?.session.disconnect()
    await core.stop()
    fixture.cleanup()
  }
})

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
