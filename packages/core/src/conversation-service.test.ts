import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationService, type ConversationEvent } from './conversation-service'
import { ConversationStore } from './conversation-store'
import { zcode } from './agents/zcode/zcode-adapter'
import { dsh } from './agents/dsh/dsh-adapter'
import { antigravity } from './agents/antigravity/antigravity-adapter'
import { claudeEditDenials, claudeReadRules } from './agents/claude/claude-command'
import { ChatLog } from './chat-log'
import { Rejection } from './rejection'
import { AttachmentStore } from './attachment-store'
import { fakeChatDaemon } from './fake-chat-agent'
import { pngBytes } from './image-fixtures'
import { ProjectRegistry } from './project-registry'
import { GitService } from './git-service'
import { GitFavoriteStore } from './git-favorite-store'
import { TaskStore } from './task-store'
import { MobileStore } from './mobile-store'
import { MobileService } from './mobile-service'
import { TaskService } from './task-service'
import { SourceService } from './source-service'
import { WorktreeService } from './worktree-service'
import { createRpcHandlers } from './rpc-handlers'
import type { Connection } from './rpc-server'
import { ScheduleService } from './schedule-service'
import { UsageLimitResumes } from './usage-limit-resume'
import { CredentialStore } from './credential-store'
import { ModelProviderStore } from './model-providers'
import type { ModelProviderInput } from '@antumi/protocol'
import { AgentProfile, ALLOW_SITE_ALWAYS, branchSwitchMessage, parseProcessOwner, PROCESS_OWNER_ENV } from '@antumi/protocol'
import * as chatCatalog from './chat-catalog'
import { codex } from './agents/codex/codex-adapter'
import { launchDir } from './stage-launch'
// The store an image a message names is looked up in; made on the way in.
function attachmentsAt(root: string): AttachmentStore {
  const dir = path.join(root, 'attachments')
  mkdirSync(dir, { recursive: true })
  return new AttachmentStore(dir)
}

describe('ConversationService', () => {
  let root: string
  let tasks: TaskStore
  let mobileStore: MobileStore
  let store: ConversationStore
  let projects: ProjectRegistry
  let favorites: GitFavoriteStore
  let daemon: ReturnType<typeof fakeChatDaemon>
  let service: ConversationService

  function serve(emit: (event: ConversationEvent) => void = () => {}): ConversationService {
    const next = new ConversationService(store, daemon, path.join(root, 'sessions'), emit, projects, attachmentsAt(root), null, path.join(root, 'worktrees'))
    daemon.deliver = (event) => {
      if (event.event === 'data') next.handleData(event)
      else if (event.event === 'exit') next.handleExit(event.sessionId, event.exitCode)
      else next.handleStderr(event.sessionId, event.data)
    }
    return next
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  const connection: Connection = {
    attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(),
    notify() {}, onClose: () => () => {}
  }

  function chatRpc(limits: UsageLimitResumes) {
    const worktreesRoot = path.join(root, 'worktrees')
    const attachments = attachmentsAt(root)
    const taskService = new TaskService(tasks, projects, worktreesRoot, () => {}, attachments)
    const worktrees = new WorktreeService(worktreesRoot, taskService, () => {})
    const sources = new SourceService([], undefined!, undefined!, undefined!, taskService, tasks, attachments, undefined!)
    return createRpcHandlers(taskService, service, projects, favorites,
      daemon, undefined!, sources, { store: attachments, uploads: undefined! }, undefined!, worktrees,
      undefined!, undefined!, undefined!, limits, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!,
      undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!,
      new MobileService(mobileStore, { dir: path.join(root, 'mobile'), connections: () => [], changed() {} }))
  }

  async function withLimits(check: (limits: UsageLimitResumes, schedules: ScheduleService) => Promise<void>) {
    const usage = { list: () => [], refresh: async () => [] }
    const schedules = new ScheduleService(path.join(root, 'antumi.db'), {
      tasks: { get: () => null, scheduleBlocker: () => null, start: async () => { throw Error('unexpected task') }, resumeChat: async () => { throw Error('unexpected task') } },
      conversations: service, usage, mode: () => 'acceptEdits', emit() {}, limitChanged() {},
      routines: { pass: async () => {}, get: () => null, pickAgent: () => 'codex', runChanged() {} }
    })
    try {
      await check(new UsageLimitResumes(schedules, service, usage, () => {}), schedules)
    } finally {
      await schedules.stop()
    }
  }
  const sessionArg = (args: readonly string[]) => args[args.indexOf('--session-id') + 1]

  // Answers the next Codex start like app-server: the handshake, then the thread it asks for.
  async function codexOpens<T>(starting: Promise<T>, thread = 'thread-1'): Promise<T> {
    const sessionId = `pipe-${daemon.spawns.length + 1}`
    const asked = (method: string) => daemon.written(sessionId).some((frame) => JSON.stringify(frame).includes(`"method":"${method}"`))
    while (!asked('initialize')) await settle()
    daemon.emit(sessionId, { id: 'antumi-init', result: {} })
    while (!asked('thread/start') && !asked('thread/resume')) await settle()
    daemon.emit(sessionId, { id: 'antumi-thread', result: { thread: { id: thread } } })
    return starting
  }

  // A message as the conversation's latest stage records one.
  function say(conversationId: string, role: 'user' | 'assistant', text: string): void {
    const stage = service.stages(conversationId).at(-1)!
    store.addMessage({ conversationId, stageId: stage.id, role, agent: stage.agent, text, eventKey: randomUUID(), complete: true })
  }

  // The handoff file the agent of this session was told to read first.
  const handoffFile = (sessionId: string) =>
    readFileSync(/移交文件 (\S+?)，/.exec(JSON.stringify(daemon.written(sessionId)))?.[1] ?? '', 'utf8')

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'antumi-conversation-'))
    const database = path.join(root, 'antumi.db')
    tasks = new TaskStore(database)
    mobileStore = new MobileStore(database)
    for (const id of ['phone', 'fixture']) mobileStore.add({ id, publicKey: id, access: 'operate', name: id, platform: 'android', pairedAt: 1 })
    store = new ConversationStore(database)
    projects = new ProjectRegistry(database)
    favorites = new GitFavoriteStore(database)
    daemon = fakeChatDaemon()
    service = serve()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    mobileStore.close()
    projects.close()
    favorites.close()
    store.close()
    tasks.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('discovers commands without a project, conversation, stage or daemon process', async () => {
    const commands = [{ name: 'review', description: '', argumentHint: null, kind: 'skill' as const }]
    const probe = vi.spyOn(chatCatalog, 'probeChatCommands').mockResolvedValue(commands)
    expect(await service.chatCommands('codex', [])).toEqual(commands)
    expect(probe.mock.calls[0]?.[2]).toBe(path.join(root, 'sessions'))
    expect(service.list()).toEqual([])
    expect(daemon.spawns).toEqual([])
  })

  it('discovers a profile’s skills and commands in its selected projects and account', async () => {
    const extra = path.join(root, 'extra')
    mkdirSync(extra)
    const profile = AgentProfile.parse({ id: randomUUID(), name: 'Reviewer', agent: 'codex', capability: 'readOnly', skills: [], mcpServers: [], archivedAt: null, createdAt: 1, updatedAt: 1 })
    const skills = vi.fn(async () => ({ dir: path.join(root, 'skills') }))
    const mcp = vi.fn(() => [])
    const account = vi.fn(async () => ({ id: 'default', env: { CODEX_HOME: path.join(root, 'account') } }))
    service.setSkillsProvider(skills)
    service.setUserMcpProvider(mcp)
    service.setAccounts({ launch: account, activeOf: () => 'default', exists: () => true })
    const command = vi.spyOn(codex, 'command')
    const probe = vi.spyOn(chatCatalog, 'probeChatCommands').mockResolvedValue([])
    expect(await service.chatCommands('codex', [root, extra], { profile, account: 'default' })).toEqual([])
    expect(skills).toHaveBeenCalledWith('codex', [])
    expect(mcp).toHaveBeenCalledWith('codex', true, [])
    expect(account).toHaveBeenCalledWith('codex', 'default')
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ extraProjects: [realpathSync(extra)], skills: { dir: path.join(root, 'skills') }, account: { id: 'default', env: { CODEX_HOME: path.join(root, 'account') } }, nativeMemory: 'off' }))
    expect(probe.mock.calls[0]?.[2]).toBe(realpathSync(root))
    expect(service.list()).toEqual([])
    expect(daemon.spawns).toEqual([])
  })

  it('reads an environment’s commands once for a while, and none from an agent that would open a session to list them', async () => {
    const commands = [{ name: 'review', description: '', argumentHint: null, kind: 'skill' as const }]
    const probe = vi.spyOn(chatCatalog, 'probeChatCommands').mockResolvedValue(commands)
    expect(await service.chatCommands('codex', [root])).toEqual(commands)
    expect(await service.chatCommands('codex', [root])).toEqual(commands)
    expect(probe).toHaveBeenCalledTimes(1)
    await service.chatCommands('codex', [root], { account: 'second' })
    expect(probe).toHaveBeenCalledTimes(2)
    expect(await service.chatCommands('opencode', [root])).toBeNull()
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('cleans a probe’s launch files on failure and leaves a deferred worktree uncreated', async () => {
    const cwd = path.join(root, 'not-created-worktree')
    let files = ''
    if (!codex.launch) throw new Error('expected Codex launch support')
    vi.spyOn(codex.launch, 'prepare').mockImplementation(async (stage) => {
      files = launchDir(stage)
      mkdirSync(files, { recursive: true })
      writeFileSync(path.join(files, 'temporary'), 'probe')
      return { env: { COMMAND_PROBE: 'yes' } }
    })
    vi.spyOn(chatCatalog, 'probeChatCommands').mockRejectedValue(new Error('probe failed'))
    await expect(service.chatCommands('codex', [root], { cwd })).rejects.toThrow('probe failed')
    expect(existsSync(files)).toBe(false)
    expect(existsSync(cwd)).toBe(false)
    expect(service.list()).toEqual([])
  })

  it('publishes context changes to the list without waiting for activity to change', async () => {
    const events: ConversationEvent[] = []
    service = serve((event) => events.push(event))
    const conversation = await service.create('claude', [])
    const sessionId = service.get(conversation.id).sessionId!
    expect(service.get(conversation.id).context).toBeNull()
    const usage = { type: 'assistant', message: { id: 'context', model: 'claude-sonnet-5', content: [], usage: { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 300 } } }
    daemon.emit(sessionId, usage)
    const context = service.get(conversation.id).context
    expect(context).toMatchObject({ used: 600 })
    expect(context?.window).toBeNull()
    expect(events.filter((event) => event.type === 'changed').at(-1)).toMatchObject({ conversation: { id: conversation.id, context } })
    const changes = events.filter((event) => event.type === 'changed').length
    daemon.emit(sessionId, usage)
    expect(events.filter((event) => event.type === 'changed')).toHaveLength(changes)

    daemon.emit(sessionId, { type: 'result', subtype: 'success', is_error: false, result: '', duration_ms: 1, modelUsage: { 'claude-sonnet-5': { contextWindow: 200_000 } } })
    expect(service.list()[0]?.context).toEqual({ used: 600, window: 200_000 })

    daemon.emit(sessionId, { type: 'system', subtype: 'compact_boundary', compact_metadata: { post_tokens: 200 } })
    expect(service.list()[0]?.context).toMatchObject({ used: 200 })
    daemon.emit(sessionId, { type: 'system', subtype: 'compact_boundary' })
    expect(service.list()[0]?.context).toBeNull()
    expect(events.filter((event) => event.type === 'changed').at(-1)).toMatchObject({ conversation: { context: null } })
  })

  it('keeps context in stopped and restarted lists and confines it to the newest stage', async () => {
    const conversation = await service.create('claude', [])
    const sessionId = service.get(conversation.id).sessionId!
    daemon.emit(sessionId, { type: 'assistant', message: { id: 'context', model: 'claude-sonnet-5', content: [], usage: { input_tokens: 42_000 } } })
    await service.stop(conversation.id)
    const saved = service.get(conversation.id).context
    expect(saved).toMatchObject({ used: 42_000 })
    service = serve()
    expect(service.list()[0]?.context).toEqual(saved)
    const previous = store.latestStage(conversation.id, 'claude')!

    // A database upgraded from before summaries restores its last stage without opening the chat.
    const database = new DatabaseSync(path.join(root, 'antumi.db'))
    database.prepare('UPDATE conversation_stages SET context_usage = NULL WHERE id = ?').run(previous.id)
    database.close()
    expect(service.list()[0]?.context).toBeNull()
    await service.reconcile([])
    expect(service.list()[0]?.context).toEqual(saved)
    expect(store.missingContextStages()).toEqual([])

    const next = store.startStage(conversation.id, 'claude', null, 0)
    expect(service.list()[0]?.context).toBeNull()
    service.stageChatItems(conversation.id, previous.id)
    expect(service.list()[0]?.context).toBeNull()
    store.setStageContext(next.id, { used: 0, window: 200_000 })
    expect(service.list()[0]?.context).toEqual({ used: 0, window: 200_000 })
  })

  it('reads live settings for a fresh conversation without starting or changing the source', async () => {
    const extra = path.join(root, 'extra')
    mkdirSync(extra)
    const source = await service.create('claude', [root, extra])
    await service.send(source.id, 'old context')
    await settle()
    await service.setOption(source.id, 'permissionMode', 'plan')
    await settle()
    const state = service.stageChatItems(source.id, service.stages(source.id).at(-1)!.id).findLast((item) => item.kind === 'state')
    if (!state) throw new Error('expected a live chat state')
    const before = service.get(source.id)
    const messages = service.messages(source.id)
    const spawns = daemon.spawns.length
    expect(service.configuration(source.id)).toEqual({
      agent: 'claude', projectPaths: before.projectPaths, modelProvider: null,
      permissionMode: state.permissionMode, model: state.model, effort: state.effort
    })
    expect(service.configuration(source.id).projectPaths).not.toBe(before.projectPaths)
    expect(service.get(source.id)).toEqual(before)
    expect(service.messages(source.id)).toEqual(messages)
    expect(service.list()).toHaveLength(1)
    expect(daemon.spawns).toHaveLength(spawns)
  })

  it('lets the browser leave for a site once no agent is left to ask through', async () => {
    const running = await service.create('claude', [])
    await settle()
    expect(service.get(running.id).sessionId).not.toBeNull()
    const asked = service.askHost(running.id, 'mp.csdn.net', 'https://mp.csdn.net/')
    expect(await Promise.race([asked, new Promise((resolve) => setTimeout(() => resolve('waiting'), 20))])).toBe('waiting')
    await service.stop(running.id)
    await expect(service.askHost(running.id, 'mp.csdn.net', 'https://mp.csdn.net/')).resolves.toBe('allow')
  })

  it('offers to allow a site always, and hands that answer to the browser', async () => {
    const running = await service.create('claude', [])
    await settle()
    const asked = service.askHost(running.id, 'www.zhihu.com', 'https://www.zhihu.com/search?q=agents')
    const card = () => service.stageChatItems(running.id, service.stages(running.id).at(-1)!.id).find((item) => item.kind === 'approval')
    const approval = card()
    expect(approval?.kind === 'approval' && approval.choices?.map((choice) => choice.id)).toEqual(['allow', 'allowForSession', ALLOW_SITE_ALWAYS, 'deny'])
    await service.respond(running.id, approval!.kind === 'approval' ? approval!.requestId : '', { decision: 'allowForSession', choice: ALLOW_SITE_ALWAYS })
    await expect(asked).resolves.toBe(ALLOW_SITE_ALWAYS)
    expect(card()).toMatchObject({ resolution: 'allowedForSession', chosen: ALLOW_SITE_ALWAYS })
  })

  it('copies stopped settings after a restart without reviving the previous model effort', async () => {
    const source = await service.create('claude', [])
    await service.stop(source.id)
    await service.setOption(source.id, 'model', 'sonnet')
    await service.setOption(source.id, 'effort', 'high')
    await service.setOption(source.id, 'permissionMode', 'plan')
    expect(service.configuration(source.id)).toEqual({ agent: 'claude', projectPaths: [], modelProvider: null, permissionMode: 'plan', model: 'sonnet', effort: 'high' })
    await service.setOption(source.id, 'model', 'haiku')
    service = serve()
    expect(service.configuration(source.id)).toEqual({ agent: 'claude', projectPaths: [], modelProvider: null, permissionMode: 'plan', model: 'haiku', effort: null })
  })

  it('copies deferred settings and keeps a new conversation free of history and ownership', async () => {
    await service.create('claude', [])
    const source = await service.create('claude', [root], true, { deferStart: true, model: 'sonnet', effort: 'high', permissionMode: 'plan' })
    service.rename(source.id, 'original title')
    const configuration = service.configuration(source.id)
    expect(configuration).toEqual({ agent: 'claude', projectPaths: [realpathSync(root)], modelProvider: null, model: 'sonnet', effort: 'high', permissionMode: 'plan' })
    const created = await service.create(configuration.agent, configuration.projectPaths, true, {
      deferStart: true, model: configuration.model ?? undefined, effort: configuration.effort ?? undefined, permissionMode: configuration.permissionMode ?? undefined
    })
    expect(created).toMatchObject({ workspacePath: source.workspacePath, projectPaths: source.projectPaths, sessionId: null, chatOptions: source.chatOptions })
    expect(created.id).not.toBe(source.id)
    expect(created.title).not.toBe('original title')
    expect(service.messages(created.id)).toEqual([])
    expect(service.stages(created.id)).toEqual([])
    expect(created.forkedFromId).toBeNull()
  })

  it('creates a deferred helper in the parent workspace, with a locked title and asking by default', async () => {
    const parent = await service.create('claude', [], true, { deferStart: true })
    const helper = await service.create('claude', ['/ignored'], undefined, { helperOf: parent.id, deferStart: true })
    expect(helper).toMatchObject({ helperOf: parent.id, title: '小助手', titleLocked: true,
      workspacePath: parent.workspacePath, projectPaths: parent.projectPaths, sessionId: null,
      chatOptions: { permissionMode: 'ask' } })
    expect(store.chatOptions(helper.id).allowBypass).toBe(false)
    expect(daemon.spawns).toHaveLength(0)
    expect(service.helper(parent.id)?.id).toBe(helper.id)
    const reopened = new ConversationStore(path.join(root, 'antumi.db'))
    expect(reopened.helper(parent.id)?.id).toBe(helper.id)
    reopened.close()
    expect(() => service.rename(helper.id, 'renamed')).toThrow()
    await expect(service.respond(helper.id, 'request', { decision: 'allowForSession' })).rejects.toMatchObject({ reason: 'chat-option-invalid' })
    await service.continue(helper.id, true)
    expect(store.chatOptions(helper.id).allowBypass).toBe(true)
    expect(service.get(helper.id).chatOptions?.permissionMode).toBe('ask')
  })

  it('starts a helper in the mode picked for it, any but plan, and keeps one picked since', async () => {
    const parent = await service.create('claude', [], false, { deferStart: true })
    const helper = await service.create('claude', [], false, { helperOf: parent.id, deferStart: true, permissionMode: 'acceptEdits' })
    expect(service.get(helper.id).chatOptions?.permissionMode).toBe('acceptEdits')
    await service.setOption(helper.id, 'permissionMode', 'ask')
    expect(service.get(helper.id).chatOptions?.permissionMode).toBe('ask')
    await service.setOption(helper.id, 'permissionMode', 'acceptEdits')
    await expect(service.setOption(helper.id, 'permissionMode', 'plan')).rejects.toMatchObject({ reason: 'chat-option-invalid' })
    await expect(service.setOption(helper.id, 'permissionMode', 'readOnly')).rejects.toMatchObject({ reason: 'chat-option-invalid' })
    const other = await service.create('claude', [], false, { deferStart: true })
    await expect(service.create('claude', [], false, { helperOf: other.id, deferStart: true, permissionMode: 'plan' })).rejects.toMatchObject({ reason: 'chat-option-invalid' })
    expect(service.stages(helper.id)).toEqual([])
    await service.continue(helper.id)
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--permission-mode', 'acceptEdits']))
    expect(daemon.spawns.at(-1)?.args).not.toContain('--allow-dangerously-skip-permissions')
    // No such request is open: what matters is that the mode is not what turns it down.
    await expect(service.respond(helper.id, 'request', { decision: 'allow', mode: 'acceptEdits' })).rejects.not.toMatchObject({ reason: 'chat-option-invalid' })
    await expect(service.respond(helper.id, 'request', { decision: 'allow', mode: 'plan' })).rejects.toMatchObject({ reason: 'chat-option-invalid' })
  })

  it('starts a helper allowed to bypass with nothing asked', async () => {
    const parent = await service.create('claude', [], false, { deferStart: true })
    const helper = await service.create('claude', [], true, { helperOf: parent.id, deferStart: true, permissionMode: 'bypass' })
    expect(store.chatOptions(helper.id).allowBypass).toBe(true)
    await service.continue(helper.id)
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--permission-mode', 'bypassPermissions', '--allow-dangerously-skip-permissions']))
  })

  it('lets a deferred helper choose its model and effort before its first stage', async () => {
    // Started, so the models come from its stage rather than from a claude CLI on this machine.
    const parent = await service.create('claude', [])
    const helper = await service.create('claude', [], false, { helperOf: parent.id, deferStart: true, model: 'haiku' })
    await service.setOption(helper.id, 'model', 'sonnet')
    await service.setOption(helper.id, 'effort', 'high')
    expect(service.get(helper.id).chatOptions).toMatchObject({ permissionMode: 'ask', model: 'sonnet', effort: 'high' })
    await expect(service.setOption(helper.id, 'model', 'unknown')).rejects.toMatchObject({ reason: 'chat-option-invalid' })
    await service.setOption(helper.id, 'model', 'haiku')
    expect(service.get(helper.id).chatOptions).toMatchObject({ model: 'haiku', effort: null })
    expect(service.stages(helper.id)).toEqual([])
  })

  it.each(['delete', 'archive'] as const)('does not create an orphan helper while its parent is being %s', async (action) => {
    const parent = await service.create('claude', [], false, { deferStart: true })
    const creating = service.create('claude', [], false, { helperOf: parent.id, deferStart: true })
    const retiring = action === 'delete' ? service.delete(parent.id) : service.setArchived(parent.id, true)
    await expect(creating).rejects.toMatchObject({ reason: 'invalid-params' })
    await retiring
    expect(store.helper(parent.id)).toBeNull()
  })

  it('takes the current parent workspace if it moves while helper creation validates', async () => {
    const parent = await service.create('claude', [root], false, { deferStart: true })
    const creating = service.create('claude', [], false, { helperOf: parent.id, deferStart: true })
    const worktree = path.join(root, 'worktree')
    mkdirSync(worktree)
    store.moveWorkspace(parent.id, worktree, [worktree])
    expect(await creating).toMatchObject({ workspacePath: worktree, projectPaths: [worktree] })
  })

  it('inherits a task conversation worktree and projects, then deletes its helper with the task', async () => {
    const owner = tasks.create('Task')
    const workspace = path.join(root, 'task-worktree')
    mkdirSync(workspace)
    const parent = store.create('claude', workspace, [workspace, root], undefined, {}, { id: owner.id, title: owner.title })
    const helper = await service.create('claude', [], false, { helperOf: parent.id, deferStart: true })
    expect(helper.workspacePath).toBe(parent.workspacePath)
    expect(helper.projectPaths).toEqual(parent.projectPaths)
    await service.deleteForTask(owner.id)
    expect(store.get(helper.id)).toBeNull()
    expect(store.get(parent.id)).toBeNull()
    expect(existsSync(workspace)).toBe(true)
  })

  it('rejects missing, nested, group, squad, routine and archived helper parents', async () => {
    const parent = await service.create('claude', [], false, { deferStart: true })
    const helper = await service.create('claude', [], false, { helperOf: parent.id, deferStart: true })
    const group = store.create('claude', root, [root], undefined, {}, null, null, { id: randomUUID(), title: 'Member' })
    const routine = store.create('claude', root, [root], undefined, {}, null, { id: randomUUID(), title: 'Routine' })
    const squad = store.create('claude', root, [root])
    store.setSquad(squad.id, randomUUID(), false)
    const archived = await service.create('claude', [], false, { deferStart: true })
    await service.setArchived(archived.id, true)
    for (const id of [randomUUID(), helper.id, group.id, squad.id, routine.id, archived.id]) {
      await expect(service.create('claude', [], false, { helperOf: id, deferStart: true })).rejects.toThrow()
    }
  })

  it('allows only one helper even when created concurrently, and allows a new one after clearing', async () => {
    const parent = await service.create('claude', [], false, { deferStart: true })
    const results = await Promise.allSettled([
      service.create('claude', [], false, { helperOf: parent.id, deferStart: true }),
      service.create('claude', [], false, { helperOf: parent.id, deferStart: true })
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
    const helper = service.helper(parent.id)!
    await service.delete(helper.id)
    const next = await service.create('claude', [], false, { helperOf: parent.id, deferStart: true })
    expect(next.id).not.toBe(helper.id)
    expect(store.get(parent.id)).not.toBeNull()
  })

  it('keeps helpers out of lists and search, but includes them in git and capacity accounting', async () => {
    const parent = await service.create('claude', [root], false, { deferStart: true })
    const helper = await service.create('claude', [], false, { helperOf: parent.id, deferStart: true })
    store.startStage(parent.id, 'claude', null, 0)
    store.startStage(helper.id, 'claude', null, 0)
    say(parent.id, 'user', 'needle in main')
    say(helper.id, 'user', 'needle in helper')
    expect(service.list(true, true).map((conversation) => conversation.id)).toEqual([parent.id])
    expect(service.listAll().map((conversation) => conversation.id)).toContain(helper.id)
    expect(service.search('needle')).toEqual([{ conversationId: parent.id, snippet: 'needle in main' }])
    service.setCapacity({ maxConcurrentAgents: 1, agentConcurrency: { claude: 1 } }, () => {})
    await service.continue(helper.id)
    expect(service.capacityAvailable('claude')).toBe(false)
    await expect(service.continue(parent.id)).rejects.toMatchObject({ reason: 'agent-capacity' })
  })

  it.each(['delete', 'archive'] as const)('removes the helper when its parent is %s, leaving project files', async (action) => {
    const parent = await service.create('claude', [root], false, { deferStart: true })
    const helper = await service.create('claude', [], false, { helperOf: parent.id, deferStart: true })
    const file = path.join(root, 'keep.txt')
    writeFileSync(file, 'keep')
    await service.continue(helper.id)
    if (action === 'delete') await service.delete(parent.id)
    else await service.setArchived(parent.id, true)
    expect(store.get(helper.id)).toBeNull()
    if (action === 'archive') {
      expect(service.helper(parent.id)).toBeNull()
      await service.setArchived(parent.id, false)
      expect((await service.create('claude', [], false, { helperOf: parent.id, deferStart: true })).helperOf).toBe(parent.id)
    }
    expect(readFileSync(file, 'utf8')).toBe('keep')
    expect(daemon.killed).toHaveLength(1)
  })

  const delegateOf = async (parentId: string) => {
    const child = await service.create('claude', [], false, { deferStart: true })
    store.setProfile(child.id, AgentProfile.parse({ id: randomUUID(), name: 'Reviewer', agent: 'claude', archivedAt: null, createdAt: 1, updatedAt: 1 }), parentId, randomUUID())
    return child
  }

  it('puts delegated members away and takes them out with their caller', async () => {
    const parent = await service.create('claude', [root], false, { deferStart: true })
    const child = await delegateOf(parent.id)
    await service.continue(child.id)
    await service.setArchived(parent.id, true)
    expect(store.get(child.id)).toMatchObject({ sessionId: null, archivedAt: expect.any(Number) })
    expect(daemon.killed).toHaveLength(1)
    await service.setArchived(parent.id, false)
    expect(store.get(child.id)?.archivedAt).toBeNull()
  })

  it('deletes delegated members with their caller', async () => {
    const parent = await service.create('claude', [root], false, { deferStart: true })
    const child = await delegateOf(parent.id)
    const other = await delegateOf((await service.create('claude', [], false, { deferStart: true })).id)
    await service.continue(child.id)
    await service.delete(parent.id)
    expect(store.get(child.id)).toBeNull()
    expect(store.get(other.id)).not.toBeNull()
    expect(daemon.killed).toHaveLength(1)
  })

  it('tidies members a caller left behind: deleted with a deleted one, put away with an archived one', async () => {
    const archived = await service.create('claude', [], false, { deferStart: true })
    const live = await service.create('claude', [], false, { deferStart: true })
    const stray = await delegateOf(randomUUID())
    const shelved = await delegateOf(archived.id)
    const kept = await delegateOf(live.id)
    store.setArchived(archived.id, true)
    await service.tidyDelegates()
    expect(store.get(stray.id)).toBeNull()
    expect(store.get(shelved.id)?.archivedAt).toEqual(expect.any(Number))
    expect(store.get(kept.id)?.archivedAt).toBeNull()
  })

  it('does not start or send an agent turn while Git holds its repository', async () => {
    const created = await service.create('claude', [], false, { deferStart: true })
    service.setGitGuard(async () => { throw new Error('Git is busy') })
    await expect(service.continue(created.id)).rejects.toThrow('Git is busy')
    expect(daemon.spawns).toHaveLength(0)
    expect(service.get(created.id).starting).toBe(false)
    await expect(service.send(created.id, 'start')).rejects.toThrow('Git is busy')
    expect(service.isGitPending(created.id)).toBe(false)
    expect(daemon.spawns).toHaveLength(0)
  })

  it('verifies a phone file reference after send preparation and before writing to Codex', async () => {
    const project = path.join(root, 'project')
    mkdirSync(project)
    const file = path.join(project, 'fixture.md')
    writeFileSync(file, 'original')
    const chat = await codexOpens(service.create('codex', [project], false, { title: 'File reference fixture' }))
    await withLimits(async (limits) => {
      const rpc = chatRpc(limits)
      const phone: Connection = { ...connection, mobile: { access: 'operate', deviceId: 'fixture' } }
      const scope = { kind: 'conversation', id: chat.id } as const
      const [picked] = await rpc['conversations.searchProjectFiles']({ scope, query: 'fixture.md' }, phone)
      expect(picked?.identity).toBeDefined()
      const target = { kind: 'file', path: picked!.path, relative: picked!.relative } as const
      const verify = async () => rpc['conversations.validateProjectFiles']({
        scope, workspace: chat.workspacePath, targets: [{ ...target, identity: picked!.identity! }]
      }, phone)
      await expect(verify()).resolves.toEqual({ status: 'valid' })
      let unblock!: () => void
      let entered!: () => void
      const beforeSend = new Promise<void>((resolve) => { unblock = resolve })
      const preparing = new Promise<void>((resolve) => { entered = resolve })
      service.setGitGuard(() => { entered(); return beforeSend })
      const ref = randomUUID()
      const sends = () => daemon.written(chat.sessionId!).filter((frame) => JSON.stringify(frame).includes('"method":"turn/start"'))
      const send = rpc['conversations.send']({
        id: chat.id, ref, text: 'fixture.md',
        references: [{ start: 0, end: 'fixture.md'.length, target }],
        projectFileVerification: { workspace: chat.workspacePath, selections: [{ identity: picked!.identity! }] }
      }, phone)
      const rejected = expect(send).rejects.toMatchObject({ reason: 'project-file-changed' })
      await preparing
      renameSync(file, path.join(project, 'original.md'))
      writeFileSync(file, 'replacement')
      expect(sends()).toEqual([])
      unblock()
      await rejected
      expect(sends()).toEqual([])
      expect(service.sentRef(chat.id, ref, 0)).toBe(false)
    })
  })

  it.each(['deleted at natural drain', 'replaced before steer', 'workspace changed after restart', 'stable after restart', 'pairing revoked', 'proof unreadable'])(
    'revalidates an accepted phone file reference %s', async (scenario) => {
      const chat = await codexOpens(service.create('codex', []))
      await withLimits(async (limits) => {
        const rpc = chatRpc(limits)
        const phone: Connection = { ...connection, mobile: { deviceId: 'phone', access: 'operate' } }
        const id = chat.id
        const sessionId = chat.sessionId!
        const name = 'fixture-queued.md'
        const file = path.join(chat.workspacePath, name)
        writeFileSync(file, 'original')
        const [picked] = await rpc['conversations.searchProjectFiles']({ scope: { kind: 'conversation', id }, query: name }, phone)
        expect(picked?.identity).toMatch(/^[a-f0-9]{64}$/)
        const ref = randomUUID()
        const deliveryAttempt = randomUUID()
        const references = [{ start: 0, end: name.length, target: { kind: 'file' as const, path: file, relative: name } }]
        const image = await attachmentsAt(root).put(pngBytes(2, 2))
        const message = { id, ref, text: name, references, images: [image.id], queue: true, deliveryAttempt,
          projectFileVerification: { workspace: chat.workspacePath, selections: [{ identity: picked!.identity! }] } }
        const records = () => service.stages(id).flatMap((stage) => ChatLog.of(path.join(root, 'sessions'), id, stage.id).read().records)
        const queue = () => service.chatPage(id).items.findLast((item) => item.kind === 'state')?.queue
        const writes = () => daemon.writes.filter(({ frame }) => JSON.stringify(frame).includes(name))
        await service.send(id, 'keep a fixture turn open')
        daemon.emit(sessionId, { method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-1' } } })
        await expect(rpc['conversations.send'](message, phone)).resolves.toEqual({ ok: true })
        expect(queue()).toMatchObject([{ ref, text: name, held: false, images: [{ id: image.id }], references }])
        expect(writes()).toHaveLength(0)

        if (scenario === 'deleted at natural drain' || scenario === 'pairing revoked') {
          if (scenario === 'deleted at natural drain') rmSync(file)
          else mobileStore.setAccess('phone', 'view')
          const later = 'later legacy queue message'
          await service.send(id, later, [], true, false, 'next-legacy')
          daemon.emit(sessionId, { method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } })
          await vi.waitFor(() => expect(daemon.written(sessionId).filter((frame) => JSON.stringify(frame).includes(later))).toHaveLength(1))
        } else if (scenario === 'replaced before steer') {
          renameSync(file, file + '.old')
          writeFileSync(file, 'replacement')
          await expect(rpc['conversations.sendQueued']({ id, ref, now: true }, phone)).rejects.toMatchObject({ reason: 'project-file-changed' })
        } else {
          daemon.exit(sessionId, 1)
          if (scenario === 'proof unreadable') {
            const stage = service.stages(id).at(-1)!
            const log = ChatLog.of(path.join(root, 'sessions'), id, stage.id)
            const line = log.read().records.find((record) => record.dir === 'queue' && record.ref === ref)
            expect(line).toMatchObject({ phoneFiles: { workspace: chat.workspacePath } })
            const lines = readFileSync(log.file, 'utf8').split('\n')
            const index = lines.findIndex((text) => text.includes(`"ref":"${ref}"`) && text.includes('"phoneFiles":'))
            expect(index).toBeGreaterThanOrEqual(0)
            lines[index] = JSON.stringify({ ...line, phoneFiles: { workspace: true } })
            writeFileSync(log.file, lines.join('\n'))
          }
          store.close()
          store = new ConversationStore(path.join(root, 'antumi.db'))
          service = serve()
          const recovery = chatRpc(limits)
          if (scenario === 'workspace changed after restart') {
            const other = path.join(root, 'other')
            mkdirSync(other)
            writeFileSync(path.join(other, name), 'another checkout')
            store.moveWorkspace(id, other, [other])
          }
          await codexOpens(service.continue(id))
          const release = () => recovery['conversations.sendQueued']({ id, ref, now: false }, phone)
          if (scenario === 'stable after restart') {
            await Promise.allSettled([release(), release()])
            await vi.waitFor(() => expect(writes()).toHaveLength(1))
            expect(queue()).toEqual([])
            expect(records().filter((record) => record.dir === 'out' || record.dir === 'receipt').filter((record) => record.ref === ref).map((record) => record.dir))
              .toEqual(['out', 'receipt'])
            return
          }
          await expect(release()).rejects.toMatchObject({
            reason: scenario === 'proof unreadable' ? 'project-file-unknown' : 'project-file-workspace-changed'
          })
        }
        await vi.waitFor(() => expect(queue()).toMatchObject([{ ref, text: name, held: true, images: [{ id: image.id }], references }]))
        expect(records().filter((record) => (record.dir === 'out' || record.dir === 'receipt') && record.ref === ref)).toEqual([])
        expect(writes()).toHaveLength(0)
      }).finally(() => service.stop(chat.id))
    }
  )

  it('retires a missing daemon session before resuming the same conversation', async () => {
    const first = await service.create('claude', [])
    daemon.reply = () => {}
    await service.send(first.id, 'first')
    await service.send(first.id, 'queued before daemon restart', [], true, false, 'surviving-queue')
    daemon.sessions.delete(first.sessionId!)
    await service.reconcile([], Date.now() + 1)
    expect(service.get(first.id).sessionId).toBeNull()
    expect(service.stageChatItems(first.id, service.stages(first.id)[0]!.id).filter((item) => item.kind === 'turn')).toMatchObject([{ state: 'interrupted' }])
    const next = await service.continue(first.id)
    await service.send(first.id, 'next', [], false, false, 'next-ref')
    expect(daemon.written(next.sessionId!).at(-1)).toMatchObject({ type: 'user', message: { content: 'next' } })
    expect(service.chatPage(first.id).items.filter((item) => item.id === 'u:next-ref')).toHaveLength(1)
    expect(service.chatPage(first.id).items.findLast((item) => item.kind === 'state')).toMatchObject({ queue: [{ ref: 'surviving-queue', held: true }] })
  })

  it('reconciles a particular send attempt by ref across stages and paginated history', async () => {
    await withLimits(async (limits) => {
      const chat = await service.create('claude', [], false, { title: 'Delivery evidence' })
      const rpc = chatRpc(limits)
      daemon.reply = () => {}
      const ref = randomUUID()
      const first = randomUUID()
      const second = randomUUID()
      const outgoing = { id: chat.id, ref, text: 'one real write' }
      const send = (attempt: string, queue = false, message = outgoing) =>
        rpc['conversations.send']({ ...message, queue, ...{ deliveryAttempt: attempt } }, connection)
      const watch = (attempt: string, limit?: number, message = outgoing) => {
        const delivery = { ref: message.ref, attempt }
        return rpc['conversations.watchChat']({ id: chat.id, limit, ...{ delivery } }, connection)
      }

      const request = daemon.request
      const requests = vi.spyOn(daemon, 'request').mockRejectedValueOnce(new Rejection('session-not-found'))
      await expect(send(first)).rejects.toMatchObject({ reason: 'session-not-found' })
      expect(await watch(first)).toMatchObject({ deliveryStatus: 'undelivered' })
      expect(await watch(second)).toMatchObject({ deliveryStatus: 'uncertain' })
      await service.continue(chat.id)
      requests.mockImplementation(async (method, params) => {
        const result = await request(method, params)
        if (method === 'write' && JSON.stringify(params).includes(outgoing.text)) throw new Error('daemon lost its write reply')
        return result
      })
      await expect(send(second)).rejects.toMatchObject({ reason: 'delivery-uncertain' })
      const page = await watch(second)
      expect(page.items.filter((item) => item.id === `u:${ref}`)).toMatchObject([{ delivery: 'undelivered' }, { kind: 'user' }])
      expect(await watch(second, 1)).toMatchObject({ deliveryStatus: 'uncertain' })
      expect(page).toMatchObject({ deliveryStatus: 'uncertain' })
      expect(await watch(first)).toMatchObject({ deliveryStatus: 'uncertain' })
      await expect(send(second)).rejects.toMatchObject({ reason: 'delivery-uncertain' })
      expect(daemon.writes.filter(({ frame }) => JSON.stringify(frame).includes(outgoing.text))).toHaveLength(1)

      const queued = { ...outgoing, ref: randomUUID(), text: 'queued once' }
      await send(first, true, queued)
      expect(await watch(first, 1, queued)).toMatchObject({ deliveryStatus: 'queued' })
      expect(await watch(second, 1, queued)).toMatchObject({ deliveryStatus: 'uncertain' })
      await service.sendQueued(chat.id, queued.ref, true)
      expect(await watch(first, 1, queued)).toMatchObject({ deliveryStatus: 'submitted' })
      expect(daemon.writes.filter(({ frame }) => JSON.stringify(frame).includes(queued.text))).toHaveLength(1)

      const stage = service.stages(chat.id).at(-1)!
      ChatLog.of(path.join(root, 'sessions'), chat.id, stage.id).append([{ dir: 'receipt', at: Date.now(), ref }])
      service = serve()
      const reopened = chatRpc(limits)
      const delivery = { ref, attempt: second }
      expect(await reopened['conversations.watchChat']({ id: chat.id, limit: 1, ...{ delivery } }, connection)).toMatchObject({ deliveryStatus: 'submitted' })
      expect(daemon.writes.filter(({ frame }) => JSON.stringify(frame).includes(outgoing.text))).toHaveLength(1)
    })
  })

  it('synchronizes a turn retry without changing an unattended question or quota resume', async () => {
    const chat = await codexOpens(service.create('codex', [], false, { title: 'Unattended retry' }))
    await withLimits(async (limits, schedules) => {
      const rpc = chatRpc(limits)
      const sessionId = chat.sessionId!
      const stage = service.stages(chat.id).at(-1)!
      const ref = randomUUID()
      await service.send(chat.id, 'original prompt', [], false, false, ref)
      daemon.emit(sessionId, { method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-1' } } })
      const itemId = 'retry-confirmed'
      ChatLog.of(path.join(root, 'sessions'), chat.id, stage.id).append([
        { dir: 'retry', at: Date.now(), noticeId: itemId, ref }
      ])
      const limit = { stageId: stage.id, itemId: 'limit:before-sync' }
      schedules.createResume(chat.id, limit, Date.now() + 60_000)
      const plan = schedules.runForLimit(limit)
      const writes = daemon.writes.length
      service.questionWaitMs = 100
      service.markUnattended(chat.id, 'acceptEdits', 'acceptEdits')
      daemon.emit(sessionId, { id: 4, method: 'item/tool/requestUserInput', params: {
        threadId: 'thread-1', turnId: 'turn-1', questions: [{ id: 'q1', header: 'Question', question: 'Continue?', options: [{ label: 'yes' }] }]
      } })
      expect(service.get(chat.id).chat?.request).toMatchObject({ kind: 'question' })
      const params = { id: chat.id, stageId: stage.id, itemId }
      await expect(rpc['conversations.retryTurn']({ ...params, syncOnly: true }, connection)).resolves.toEqual({ ok: true })
      expect({ unattended: service.isUnattended(chat.id), resume: schedules.runForLimit(limit)?.status }).toEqual({ unattended: true, resume: 'waiting' })
      expect(schedules.runForLimit(limit)).toEqual(plan)
      expect(daemon.writes).toHaveLength(writes)
      await vi.waitFor(() => expect(service.get(chat.id).chat?.request).toBeUndefined())
      expect(daemon.writes.length).toBeGreaterThan(writes)
      await expect(rpc['conversations.retryTurn'](params, connection)).resolves.toEqual({ ok: true })
      expect(service.isUnattended(chat.id)).toBe(false)
      expect(schedules.runForLimit(limit)?.status).toBe('cancelled')
      await expect(rpc['conversations.retryTurn']({ ...params, itemId: 'missing', syncOnly: true }, connection)).rejects.toMatchObject({ reason: 'chat-item-not-found' })
    })
  })

  it('does not treat a bare retry write as a receipt after the daemon loses its response', async () => {
    const chat = await service.create('claude', [])
    daemon.reply = () => {}
    const request = daemon.request
    vi.spyOn(daemon, 'request').mockRejectedValueOnce(new Rejection('session-not-found'))
    await expect(service.send(chat.id, 'retry lost receipt', [], false, false, 'original')).rejects.toMatchObject({ reason: 'session-not-found' })
    const stage = service.stages(chat.id).at(-1)!
    vi.spyOn(daemon, 'request').mockImplementation(async (method, params) => {
      const result = await request(method, params)
      if (method === 'write' && JSON.stringify(params).includes('retry lost receipt')) throw new Error('daemon disconnected after writing')
      return result
    })
    const retry = () => service.retryTurn(chat.id, stage.id, 'send-failed:original')
    await expect(retry()).rejects.toMatchObject({ reason: 'delivery-uncertain' })
    const originalSession = service.get(chat.id).sessionId
    await expect(retry()).rejects.toMatchObject({ reason: 'delivery-uncertain' })
    service = serve()
    await service.reconcile((await daemon.request('list', {})).sessions)
    await expect(retry()).rejects.toMatchObject({ reason: 'delivery-uncertain' })
    expect(service.get(chat.id).sessionId).toBe(originalSession)
    expect(daemon.writes.filter(({ frame }) => JSON.stringify(frame).includes('retry lost receipt'))).toHaveLength(1)
  })

  it('dispatches one retry of a submitted turn across a lost daemon response and restart', async () => {
    if (!antigravity.launch) throw new Error('missing Antigravity launch')
    const prepare = vi.spyOn(antigravity.launch, 'prepare').mockResolvedValue({})
    const backend = vi.spyOn(antigravity, 'resolveBackend').mockResolvedValue('agy-cli')
    const request = daemon.request
    let repliesLost = false
    const promptWrites = () => daemon.writes.filter(({ frame }) => JSON.stringify(frame).includes('"method":"session/prompt"'))
    const spy = vi.spyOn(daemon, 'request').mockImplementation(async (method, params) => {
      const result = await request(method, params)
      if (method !== 'write') return result
      const write = daemon.writes.at(-1)
      if (!write?.frame || typeof write.frame !== 'object') return result
      const frame = write.frame
      const id = Reflect.get(frame, 'id')
      if (id === 'antigravity-init') daemon.emit(write.sessionId, {
        id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, authMethods: [{ id: 'oauth-personal' }] }
      })
      if (id === 'antigravity-auth') daemon.emit(write.sessionId, { id, result: {} })
      if (id === 'antigravity-session') daemon.emit(write.sessionId, {
        id, result: { sessionId: 'provider-thread', configOptions: [
          { id: 'mode', name: 'Mode', category: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] }
        ] }
      })
      if (Reflect.get(frame, 'method') === 'session/prompt') {
        if (repliesLost) throw new Error('daemon lost its reply after forwarding this prompt')
        daemon.emit(write.sessionId, { id, result: { stopReason: 'end_turn' } })
      }
      return result
    })
    try {
      const chat = await service.create('antigravity', [], false, { permissionMode: 'ask' })
      await service.send(chat.id, 'retry this submitted turn', [], false, false, 'submitted')
      expect(service.delegationReceipt(chat.id, 'submitted')).toBe('submitted')
      const origin = service.stages(chat.id).at(-1)!
      await service.stop(chat.id)
      const notice = (stageId: string, userItemId: string, id: string) =>
        ChatLog.of(path.join(root, 'sessions'), chat.id, stageId).append([{
          dir: 'note', at: Date.now(), id, level: 'error', text: 'execution failed', action: { kind: 'retryTurn', userItemId }
        }])
      notice(origin.id, 'u:submitted', 'retry-first')
      service = serve()
      repliesLost = true
      const retry = (syncOnly = false) => service.retryTurn(chat.id, origin.id, 'retry-first', undefined, syncOnly)
      await expect(retry()).rejects.toMatchObject({ reason: 'delivery-uncertain' })
      const retryStage = service.stages(chat.id).at(-1)!
      const user = service.stageChatItems(chat.id, retryStage.id).find((item) => item.kind === 'user')
      if (!user) throw new Error('missing retry prompt')
      await service.stop(chat.id)
      const [repeated, synced] = await Promise.allSettled([retry(), retry(true)])
      expect(promptWrites()).toHaveLength(2)
      expect(repeated).toMatchObject({ status: 'rejected', reason: { reason: 'delivery-uncertain' } })
      expect(synced).toMatchObject({ status: 'rejected', reason: { reason: 'delivery-uncertain' } })
      service = serve()
      await service.reconcile((await daemon.request('list', {})).sessions)
      await expect(retry()).rejects.toMatchObject({ reason: 'delivery-uncertain' })
      expect(promptWrites()).toHaveLength(2)

      ChatLog.of(path.join(root, 'sessions'), chat.id, retryStage.id).append([
        { dir: 'receipt', at: Date.now(), ref: user.id.slice(2) }
      ])
      notice(retryStage.id, user.id, 'retry-later-failure')
      service = serve()
      await retry(true)
      expect(promptWrites()).toHaveLength(2)
      repliesLost = false
      await service.retryTurn(chat.id, retryStage.id, 'retry-later-failure')
      expect(promptWrites()).toHaveLength(3)
    } finally {
      spy.mockRestore()
      prepare.mockRestore()
      backend.mockRestore()
    }
  })

  it('keeps the queue of an agent that crashed mid-turn, held, for the next stage', async () => {
    const first = await service.create('claude', [])
    daemon.reply = () => {}
    await service.send(first.id, 'first')
    await service.send(first.id, 'queued before the crash', [], true, false, 'crash-queue')
    daemon.exit(first.sessionId!, 137)
    await settle()
    expect(service.get(first.id).sessionId).toBeNull()
    await service.continue(first.id)
    expect(service.chatPage(first.id).items.findLast((item) => item.kind === 'state')).toMatchObject({ queue: [{ ref: 'crash-queue', held: true }] })
  })

  it('leaves nothing to restore after a clean exit', async () => {
    const first = await service.create('claude', [])
    daemon.exit(first.sessionId!, 0)
    await settle()
    await service.continue(first.id)
    expect(service.chatPage(first.id).items.findLast((item) => item.kind === 'state')).toMatchObject({ queue: [] })
  })

  it('persists a rejected send as undelivered and lets the same ref be sent after reconnecting', async () => {
    const first = await service.create('claude', [])
    const image = await attachmentsAt(root).put(pngBytes(2, 2))
    vi.spyOn(daemon, 'request').mockRejectedValueOnce(new Rejection('session-not-found'))
    await expect(service.send(first.id, 'retry', [image.id], false, false, 'retry')).rejects.toMatchObject({ reason: 'session-not-found' })
    expect(service.get(first.id).sessionId).toBeNull()
    expect(service.sentRef(first.id, 'retry', 0)).toBe(false)
    expect(service.sourceDeliveryReceipt(first.id, 'retry', 'uncertain')).toEqual({ state: 'failed' })
    service = serve()
    expect(service.sentRef(first.id, 'retry', 0)).toBe(false)
    const next = await service.continue(first.id)
    await service.send(first.id, 'retry', [image.id], false, false, 'retry')
    expect(daemon.written(next.sessionId!).at(-1)).toMatchObject({ type: 'user', message: { content: [{ type: 'image' }, { type: 'text', text: 'retry' }] } })
    expect(service.sentRef(first.id, 'retry', 0)).toBe(true)
    expect(service.sourceDeliveryReceipt(first.id, 'retry', 'uncertain')).toEqual({ state: 'submitted' })
  })

  it('keeps later queued messages held when a queued send is rejected and retried', async () => {
    const first = await service.create('claude', [])
    daemon.reply = () => {}
    await service.send(first.id, 'first')
    await service.send(first.id, 'second', [], true, false, 'second')
    await service.send(first.id, 'third', [], true, false, 'third')
    vi.spyOn(daemon, 'request').mockRejectedValueOnce(new Rejection('session-not-found'))
    daemon.emit(first.sessionId!, { type: 'result', subtype: 'success', terminal_reason: 'completed' })
    await settle()
    expect(service.get(first.id).sessionId).toBeNull()
    const stage = service.stages(first.id).at(-1)!
    expect(service.stageChatItems(first.id, stage.id).find((item) => item.id === 'send-failed:second')).toMatchObject({ kind: 'notice', action: { kind: 'retryTurn', userItemId: 'u:second' } })
    await service.retryTurn(first.id, stage.id, 'send-failed:second')
    const next = service.get(first.id).sessionId!
    expect(daemon.written(next).filter((frame) => JSON.stringify(frame).includes('"type":"user"'))).toMatchObject([{ message: { content: 'second' } }])
    expect(service.chatPage(first.id).items.findLast((item) => item.kind === 'state')).toMatchObject({ queue: [{ ref: 'third', text: 'third', held: true }] })
  })

  it('stops only the unacknowledged Codex process when no turn id is available', async () => {
    const other = await service.create('claude', [])
    const created = await codexOpens(service.create('codex', []))
    await service.send(created.id, 'no response')
    await service.interrupt(created.id)
    expect(service.get(created.id).sessionId).toBeNull()
    expect(daemon.killed).toEqual([{ sessionId: created.sessionId, force: false }])
    expect(service.get(other.id).sessionId).toBe(other.sessionId)
    expect(service.stages(created.id).at(-1)?.endedAt).not.toBeNull()
  })

  it('starts a fresh Codex thread when a rejected first prompt left no saved rollout', async () => {
    const first = await codexOpens(service.create('codex', []), 'unsaved')
    vi.spyOn(daemon, 'request').mockRejectedValueOnce(new Rejection('session-not-found'))
    await expect(service.send(first.id, 'retry', [], false, false, 'retry')).rejects.toMatchObject({ reason: 'session-not-found' })
    const starting = service.continue(first.id)
    const resuming = `pipe-${daemon.spawns.length + 1}`
    const asked = (method: string) => daemon.written(resuming).some((frame) => JSON.stringify(frame).includes(`"method":"${method}"`))
    while (!asked('initialize')) await settle()
    daemon.emit(resuming, { id: 'antumi-init', result: {} })
    while (!asked('thread/resume')) await settle()
    daemon.emit(resuming, { id: 'antumi-thread', error: { code: -32600, message: 'no rollout found for thread id unsaved' } })
    const next = await codexOpens(starting, 'saved')
    expect(daemon.written(next.sessionId!).some((frame) => JSON.stringify(frame).includes('"method":"thread/start"'))).toBe(true)
    await service.send(first.id, 'retry', [], false, false, 'retry')
    expect(daemon.written(next.sessionId!).filter((frame) => JSON.stringify(frame).includes('"method":"turn/start"'))).toHaveLength(1)
  })

  it('keeps the old queue when a handoff fails before the new stage commits', async () => {
    const first = await service.create('claude', [])
    const request = daemon.request
    daemon.reply = () => {}
    await service.send(first.id, 'first')
    await service.send(first.id, 'second', [], true, false, 'second')
    await service.send(first.id, 'third', [], true, false, 'third')
    vi.spyOn(daemon, 'request').mockRejectedValueOnce(new Rejection('session-not-found'))
    daemon.emit(first.sessionId!, { type: 'result', subtype: 'success', terminal_reason: 'completed' })
    await settle()
    const previous = service.stages(first.id).at(-1)!
    vi.spyOn(daemon, 'request').mockImplementation(async (method, params) => {
      if (method === 'write' && 'data' in params && params.data.includes('移交')) throw new Rejection('daemon-unavailable')
      return request(method, params)
    })
    const handoff = codexOpens(service.handoff(first.id, 'codex', 'continue', false))
    await expect(handoff).rejects.toMatchObject({ reason: 'delivery-uncertain' })
    expect(service.stages(first.id)).toHaveLength(1)
    expect(service.stageChatItems(first.id, previous.id).find((item) => item.kind === 'state')).toMatchObject({ queue: [{ ref: 'second' }, { ref: 'third' }] })
  })

  it('blocks replay of a written steer until Codex confirms it', async () => {
    const first = await codexOpens(service.create('codex', []))
    await service.send(first.id, 'first')
    daemon.emit(first.sessionId!, { id: 'antumi-turn-1', result: { turn: { id: 'turn-1' } } })
    await service.send(first.id, 'steer', [], false, true, 'steer')
    expect(service.chatPage(first.id).items.find((item) => item.id === 'u:steer')).toBeUndefined()
    expect(service.sentRef(first.id, 'steer', 0)).toBe(false)
    const writes = daemon.written(first.sessionId!).length
    await expect(service.send(first.id, 'steer', [], false, true, 'steer')).rejects.toMatchObject({ reason: 'delivery-uncertain' })
    expect(daemon.written(first.sessionId!)).toHaveLength(writes)
    daemon.emit(first.sessionId!, { id: 'antumi-steer-1', result: { turnId: 'turn-1' } })
    expect(service.sentRef(first.id, 'steer', 0)).toBe(true)
    await service.stop(first.id)
    service = serve()
    expect(service.sentRef(first.id, 'steer', 0)).toBe(true)
  })

  it('lets a desktop client take back a refused Codex steer with its original fields', async () => {
    const chat = await codexOpens(service.create('codex', []))
    const sessionId = chat.sessionId!
    const image = await attachmentsAt(root).put(pngBytes(2, 2))
    const text = '/work/repo/readme.md  keep  both spaces'
    const references = [{ start: 0, end: '/work/repo/readme.md'.length, target: { kind: 'file' as const, path: '/work/repo/readme.md', relative: null } }]
    const ref = randomUUID()
    const deliveryAttempt = randomUUID()
    await service.send(chat.id, 'first')
    service.recordGitChange(chat.id, path.join(root, 'repo'), 'topic')
    const prefix = branchSwitchMessage(['repo 现在在分支 topic'], '')
    daemon.emit(sessionId, { id: 'antumi-turn-1', result: { turn: { id: 'running' } } })
    await withLimits(async (limits) => {
      const handlers = chatRpc(limits)
      await handlers['conversations.send']({ id: chat.id, text, images: [image.id], references, steer: true, ref, deliveryAttempt }, connection)
      daemon.emit(sessionId, { id: 'antumi-steer-1', error: { code: -32600, message: 'no active turn' } })
      const state = service.chatPage(chat.id).items.findLast((item) => item.kind === 'state')
      expect(state).toMatchObject({ queue: [{ ref, text: prefix + text, images: [{ id: image.id }], references: references.map((reference) => ({ ...reference, start: reference.start + prefix.length, end: reference.end + prefix.length })), deliveryAttempt, literalSlashPrompt: true }] })
      await handlers['conversations.cancelQueued']({ id: chat.id, ref, requireQueued: true }, connection)
      expect(service.chatPage(chat.id).items.findLast((item) => item.kind === 'state')).toMatchObject({ queue: [] })
    }).finally(() => service.stop(chat.id))
  })

  it('settles an interrupted turn only once the agent says it ended, and at once when idle', async () => {
    const first = await service.create('claude', [])
    await service.settled(first.id)
    daemon.reply = () => {}
    await service.send(first.id, 'long work')
    await service.interrupt(first.id)
    let settled = false
    const waiting = service.settled(first.id).then(() => { settled = true })
    await settle()
    expect(settled).toBe(false)
    daemon.emit(first.sessionId!, { type: 'result', subtype: 'success', terminal_reason: 'completed' })
    await waiting
    expect(service.get(first.id).chat?.turn).toBe('idle')
  })

  it('does not stop a replacement session when an earlier cancel fails late', async () => {
    const first = await codexOpens(service.create('codex', []))
    await service.send(first.id, 'first')
    daemon.emit(first.sessionId!, { id: 'antumi-turn-1', result: { turn: { id: 'turn-1' } } })
    const request = daemon.request
    vi.spyOn(daemon, 'request').mockImplementation(async (method, params) => {
      if (method === 'write' && 'data' in params && params.data.includes('turn/interrupt')) {
        daemon.exit(first.sessionId!, 143)
        await codexOpens(service.continue(first.id), 'replacement')
        throw new Rejection('daemon-unavailable')
      }
      return request(method, params)
    })
    await service.interrupt(first.id)
    expect(service.get(first.id).sessionId).not.toBe(first.sessionId)
    expect(service.get(first.id).sessionId).not.toBeNull()
    expect(daemon.killed).toHaveLength(0)
  })

  it('commits and pushes only a conversation project, while its agent is idle', async () => {
    const repo = path.join(root, 'app')
    const remote = path.join(root, 'origin.git')
    execFileSync('git', ['init', '--bare', '-q', remote])
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Antumi Test'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'antumi@example.com'])
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', remote])
    writeFileSync(path.join(repo, 'note.txt'), 'hello\n')
    const echo = daemon.reply
    daemon.reply = () => {}
    const created = await service.create('claude', [repo])
    const project = created.projectPaths[0]!
    await service.send(created.id, 'still going')
    await settle()

    await expect(service.commitPush(created.id, project, 'feat: add note')).rejects.toMatchObject({ reason: 'chat-busy' })
    // The turn ends.
    echo(created.sessionId!, 'still going')
    await settle()
    await expect(service.commitPush(created.id, root, 'feat: add note')).rejects.toMatchObject({ reason: 'repo-not-found' })
    const result = await service.commitPush(created.id, project, 'feat: add note')

    expect(result).toMatchObject({ branch: 'main', upstream: 'origin/main' })
    expect(execFileSync('git', ['-C', remote, 'log', '-1', '--format=%s', 'refs/heads/main'], { encoding: 'utf8' }).trim()).toBe('feat: add note')
  })

  it('creates a conversation before its agent handshake and keeps the chosen mode for launch', async () => {
    const created = await service.create('codex', [], false, { permissionMode: 'plan', deferStart: true })
    expect(created.sessionId).toBeNull()
    expect(created.chatOptions?.permissionMode).toBe('plan')
    expect(store.get(created.id)).not.toBeNull()
    expect(daemon.spawns).toHaveLength(0)
    expect(service.stages(created.id)).toHaveLength(0)

    let ready = false
    const starting = service.continue(created.id).then((conversation) => { ready = true; return conversation })
    await settle()
    expect(daemon.spawns).toHaveLength(1)
    expect(ready).toBe(false)
    expect(service.get(created.id).sessionId).toBe('pipe-1')
    expect(service.get(created.id).starting).toBe(true)
    daemon.emit('pipe-1', { id: 'antumi-init', result: {} })
    await settle()
    daemon.emit('pipe-1', { id: 'antumi-thread', result: { thread: { id: 'new-thread' } } })
    await expect(starting).resolves.toMatchObject({ id: created.id, sessionId: 'pipe-1', starting: false })
    expect(service.get(created.id).starting).toBe(false)
  })

  it('keeps a deferred conversation after launch fails and sends a retried message once', async () => {
    const created = await service.create('claude', [], false, { permissionMode: 'plan', deferStart: true })
    daemon.answerInit = false
    const starting = service.continue(created.id)
    const failed = expect(starting).rejects.toThrow()
    await settle()
    daemon.exit('pipe-1', 1)
    await failed
    expect(service.get(created.id)).toMatchObject({ sessionId: null, starting: false, chatOptions: { permissionMode: 'plan' } })

    daemon.answerInit = true
    const continued = await service.continue(created.id)
    daemon.reply = () => {}
    const ref = randomUUID()
    await service.send(created.id, 'first message', [], false, false, ref)
    await service.send(created.id, 'first message', [], false, false, ref)
    expect(daemon.written(continued.sessionId!).filter((frame) => JSON.stringify(frame).includes('first message'))).toHaveLength(1)
    expect(service.chatPage(created.id).items.filter((item) => item.kind === 'user')).toHaveLength(1)
    await service.stop(created.id)
    service = serve()
    const resumed = await service.continue(created.id)
    await service.send(created.id, 'first message', [], false, false, ref)
    expect(daemon.written(resumed.sessionId!).filter((frame) => JSON.stringify(frame).includes('first message'))).toHaveLength(0)
  })

  it.each([
    ['failure', 'exit event'], ['timeout', 'missing after reconnect']
  ])('keeps a Codex launch %s claimed until %s', async (failure, confirmation) => {
    const first = await codexOpens(service.create('codex', []), 'original-thread')
    await service.stop(first.id)
    const originalStage = service.stages(first.id)[0]!
    const old = 'pipe-2'
    const dispatches = () => daemon.writes.filter(({ frame }) => JSON.stringify(frame).includes('"method":"turn/start"')).map(({ sessionId }) => sessionId)
    const live = () => [...daemon.sessions].filter(([, session]) => session.exitCode === null).map(([id]) => id)
    daemon.exitOnKill = false
    try {
      if (failure === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const starting = service.continue(first.id)
      const failed = expect(starting).rejects.toMatchObject({ reason: failure === 'timeout' ? 'chat-start-timeout' : 'chat-start-failed' })
      await vi.waitFor(() => expect(daemon.written(old)).toContainEqual(expect.objectContaining({ method: 'initialize' })))
      if (failure === 'timeout') {
        // Reproduce the start deadline without sleeping for the adapter's real handshake timeout.
        await vi.advanceTimersByTimeAsync(120_000)
      } else daemon.emit(old, { id: 'antumi-init', error: { code: -32603, message: 'fixture refused initialization' } })
      await failed
      vi.useRealTimers()
      const trace = (step: string) => {
        if (process.env.ANTUMI_SESSION_FIXTURE_TRACE) console.info('failed start fixture', { step, live: live(), spawns: daemon.spawns.length,
          dispatches: dispatches(), sessionId: service.get(first.id).sessionId, stages: service.stages(first.id).map((stage) => [stage.sessionId, stage.endedAt !== null]) })
      }
      trace('force kill acknowledged')
      expect(live()).toEqual([old])
      expect(daemon.killed).toContainEqual({ sessionId: old, force: true })
      expect(service.get(first.id)).toMatchObject({ sessionId: old, starting: false })
      expect(service.stages(first.id).at(-1)).toMatchObject({ sessionId: old, endedAt: null })

      service = serve()
      await service.reconcile((await daemon.request('list', {})).sessions)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const attempts = [service.continue(first.id), service.continue(first.id), service.send(first.id, 'fixture while stopping')]
      const blocked = Promise.allSettled(attempts)
      await vi.advanceTimersByTimeAsync(10_000)
      vi.useRealTimers()
      expect((await blocked).every((result) => result.status === 'rejected')).toBe(true)
      trace('restarted core, concurrent continue and send')
      expect(live()).toEqual([old])
      expect(daemon.spawns).toHaveLength(2)
      expect(dispatches()).toEqual([])

      if (confirmation === 'exit event') {
        daemon.exit(old, 137)
        await vi.waitFor(() => expect(service.get(first.id).sessionId).toBeNull())
      } else {
        daemon.sessions.delete(old)
        await service.reconcile((await daemon.request('list', {})).sessions)
      }
      expect(service.get(first.id).sessionId).toBeNull()
      expect(service.stages(first.id)).toEqual([originalStage])
      const resumed = await codexOpens(service.continue(first.id), 'original-thread')
      expect(live()).toEqual([resumed.sessionId])
      expect(daemon.written(resumed.sessionId!)).toContainEqual(expect.objectContaining({ method: 'thread/resume' }))
      await service.send(first.id, 'fixture after recovery', [], false, false, 'recovered')
      await service.send(first.id, 'fixture after recovery', [], false, false, 'recovered')
      trace('resumed and sent once')
      expect(daemon.spawns).toHaveLength(3)
      expect(dispatches()).toEqual([resumed.sessionId])
    } finally {
      vi.useRealTimers()
      for (const session of live()) daemon.exit(session, 137)
      await settle()
    }
  })

  it('claims a spawned agent whose spawn reply was lost before assigning its session ID', async () => {
    const created = await service.create('codex', [], false, { deferStart: true })
    const request = daemon.request
    const spy = vi.spyOn(daemon, 'request')
    spy.mockImplementationOnce(async (method, params) => {
      await request(method, params)
      throw new Rejection('daemon-unavailable')
    })
    daemon.exitOnKill = false
    try {
      await expect(service.continue(created.id)).rejects.toMatchObject({ reason: 'daemon-unavailable' })
      expect(service.get(created.id).sessionId).toBeNull()
      expect(service.stages(created.id)).toHaveLength(1)
      const old = 'pipe-1'
      const listed = (await daemon.request('list', {})).sessions.map((info) => ({ ...info, owner: daemon.spawns[0]?.env?.ANTUMI_OWNER }))
      service = serve()
      await service.reconcile(listed, Date.now() + 1)
      expect(service.get(created.id).sessionId).toBe(old)
      expect(service.stages(created.id).at(-1)).toMatchObject({ sessionId: old, endedAt: null })
      expect(daemon.sessions.get(old)?.exitCode).toBeNull()
      expect(daemon.spawns).toHaveLength(1)
      expect(daemon.writes).toEqual([])
      daemon.exit(old, 137)
      await vi.waitFor(() => expect(service.stages(created.id)).toEqual([]))
      const resumed = await codexOpens(service.continue(created.id))
      expect(resumed.sessionId).toBe('pipe-2')
      expect(daemon.spawns).toHaveLength(2)
    } finally {
      spy.mockRestore()
      for (const session of daemon.sessions.keys()) daemon.exit(session, 137)
    }
  })

  it.each([
    ['already exited', 'accepted'], ['already exited', 'rejected'], ['already exited', 'reply lost'],
    ['still alive', 'accepted'], ['still alive', 'rejected'], ['still alive', 'reply lost']
  ])('releases only the pending launch after a lost spawn reply (first list %s, release %s)', async (firstList, release) => {
    const original = await codexOpens(service.create('codex', []), 'original-thread')
    const prior = original.sessionId!
    daemon.print(prior, 'previous stage output\n')
    daemon.exit(prior, 0)
    const originalStages = service.stages(original.id)
    daemon.released.length = 0
    const other = await codexOpens(service.create('codex', []), 'other-thread')
    daemon.print(other.sessionId!, 'live output\n')
    const liveOutput = daemon.sessions.get(other.sessionId!)?.output

    const request = daemon.request
    const releaseAttempts: string[] = []
    const spy = vi.spyOn(daemon, 'request').mockImplementation(async (method, params) => {
      if (method === 'release' && 'sessionId' in params) {
        const id = params.sessionId
        releaseAttempts.push(id)
        const entry = daemon.sessions.get(id)
        if (!entry) throw new Rejection('session-not-found')
        if (entry.exitCode === null) throw new Rejection('session-running')
        if (releaseAttempts.length === 1 && release === 'rejected') throw new Rejection('daemon-unavailable')
        daemon.sessions.delete(id)
        if (releaseAttempts.length === 1 && release === 'reply lost') throw new Rejection('daemon-unavailable')
      }
      return request(method, params)
    })
    spy.mockImplementationOnce(async (method, params) => {
      expect(method).toBe('spawnPipe')
      await request(method, params)
      throw new Rejection('daemon-unavailable')
    })
    await expect(service.continue(original.id)).rejects.toMatchObject({ reason: 'daemon-unavailable' })
    const lost = 'pipe-3'
    const pending = store.pendingLaunch(original.id)!.stage
    expect(pending).toMatchObject({ sessionId: null, endedAt: null })
    const legacy = await request('spawnPipe', { ...daemon.spawns[0]!, env: { [PROCESS_OWNER_ENV]: 'conversation:' + original.id } })
    const listed = async () => (await request('list', {})).sessions.map((info) => ({
      ...info, owner: daemon.spawns[Number(info.sessionId.slice(5)) - 1]?.env?.[PROCESS_OWNER_ENV]
    }))
    daemon.deliver = () => {}
    daemon.print(lost, 'failed launch output\n')
    if (firstList === 'already exited') daemon.exit(lost, 137)
    daemon.print(legacy.sessionId, 'legacy output\n')
    daemon.exit(legacy.sessionId, 0)
    expect((await request('attach', { sessionId: lost })).buffer).toBe('failed launch output\n')

    try {
      service = serve()
      const at = Date.now() + 1
      daemon.exitOnKill = false
      const first = await listed()
      await Promise.all([service.reconcile(first, at), service.reconcile(first, at)])
      if (firstList === 'still alive') {
        expect(releaseAttempts).toEqual([])
        expect(service.get(original.id).sessionId).toBe(lost)
        expect(store.pendingLaunch(original.id)?.stage).toMatchObject({ id: pending.id, sessionId: lost })
        expect(daemon.killed).toEqual([{ sessionId: lost, force: true }])
        daemon.killed.length = 0
        daemon.exit(lost, 137)
        service.handleExit(lost, 137)
        await settle()
      }
      const snapshot = firstList === 'already exited' ? first : await listed()
      expect(releaseAttempts).toEqual([lost])
      expect(daemon.sessions.has(lost)).toBe(release === 'rejected')
      if (release === 'rejected') expect((await request('attach', { sessionId: lost })).buffer).toBe('failed launch output\n')
      if (release !== 'accepted') {
        expect(store.pendingLaunch(original.id)?.stage).toMatchObject({ id: pending.id, sessionId: lost })
        if (release === 'reply lost') service = serve()
        await service.reconcile(firstList === 'already exited' && release === 'reply lost' ? snapshot : await listed(), at)
      }
      await service.reconcile(await listed(), at)
      expect(releaseAttempts).toEqual(release === 'accepted' || (firstList === 'still alive' && release === 'reply lost') ? [lost] : [lost, lost])
      expect(store.pendingLaunch(original.id)).toBeNull()
      expect(service.get(original.id).sessionId).toBeNull()
      expect(service.stages(original.id)).toEqual(originalStages)
      await expect(daemon.request('attach', { sessionId: lost })).rejects.toThrow('session-not-found')
      expect((await request('attach', { sessionId: prior })).buffer).toContain('previous stage output\n')
      expect((await request('attach', { sessionId: legacy.sessionId })).buffer).toBe('legacy output\n')
      expect(daemon.sessions.get(other.sessionId!)).toMatchObject({ exitCode: null, output: liveOutput })
      expect(daemon.killed).toEqual([])

      const resumed = await codexOpens(service.continue(original.id), 'original-thread')
      expect(resumed.sessionId).toBe('pipe-5')
      expect(daemon.spawns).toHaveLength(5)
      expect(daemon.written(resumed.sessionId!)).toContainEqual(expect.objectContaining({ method: 'thread/resume' }))
      await service.send(original.id, 'fixture after recovery', [], false, false, 'recovered')
      await service.send(original.id, 'fixture after recovery', [], false, false, 'recovered')
      expect(daemon.writes.filter(({ frame }) => JSON.stringify(frame).includes('"method":"turn/start"')))
        .toEqual([{ sessionId: resumed.sessionId, frame: expect.objectContaining({ method: 'turn/start' }) }])
    } finally {
      spy.mockRestore()
      for (const session of daemon.sessions.keys()) daemon.exit(session, 137)
      await settle()
    }
  })

  it('cleans up a definite spawn refusal without reserving a session', async () => {
    const created = await service.create('codex', [], false, { deferStart: true })
    const request = daemon.request
    vi.spyOn(daemon, 'request').mockImplementationOnce(async (method, params) => {
      if (method === 'spawnPipe') throw new Rejection('spawn-failed')
      return request(method, params)
    })
    await expect(service.continue(created.id)).rejects.toMatchObject({ reason: 'spawn-failed' })
    expect(service.stages(created.id)).toEqual([])
    expect(service.get(created.id).sessionId).toBeNull()
    expect(daemon.spawns).toHaveLength(0)
    expect(daemon.killed).toEqual([])
    const resumed = await codexOpens(service.continue(created.id))
    expect(resumed.sessionId).toBe('pipe-1')
    expect(daemon.spawns).toHaveLength(1)
  })

  it('creates a deferred Cursor conversation without starting or checking its CLI', async () => {
    const created = await service.create('cursor', [], false, { deferStart: true })
    expect(created).toMatchObject({ agent: 'cursor', sessionId: null })
    expect(daemon.spawns).toHaveLength(0)
  })

  it('starts in a persistent isolated workspace and restores its native conversation', async () => {
    const created = await service.create('claude', [])
    expect(created.workspacePath).toBe(path.join(root, 'sessions', created.id, 'workspace'))
    expect(daemon.spawns[0]).toMatchObject({ command: 'claude', cwd: created.workspacePath })
    const providerId = service.stages(created.id)[0]?.providerSessionId
    expect(sessionArg(daemon.spawns[0]!.args)).toBe(providerId)
    // An agent already up is left as it is.
    await service.continue(created.id)
    expect(daemon.spawns).toHaveLength(1)
    await service.send(created.id, 'Hello')
    await settle()
    await service.stop(created.id)
    await service.continue(created.id)
    expect(daemon.spawns[1]?.args).toEqual(expect.arrayContaining(['--resume', providerId]))
  })

  it('limits live agents by machine and provider, then admits a new one after a process exits', async () => {
    let released = 0
    service.setCapacity({ maxConcurrentAgents: 2, agentConcurrency: { claude: 1, codex: 2 } }, () => { released++ })
    const claude = await service.create('claude', [])
    const codex = await codexOpens(service.create('codex', []))
    expect(service.capacityAvailable('claude')).toBe(false)
    expect(service.capacityAvailable('codex')).toBe(false)
    await expect(service.create('claude', [])).rejects.toMatchObject({ reason: 'agent-capacity' })
    await expect(service.create('codex', [])).rejects.toMatchObject({ reason: 'agent-capacity' })
    expect(daemon.spawns).toHaveLength(2)

    daemon.exit(claude.sessionId!, 0)
    expect(released).toBeGreaterThan(0)
    expect(service.capacityAvailable('claude')).toBe(true)
    expect(service.capacityAvailable('codex')).toBe(true)
    await codexOpens(service.create('codex', []), 'thread-2')
    expect(daemon.spawns).toHaveLength(3)
    expect(service.get(codex.id).sessionId).toBe(codex.sessionId)
  })

  it('counts persisted live sessions while core reconnects to the daemon', async () => {
    const first = await service.create('claude', [])
    const recovered = serve()
    recovered.setCapacity({ maxConcurrentAgents: 1, agentConcurrency: { claude: 1 } }, () => {})
    expect(recovered.capacityAvailable('claude')).toBe(false)
    await recovered.reconcile((await daemon.request('list', {})).sessions)
    expect(recovered.capacityAvailable('claude')).toBe(false)
    daemon.exit(first.sessionId!, 0)
    expect(recovered.capacityAvailable('claude')).toBe(true)
  })

  it('uses the first of multiple projects as cwd and grants every extra directory to both agents', async () => {
    const first = path.join(root, 'first')
    const second = path.join(root, 'second')
    mkdirSync(first)
    mkdirSync(second)
    const created = await service.create('claude', [first, second])
    expect(created.projectPaths).toEqual([realpathSync(first), realpathSync(second)])
    expect(daemon.spawns[0]).toMatchObject({ cwd: realpathSync(first) })
    expect(daemon.spawns[0]?.args).toEqual(expect.arrayContaining(['--add-dir', realpathSync(second)]))
    expect(existsSync(path.join(root, 'sessions', created.id, 'workspace'))).toBe(false)
    const codex = await codexOpens(service.handoff(created.id, 'codex', '', false))
    expect(daemon.spawns[1]).toMatchObject({ command: 'codex', cwd: realpathSync(first) })
    // Codex is given them with each turn, the handoff's first.
    expect(daemon.written(codex.sessionId!).find((frame) => JSON.stringify(frame).includes('turn/start')))
      .toMatchObject({ params: { sandboxPolicy: { writableRoots: [realpathSync(second)] } } })
    await expect(service.create('codex', [first, first])).rejects.toThrow('duplicate-project')
  })

  it.each(['markdown', 'obsidian'] as const)('hands every start the %s knowledge base, writable only where the stage may write', async (kind) => {
    const vault = path.join(root, 'vault')
    mkdirSync(vault)
    service.setKnowledgeBase({ path: vault, write: true, kind })
    const format = kind === 'markdown' ? '普通 Markdown' : 'Obsidian Markdown'
    const created = await service.create('claude', [root])
    expect(created.projectPaths).toEqual([realpathSync(root)])
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--add-dir', vault, '--append-system-prompt', expect.stringContaining(vault)]))
    expect(daemon.spawns.at(-1)?.args).toContainEqual(expect.stringContaining(format))
    // A plan-only task stage may read it, as it may its projects, but not write it.
    await service.startForTask({ id: 'task-1', title: 'Plan', agent: 'claude' }, { cwd: root, extraDirs: [], planOnly: true, session: 'new' })
    const planning = daemon.spawns.at(-1)!.args
    expect(planning).not.toContain('--add-dir')
    expect(planning[planning.indexOf('--allowedTools') + 1]).toContain(claudeReadRules([`${vault}/**`])[0])
    expect(planning).toContainEqual(expect.stringContaining(format))
    await service.startForTask({ id: 'task-read-only', title: 'Read', agent: 'claude' }, { cwd: root, extraDirs: [], planOnly: false, workspaceReadOnly: true, session: 'new' })
    const reading = daemon.spawns.at(-1)!.args
    expect(reading).not.toContain('--add-dir')
    expect(reading[reading.indexOf('--allowedTools') + 1]).toContain(claudeReadRules([`${vault}/**`])[0])
    expect(reading).toContainEqual(expect.stringContaining(format))
    service.setKnowledgeBase({ path: vault, write: false, kind })
    await service.create('claude', [root])
    expect(daemon.spawns.at(-1)?.args).not.toContain('--add-dir')
    expect(daemon.spawns.at(-1)?.args).toContainEqual(expect.stringContaining(format))
    // The vault the user made a project is given as one, and not again.
    await service.create('claude', [vault])
    expect(daemon.spawns.at(-1)?.args).not.toContain('--append-system-prompt')
    // One whose folder is gone is left out rather than failing the start.
    service.setKnowledgeBase({ path: path.join(root, 'gone'), write: true })
    await service.create('claude', [root])
    expect(daemon.spawns.at(-1)?.args).not.toContain('--append-system-prompt')
  })

  it('opens a normal conversation before model discovery and directory preparation', async () => {
    let finish = () => {}
    const waiting = new Promise<void>((resolve) => { finish = resolve })
    const validate = vi.spyOn(service, 'validateStartOptions').mockImplementation(() => waiting)
    const created = await service.create('claude', [], undefined, { model: 'chosen', deferStart: true, deferWorkspace: true })
    expect(validate).not.toHaveBeenCalled()
    expect(existsSync(created.workspacePath)).toBe(false)
    expect(daemon.spawns).toHaveLength(0)
    expect(store.workspacePreparation(created.id)).toMatchObject({ worktree: false, projects: [] })
    const starting = service.continue(created.id)
    expect(validate).toHaveBeenCalledWith('claude', expect.objectContaining({ model: 'chosen' }), undefined)
    expect(service.get(created.id).starting).toBe(true)
    expect(daemon.spawns).toHaveLength(0)
    finish()
    const opened = await starting
    expect(existsSync(opened.workspacePath)).toBe(true)
    expect(daemon.spawns[0]?.cwd).toBe(opened.workspacePath)
    expect(store.workspacePreparation(created.id)).toBeNull()
  })

  it('defers a normal conversation branch switch and records its resulting Git start', async () => {
    const app = path.join(root, 'app')
    execFileSync('git', ['init', '-q', '-b', 'main', app])
    const git = (...args: string[]) => execFileSync('git', ['-C', app, ...args], { encoding: 'utf8' }).trim()
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init')
    git('checkout', '-q', '-b', 'feature')
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'feature')
    const target = git('rev-parse', 'HEAD')
    git('checkout', '-q', 'main')
    const requireTrusted = vi.fn(async () => [])
    const setUp = vi.fn(async () => [])
    service.setWorktreeSetup({ requireTrusted, setUp })
    const created = await service.create('claude', [app], undefined, { branch: 'refs/heads/feature', deferStart: true, deferWorkspace: true })
    expect(git('branch', '--show-current')).toBe('main')
    expect(store.projectStarts(created.id)).toEqual({})
    service = serve()
    service.setWorktreeSetup({ requireTrusted, setUp })
    const opened = await service.continue(created.id)
    expect(git('branch', '--show-current')).toBe('feature')
    expect(opened.projectPaths).toEqual([realpathSync(app)])
    expect(store.projectStarts(created.id)[opened.workspacePath]).toBe(target)
    expect(requireTrusted).not.toHaveBeenCalled()
    expect(setUp).not.toHaveBeenCalled()
    expect(store.workspacePreparation(created.id)).toBeNull()
  })

  it('keeps a failed normal workspace preparation retryable in the same conversation', async () => {
    const app = path.join(root, 'not-yet-created')
    const created = await service.create('claude', [app], undefined, { deferStart: true, deferWorkspace: true })
    await expect(service.continue(created.id)).rejects.toMatchObject({ reason: 'invalid-workspace' })
    expect(daemon.spawns).toHaveLength(0)
    expect(service.get(created.id).starting).toBe(false)
    expect(store.workspacePreparation(created.id)).not.toBeNull()
    mkdirSync(app)
    const opened = await service.continue(created.id)
    expect(opened.id).toBe(created.id)
    expect(daemon.spawns[0]?.cwd).toBe(realpathSync(app))
    expect(store.workspacePreparation(created.id)).toBeNull()
  })

  it('opens before worktree preparation, persists the plan and can skip untrusted setup once', async () => {
    const app = path.join(root, 'app')
    execFileSync('git', ['init', '-q', '-b', 'main', app])
    execFileSync('git', ['-C', app, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'])
    const requireTrusted = vi.fn(async () => { throw new Rejection('project-config-untrusted', app) })
    const setUp = vi.fn(async () => [])
    service.setWorktreeSetup({ requireTrusted, setUp })
    const created = await service.create('claude', [app], undefined, { worktree: true, deferStart: true, deferWorkspace: true })
    expect(daemon.spawns).toHaveLength(0)
    expect(requireTrusted).not.toHaveBeenCalled()
    const dir = path.join(root, 'worktrees', created.id.slice(0, 8), 'app')
    expect(existsSync(dir)).toBe(false)
    expect(store.workspacePreparation(created.id)).toMatchObject({ projects: [app] })
    // A restarted core must prepare the same worktree, never launch in the source checkout.
    service = serve()
    service.setWorktreeSetup({ requireTrusted, setUp })
    await expect(service.continue(created.id)).rejects.toMatchObject({ reason: 'project-config-untrusted' })
    expect(daemon.spawns).toHaveLength(0)
    const opened = await service.continue(created.id, undefined, undefined, true)
    expect(opened.workspacePath).toBe(realpathSync(dir))
    expect(daemon.spawns[0]?.cwd).toBe(realpathSync(dir))
    expect(setUp).not.toHaveBeenCalled()
    expect(store.workspacePreparation(created.id)).toBeNull()
    expect(execFileSync('git', ['-C', app, 'branch', '--show-current'], { encoding: 'utf8' }).trim()).toBe('main')
  })

  it('waits for setup inside the opened conversation before starting its agent', async () => {
    const app = path.join(root, 'app')
    execFileSync('git', ['init', '-q', '-b', 'main', app])
    execFileSync('git', ['-C', app, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'])
    let finish = () => {}
    const waiting = new Promise<string[]>((resolve) => { finish = () => resolve([]) })
    const setUp = vi.fn(() => waiting)
    service.setWorktreeSetup({ requireTrusted: async () => [{ topLevel: app, repoPath: app, hash: 'h', config: { setup: 'install' } }], setUp })
    const created = await service.create('claude', [app], undefined, { worktree: true, deferStart: true, deferWorkspace: true })
    const starting = service.continue(created.id)
    while (!setUp.mock.calls.length) await settle()
    expect(service.get(created.id).starting).toBe(true)
    expect(daemon.spawns).toHaveLength(0)
    await expect(service.continue(created.id)).rejects.toMatchObject({ reason: 'conversation-running' })
    finish()
    await starting
    expect(daemon.spawns).toHaveLength(1)
    expect(store.workspacePreparation(created.id)).toBeNull()
  })

  it('works in a worktree of each project on a branch of its own, leaving the projects as they were', async () => {
    const repo = (name: string) => {
      const dir = path.join(root, name)
      execFileSync('git', ['init', '-q', '-b', 'main', dir])
      execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'])
      return dir
    }
    const app = repo('app')
    const lib = repo('lib')
    writeFileSync(path.join(app, 'draft.md'), 'stays here\n')
    const created = await service.create('claude', [app, lib], undefined, { worktree: true })
    const shortId = created.id.slice(0, 8)
    const laidOut = [path.join(root, 'worktrees', shortId, 'app'), path.join(root, 'worktrees', shortId, 'lib')].map((dir) => realpathSync(dir))
    expect(created.projectPaths).toEqual(laidOut)
    expect(daemon.spawns[0]).toMatchObject({ cwd: laidOut[0] })
    expect((await service.branches(created.id)).map((head) => head.branch)).toEqual([`antumi/${shortId}`, `antumi/${shortId}`])
    expect(existsSync(path.join(laidOut[0]!, 'draft.md'))).toBe(false)
    expect(execFileSync('git', ['-C', app, 'branch', '--show-current'], { encoding: 'utf8' }).trim()).toBe('main')
    // The recent list keeps the projects as picked, not their worktrees.
    expect([...projects.recent()].sort()).toEqual([app, lib])
    const configuration = service.configuration(created.id)
    const fresh = await service.create(configuration.agent, configuration.projectPaths, undefined, { deferStart: true })
    expect(fresh.projectPaths).toEqual(laidOut)
    expect((await service.branches(fresh.id)).map((head) => head.branch)).toEqual([`antumi/${shortId}`, `antumi/${shortId}`])
    expect(readdirSync(path.join(root, 'worktrees'))).toEqual([shortId])
  })

  it('creates isolated worktrees while the source agent works, but still guards branch switches and concurrent Git operations', async () => {
    const app = path.join(root, 'app')
    execFileSync('git', ['init', '-q', '-b', 'main', app])
    const git = (...args: string[]) => execFileSync('git', ['-C', app, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim()
    git('commit', '-q', '--allow-empty', '-m', 'init')
    git('branch', 'feature')
    const favorites = new GitFavoriteStore(path.join(root, 'antumi.db'))
    const management = new GitService({ get: () => { throw new Error('no tasks') }, list: () => [], isLaunching: () => false }, service, favorites)
    service.setGitPreparation((dirs, run, options) => options.requireIdle ? management.withRepositories(dirs, run, options) : management.withRepositoryLock(dirs, run))
    try {
      const source = await service.create('claude', [app], undefined, { title: 'Review deployment plan' })
      daemon.reply = () => {}
      await service.send(source.id, 'working')
      expect(service.get(source.id).chat?.turn).toBe('running')
      writeFileSync(path.join(app, 'draft.md'), 'unfinished\n')
      for (const branch of [undefined, 'refs/heads/feature']) {
        const isolated = await service.create('claude', [app], undefined, { worktree: true, branch })
        expect(isolated.workspacePath).not.toBe(realpathSync(app))
        expect(existsSync(path.join(isolated.workspacePath, 'draft.md'))).toBe(false)
      }
      expect(git('branch', '--show-current')).toBe('main')
      expect(readFileSync(path.join(app, 'draft.md'), 'utf8')).toBe('unfinished\n')
      await expect(service.create('claude', [app], undefined, { branch: 'refs/heads/feature' })).rejects.toMatchObject({
        reason: 'branch-switch-busy',
        message: expect.stringContaining('会话「Review deployment plan」正在使用「app」的工作目录')
      })
      daemon.emit(source.sessionId!, exitPlanMode('branch-plan'))
      expect(service.get(source.id).chat?.turn).toBe('awaiting')
      const pending = await service.create('claude', [app], undefined, { branch: 'refs/heads/feature', deferStart: true, deferWorkspace: true })
      const spawnCount = daemon.spawns.length
      await expect(service.continue(pending.id)).rejects.toMatchObject({
        reason: 'branch-switch-busy',
        message: '目标分支「feature」。会话「Review deployment plan」正在使用项目「app」，等待计划审批。请回到该会话处理，等它空闲后重试。'
      })
      expect(daemon.spawns).toHaveLength(spawnCount)
      expect(git('branch', '--show-current')).toBe('main')
      await management.withRepositoryLock([app], async () => {
        await expect(service.create('claude', [app], undefined, { worktree: true })).rejects.toMatchObject({ reason: 'git-busy' })
      })
      await service.stop(source.id)
      const opened = await service.continue(pending.id)
      expect(git('branch', '--show-current')).toBe('feature')
      expect(store.workspacePreparation(pending.id)).toBeNull()
      await service.send(opened.id, 'first message')
      expect(daemon.written(opened.sessionId!).at(-1)).toMatchObject({ type: 'user', message: { content: 'first message' } })
    } finally { favorites.close() }
  })

  it('lays an archived conversation\'s cleaned worktrees out again when taken out: on their branch, else at their commit', async () => {
    const repo = (name: string) => {
      const dir = path.join(root, name)
      execFileSync('git', ['init', '-q', '-b', 'main', dir])
      execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'])
      return realpathSync(dir)
    }
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
    const app = repo('app')
    const lib = repo('lib')
    const created = await service.create('claude', [app, lib], undefined, { worktree: true, deferStart: true })
    const [appDir, libDir] = created.projectPaths
    const branch = `antumi/${created.id.slice(0, 8)}`
    await service.setArchived(created.id, true)
    // As cleaning leaves it: the folders gone, the branches kept, and where they stood recorded.
    for (const [dir, from] of [[appDir!, app], [libDir!, lib]] as const) {
      store.addCleanedWorktree(created.id, { dir, repo: from, branch, head: git(dir, 'rev-parse', 'HEAD') })
      git(from, 'worktree', 'remove', dir)
    }
    // Another checkout took lib's branch meanwhile, so lib comes back at its commit instead.
    git(lib, 'switch', '-q', branch)

    await service.setArchived(created.id, false)
    expect(git(appDir!, 'branch', '--show-current')).toBe(branch)
    expect(git(libDir!, 'branch', '--show-current')).toBe('')
    expect(git(libDir!, 'rev-parse', 'HEAD')).toBe(git(lib, 'rev-parse', 'HEAD'))
    expect(store.cleanedWorktrees(created.id)).toEqual([])
  })

  it('starts on the branch picked: a worktree from it, or the project switched to it', async () => {
    const app = path.join(root, 'app')
    const git = (...args: string[]) => execFileSync('git', ['-C', app, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim()
    execFileSync('git', ['init', '-q', '-b', 'main', app])
    git('commit', '-q', '--allow-empty', '-m', 'init')
    git('switch', '-q', '-c', 'feature')
    git('commit', '-q', '--allow-empty', '-m', 'on feature')
    git('switch', '-q', 'main')
    expect(await service.projectBranchOptions(app)).toMatchObject({ branch: 'main', refs: expect.arrayContaining(['refs/heads/main', 'refs/heads/feature']) })

    // In a worktree, the conversation's branch starts from the one picked; the project stays put.
    const worked = await service.create('claude', [app], undefined, { worktree: true, branch: 'refs/heads/feature' })
    const branch = `antumi/${worked.id.slice(0, 8)}`
    expect(git('log', '-1', '--format=%s', branch)).toBe('on feature')
    expect(git('branch', '--show-current')).toBe('main')

    // In the project, it is switched to the branch first; with tracked changes it is not, and
    // nothing is made.
    const switched = await service.create('claude', [app], undefined, { branch: 'refs/heads/feature' })
    expect(switched.projectPaths).toEqual([realpathSync(app)])
    expect(git('branch', '--show-current')).toBe('feature')
    writeFileSync(path.join(app, 'tracked.md'), 'one\n')
    git('add', 'tracked.md')
    git('commit', '-q', '-m', 'track')
    writeFileSync(path.join(app, 'tracked.md'), 'changed\n')
    const before = service.list().length
    await expect(service.create('claude', [app], undefined, { branch: 'refs/heads/main' })).rejects.toMatchObject({ reason: 'uncommitted-changes' })
    expect(service.list()).toHaveLength(before)
    expect(git('branch', '--show-current')).toBe('feature')
  })

  it('lays no worktree out unless every project is a git repo', async () => {
    const plain = path.join(root, 'plain')
    mkdirSync(plain)
    await expect(service.create('claude', [plain], undefined, { worktree: true })).rejects.toMatchObject({ reason: 'worktree-not-git' })
    await expect(service.create('claude', [], undefined, { worktree: true })).rejects.toMatchObject({ reason: 'missing-repo' })
    expect(existsSync(path.join(root, 'worktrees'))).toBe(false)
    expect(service.list()).toEqual([])
  })

  it('adds its projects to the recent list tasks pick from, but not the managed workspace', async () => {
    const project = path.join(root, 'project')
    mkdirSync(project)
    await service.create('claude', [])
    expect(projects.recent()).toEqual([])
    await service.create('claude', [project])
    expect(projects.recent()).toEqual([project])
  })

  it('pins and unpins a conversation without counting it as activity, a task\'s too', () => {
    const events: ConversationEvent[] = []
    service = serve((event) => events.push(event))
    const created = store.create('claude', root, [root])
    const pinned = service.setPinned(created.id, true)
    expect(pinned.pinnedAt).toEqual(expect.any(Number))
    expect(pinned.updatedAt).toBe(created.updatedAt)
    expect(events).toEqual([{ type: 'changed', conversation: pinned }])
    expect(service.setPinned(created.id, true).pinnedAt).toBe(pinned.pinnedAt)
    expect(events).toHaveLength(1)
    expect(service.setPinned(created.id, false).pinnedAt).toBeNull()

    const task = store.create('claude', root, [root], randomUUID(), {}, { id: randomUUID(), title: 'Task' })
    expect(service.setPinned(task.id, true).pinnedAt).toEqual(expect.any(Number))
  })

  it('archives an idle conversation read-only, letting its agent go, and takes it out to go on', async () => {
    const echo = daemon.reply
    daemon.reply = () => {}
    const created = await service.create('claude', [root])
    await service.send(created.id, 'still going')
    await settle()
    await expect(service.setArchived(created.id, true)).rejects.toMatchObject({ reason: 'chat-busy' })
    echo(created.sessionId!, 'still going')
    await settle()

    const archived = await service.setArchived(created.id, true)
    expect(archived).toMatchObject({ archivedAt: expect.any(Number), sessionId: null, updatedAt: service.get(created.id).updatedAt })
    await expect(service.send(created.id, 'more')).rejects.toMatchObject({ reason: 'conversation-archived' })
    await expect(service.continue(created.id)).rejects.toMatchObject({ reason: 'conversation-archived' })

    expect((await service.setArchived(created.id, false)).archivedAt).toBeNull()
    daemon.reply = echo
    expect((await service.continue(created.id)).sessionId).not.toBeNull()
    await service.send(created.id, 'more')
    const task = store.create('claude', root, [root], randomUUID(), {}, { id: randomUUID(), title: 'Task' })
    await expect(service.setArchived(task.id, true)).rejects.toMatchObject({ reason: 'task-conversation' })
  })

  it('passes only unseen messages on a return handoff, which resumes the first agent under the title the user gave', async () => {
    const created = await service.create('claude', [root])
    const [first] = service.stages(created.id)
    await service.send(created.id, 'Build an API')
    await settle()
    service.rename(created.id, 'Custom')
    const codex = await codexOpens(service.handoff(created.id, 'codex', 'Please review', false))
    expect(daemon.spawns.at(-1)?.cwd).toBe(realpathSync(root))
    const initial = handoffFile(codex.sessionId!)
    expect(initial).toContain('Build an API')
    expect(initial).toContain('Please review')
    say(created.id, 'user', 'Verify tests')
    say(created.id, 'assistant', 'Tests pass')

    const back = await service.handoff(created.id, 'claude', '', true)
    const delta = handoffFile(back.sessionId!)
    expect(delta).toContain('Verify tests')
    expect(delta).not.toContain('Build an API')
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--resume', first!.providerSessionId]))
    expect(service.get(created.id)).toMatchObject({ title: 'Custom', titleLocked: true })
  })

  it('starts Claude afresh, with the whole conversation, when the session id it picked was never saved', async () => {
    const created = await codexOpens(service.create('codex', [root]))
    say(created.id, 'user', 'Fix the build')
    // Claude goes before it saves anything of its session.
    daemon.reply = () => {}
    const handed = await service.handoff(created.id, 'claude', '', true)
    const unsaved = service.stages(created.id)[1]!.providerSessionId
    daemon.exit(handed.sessionId!, 1)
    const continued = await service.continue(created.id)
    const args = daemon.spawns.at(-1)?.args ?? []
    expect(args).not.toContain('--resume')
    expect(sessionArg(args)).not.toBe(unsaved)
    expect(handoffFile(continued.sessionId!)).toContain('Fix the build')
  })

  it('remembers where each project stood when the conversation started, and diffs only its projects', async () => {
    const repo = path.join(root, 'app')
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
    git('commit', '-q', '--allow-empty', '-m', 'before')
    const created = await service.create('claude', [repo])
    git('commit', '-q', '--allow-empty', '-m', 'during')
    writeFileSync(path.join(repo, 'notes.md'), 'draft\n')
    const [changes] = await service.changes(created.id)
    expect(changes?.commits?.map((commit) => commit.subject)).toEqual(['during'])
    expect(changes?.files.map((file) => file.path)).toEqual(['notes.md'])
    expect((await service.diff(created.id, created.projectPaths[0] ?? '', 'notes.md')).diff).toContain('+draft')
    await expect(service.diff(created.id, root, 'notes.md')).rejects.toMatchObject({ reason: 'repo-not-found' })
  })

  it('reports how the agent last stopped: exited, stopped, or never ended', async () => {
    const created = await service.create('claude', [root])
    expect(created.lastExit).toBeNull()
    daemon.exit(created.sessionId!, 0)
    expect(service.get(created.id).lastExit).toMatchObject({ code: 0 })
    const resumed = await service.continue(created.id)
    expect(resumed.lastExit).toMatchObject({ code: 0 })
    daemon.exit(resumed.sessionId!, 1)
    expect(service.get(created.id).lastExit).toMatchObject({ code: 1 })
    await service.continue(created.id)
    expect((await service.stop(created.id)).lastExit).toMatchObject({ code: null })
  })

  it('finds conversations by message text, once each, with the latest match', async () => {
    const first = await service.create('claude', [root])
    const second = await service.create('claude', [root])
    say(first.id, 'user', 'Fix the Login redirect')
    say(first.id, 'assistant', 'The login page now redirects home')
    say(second.id, 'user', '整理这周的周报')
    expect(service.search('LOGIN')).toEqual([{ conversationId: first.id, snippet: 'The login page now redirects home' }])
    expect(service.search('周报')).toEqual([{ conversationId: second.id, snippet: '整理这周的周报' }])
    expect(service.search('nothing like it')).toEqual([])
  })

  it('keeps a task\'s conversation out of the free list and their search unless asked for', async () => {
    const free = await service.create('claude', [root])
    const owner = tasks.create('Chat me')
    const own = store.create('claude', root, [root], undefined, {}, { id: owner.id, title: owner.title })
    store.startStage(own.id, 'claude', null, 0)
    say(free.id, 'user', 'Fix the login page')
    say(own.id, 'user', 'Fix the login form')
    expect(service.list().map((conversation) => conversation.id)).toEqual([free.id])
    expect(service.list(false).map((conversation) => conversation.id)).toEqual([free.id])
    expect(service.list(true).map((conversation) => conversation.id).sort()).toEqual([free.id, own.id].sort())
    expect(service.search('login').map((hit) => hit.conversationId)).toEqual([free.id])
    expect(service.search('login', true).map((hit) => hit.conversationId).sort()).toEqual([free.id, own.id].sort())
    expect(service.get(own.id).taskId).toBe(owner.id)
  })

  it('deletes a conversation with its agent and files, but keeps the workspace Antumi made for it', async () => {
    const created = await service.create('claude', [])
    await service.send(created.id, 'Hello')
    await settle()
    const directory = path.join(root, 'sessions', created.id)
    await service.delete(created.id)
    expect(daemon.killed).toEqual([{ sessionId: created.sessionId, force: false }])
    expect(existsSync(created.workspacePath)).toBe(true)
    expect(readdirSync(directory)).toEqual(['workspace'])
    expect(service.list()).toEqual([])
  })

  it('hands the images a deleted conversation\'s logs mention to the sweep, read before they go, with its pasted text gone', async () => {
    const swept: { graceMs: number; ids: string[] }[] = []
    let readWhileThere = false
    service.useAttachmentSweeper({
      mentionedBy: async (id) => {
        readWhileThere = existsSync(path.join(root, 'sessions', id, 'stages'))
        return new Set(['a'.repeat(64) + '.png'])
      },
      sweep: async (graceMs, only) => {
        swept.push({ graceMs, ids: [...(only ?? [])] })
        return { files: 0, bytes: 0 }
      }
    })
    const created = await service.create('claude', [])
    await service.send(created.id, 'Hello')
    await settle()
    const pasted = attachmentsAt(root).pastedTextDir(created.id)
    mkdirSync(pasted, { recursive: true })
    writeFileSync(path.join(pasted, 'pasted-x.txt'), 'long paste')
    await service.delete(created.id)
    await settle()
    expect(readWhileThere).toBe(true)
    expect(swept).toEqual([{ graceMs: 60 * 60_000, ids: ['a'.repeat(64) + '.png'] }])
    expect(existsSync(pasted)).toBe(false)
  })

  it('runs Claude over stream-json and keeps its messages', async () => {
    const announced: unknown[] = []
    service = serve((event) => { if (event.type === 'changed') announced.push(event.conversation.chat) })
    const created = await service.create('claude', [])
    // Clients hear that the agent is ready, not only that the conversation exists.
    expect(announced.at(-1)).toEqual({ turn: 'idle' })
    expect(created).toMatchObject({ chat: { turn: 'idle' } })
    const args = daemon.spawns[0]?.args ?? []
    expect(args).toEqual(expect.arrayContaining(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--session-id']))
    expect(args).not.toContain('--settings')

    await service.send(created.id, 'Refactor the parser')
    await settle()
    expect(service.messages(created.id).map((message) => [message.role, message.text]))
      .toEqual([['user', 'Refactor the parser'], ['assistant', 'echo: Refactor the parser']])
    expect(service.get(created.id).title).toBe('Refactor the parser')
    expect(service.chatPage(created.id).items.map((item) => item.kind).filter((kind) => kind !== 'state')).toEqual(['user', 'assistant', 'turn'])
  })

  it('names completed rounds only after their messages are saved, and preserves manual renaming', async () => {
    const prompts: string[] = []
    service.setTitleNaming('latest')
    service.setTitleGenerator(async (_conversation, prompt) => { prompts.push(prompt); return `主题 ${prompts.length}` })
    const created = await service.create('claude', [])
    await service.send(created.id, 'Refactor the parser')
    await settle()
    expect(prompts[0]).toContain('Refactor the parser')
    expect(prompts[0]).toContain('echo: Refactor the parser')
    expect(service.get(created.id)).toMatchObject({ title: '主题 1', titleLocked: false })
    await service.send(created.id, 'Check the API')
    await settle()
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('Check the API')
    expect(prompts[1]).not.toContain('Refactor the parser')
    service.rename(created.id, '我的会话')
    await service.send(created.id, 'One more change')
    await settle()
    expect(prompts).toHaveLength(2)
    expect(service.get(created.id)).toMatchObject({ title: '我的会话', titleLocked: true })
  })

  it('shows a Claude chat\'s suggested next message while it is idle, as long as the settings want one', async () => {
    service.setPromptSuggestions(true)
    const echo = daemon.reply
    daemon.reply = (sessionId, text) => {
      echo(sessionId, text)
      daemon.emit(sessionId, { type: 'prompt_suggestion', suggestion: 'run the tests', uuid: 'u-1', session_id: 's-1' })
    }
    const created = await service.create('claude', [])
    expect(daemon.writes.map((write) => write.frame)).toContainEqual(expect.objectContaining({ request: { subtype: 'initialize', perTaskStopAffordance: true, promptSuggestions: true } }))

    await service.send(created.id, 'Fix the parser')
    await settle()
    expect(service.get(created.id).chat).toEqual({ turn: 'idle', suggestion: 'run the tests' })

    service.setPromptSuggestions(false)
    expect(service.get(created.id).chat).toEqual({ turn: 'idle' })
    expect(daemon.writes.map((write) => write.frame)).toContainEqual(expect.objectContaining({ request: { subtype: 'set_prompt_suggestions_paused', paused: true } }))
  })

  it('stops a chat agent only once it has exited, forcing it when it will not go', async () => {
    const created = await service.create('claude', [])
    const sessionId = created.sessionId!
    await service.stop(created.id)
    expect(daemon.killed).toEqual([{ sessionId, force: false }])
    expect(daemon.released).toContain(sessionId)
    expect(service.get(created.id).sessionId).toBeNull()
  })

  it('hands off with the handoff prompt and the user\'s note as the first message, keeping only the note as said', async () => {
    const created = await codexOpens(service.create('codex', []))
    await service.stop(created.id)
    const handed = await service.handoff(created.id, 'claude', 'watch the tests', false)
    const [first] = daemon.written(handed.sessionId!).filter((frame) => JSON.stringify(frame).includes('"type":"user"'))
    expect(JSON.stringify(first)).toContain('请先阅读 Antumi 移交文件')
    expect(JSON.stringify(first)).toContain('watch the tests')
    await settle()
    expect(service.messages(created.id).filter((message) => message.role === 'user').map((message) => message.text)).toEqual(['watch the tests'])
    expect(service.get(created.id).title).not.toContain('Antumi')
  })

  it.each(['Look at these screenshots', ''])('attaches images to the first handoff message with note %j', async (note) => {
    const created = await codexOpens(service.create('codex', []))
    const first = await attachmentsAt(root).put(pngBytes(4, 3))
    const second = await attachmentsAt(root).put(pngBytes(8, 6))
    const handed = await service.handoff(created.id, 'claude', note, true, undefined, { images: [first.id, second.id, first.id] })
    await settle()
    expect(daemon.written(handed.sessionId!).at(-1)).toMatchObject({ message: { content: [
      { type: 'image' }, { type: 'image' }, { type: 'text', text: expect.stringContaining('请先阅读 Antumi 移交文件') }
    ] } })
    const users = service.chatPage(handed.id).items.filter((item) => item.kind === 'user')
    expect(users).toHaveLength(1)
    expect(users[0]).toMatchObject({ images: [{ id: first.id, width: 4, height: 3 }, { id: second.id, width: 8, height: 6 }] })
    const said = service.messages(handed.id).filter((message) => message.role === 'user').map((message) => message.text)
    expect(said).toEqual([note ? `${note}\n\n（附了 2 张图片）` : '（附了 2 张图片）'])
  })

  it('rejects missing handoff images before stopping the current agent', async () => {
    const created = await service.create('claude', [])
    await expect(service.handoff(created.id, 'codex', 'look', true, undefined, { images: [`${'a'.repeat(64)}.png`] })).rejects.toMatchObject({ reason: 'attachment-not-found' })
    expect(service.get(created.id)).toMatchObject({ agent: 'claude', sessionId: created.sessionId })
    expect(daemon.killed).toHaveLength(0)
    expect(daemon.spawns).toHaveLength(1)
  })

  it('opens a conversation on an issue at once, preparing, and starts it on the brief once the issue is in', async () => {
    const source = { provider: 'demo', instance: 'default', name: 'Demo', key: 'D-1', url: 'https://demo.test/issues/D-1' }
    const opened = await service.openInvestigation('claude', [], undefined, { permissionMode: 'plan' }, { source, title: 'Login fails' })
    expect(opened).toMatchObject({ title: 'Login fails', titleLocked: true, source, sessionId: null, preparing: { step: 'issue', error: null }, chatOptions: { permissionMode: 'plan' } })
    expect(service.investigations('demo', 'default')).toEqual(new Map([['D-1', opened.id]]))
    expect(service.investigations('demo', 'other').size).toBe(0)
    // Nothing starts its agent before the issue does.
    await expect(service.send(opened.id, 'hello')).rejects.toMatchObject({ reason: 'conversation-preparing' })
    await expect(service.continue(opened.id)).rejects.toMatchObject({ reason: 'conversation-preparing' })
    service.setPreparing(opened.id, 'images')
    expect(service.get(opened.id).preparing).toEqual({ step: 'images', error: null })

    const started = await service.beginInvestigation(opened.id, { title: 'Login fails on Safari', brief: '# 待排查的问题\nthe brief', readable: [] }, '排查 Demo D-1：Login fails')
    expect(started).toMatchObject({ title: 'Login fails on Safari', sessionId: expect.any(String) })
    expect(started.source).toEqual({ ...source, title: 'Login fails on Safari' })
    expect(service.rename(opened.id, 'My investigation').source?.title).toBe('Login fails on Safari')
    expect(started.preparing).toBeUndefined()
    expect(handoffFile(started.sessionId!)).toBe('# 待排查的问题\nthe brief')
    await settle()
    expect(service.messages(opened.id).filter((message) => message.role === 'user').map((message) => message.text)).toEqual(['排查 Demo D-1：Login fails'])
  })

  it('persists automatic investigation identity at creation and reuses its opening reference', async () => {
    const id = randomUUID()
    const source = { provider: 'demo', instance: 'default', name: 'Demo', key: 'D-1', url: 'https://demo.test/D-1' }
    service.setAutomaticInvestigation({ owns: (candidate) => candidate === id, takeover: () => {} })
    const opened = await service.openInvestigation('claude', [], false, { permissionMode: 'plan' }, { source, title: 'Crash', automaticId: id })
    expect(opened).toMatchObject({ id, autoInvestigationId: id, source: { key: 'D-1' } })
    const again = await service.openInvestigation('claude', [], false, { permissionMode: 'plan' }, { source, title: 'Crash', automaticId: id })
    expect(again.id).toBe(id)
    expect(store.list()).toHaveLength(1)
    const started = await service.beginInvestigation(id, { title: 'Crash', brief: '# Issue', readable: [] }, 'Find the cause', undefined, [], `auto-investigate:${id}`)
    expect(service.sentRef(id, `auto-investigate:${id}`, 0)).toBe(true)
    expect(JSON.stringify(daemon.written(started.sessionId!))).toContain('Find the cause')
    expect(daemon.spawns[0]?.args).toContain('plan')
    expect(daemon.spawns[0]?.args).not.toContain('--allow-dangerously-skip-permissions')
  })

  it('answers what an automatic coordinator asks while it owns the run, reads only, and asks the user once handed over', async () => {
    const id = randomUUID()
    const source = { provider: 'demo', instance: 'default', name: 'Demo', key: 'D-1', url: 'https://demo.test/D-1' }
    let owned = true
    service.setAutomaticInvestigation({ owns: () => owned, takeover: () => {}, unattended: (candidate) => owned && candidate === id ? { mode: 'acceptEdits', permission: 'ask', reads: 'only' } : null })
    await service.openInvestigation('claude', [], false, { permissionMode: 'ask', readOnly: true }, { source, title: 'Crash', automaticId: id })
    const { sessionId } = await service.beginInvestigation(id, { title: 'Crash', brief: '# Issue', readable: [] }, 'Find the cause', undefined, [], `auto-investigate:${id}`)
    // The command reaches Antumi first in the assistant's tool call, then in the request about it.
    const ask = (requestId: string, command: string) => {
      daemon.emit(sessionId!, { type: 'assistant', message: { id: `m-${requestId}`, model: 'claude-sonnet-5', content: [{ type: 'tool_use', id: `toolu_${requestId}`, name: 'Bash', input: { command } }] } })
      daemon.emit(sessionId!, { type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command }, tool_use_id: `toolu_${requestId}` } })
    }
    const approval = (requestId: string) => service.chatPage(id).items.find((item) => item.kind === 'approval' && item.requestId === requestId)
    ask('ask-1', 'gh issue view 26')
    ask('ask-2', 'ls\nrm -rf build')
    await settle()
    expect(approval('ask-1')).toMatchObject({ resolution: 'allowed' })
    expect(approval('ask-2')).toMatchObject({ resolution: 'denied' })
    const refusals = () => daemon.written(sessionId!).filter((frame) => JSON.stringify(frame).includes('已自动拒绝'))
    expect(refusals()).toHaveLength(1)
    expect(service.isUnattended(id)).toBe(true)
    owned = false
    expect(service.isUnattended(id)).toBe(false)
    ask('ask-3', 'gh issue view 26')
    await settle()
    expect(approval('ask-3')).toMatchObject({ resolution: null })
  })

  it('uses a reconciled empty Agent process for an automatic opening that never left core', async () => {
    const id = randomUUID()
    const source = { provider: 'demo', instance: 'default', name: 'Demo', key: 'D-1', url: 'https://demo.test/D-1' }
    service.setAutomaticInvestigation({ owns: (candidate) => candidate === id, takeover: () => {} })
    const empty = await service.create('claude', [], false, { permissionMode: 'plan' }, null, id)
    // The checkpoint after spawn/attach, before the opening instruction was sent.
    store.setSource(id, source)
    const checkpoint = new DatabaseSync(path.join(root, 'antumi.db'))
    checkpoint.prepare('UPDATE conversations SET auto_investigation_id=? WHERE id=?').run(id, id)
    checkpoint.close()
    expect(daemon.spawns).toHaveLength(1)
    expect(service.sourceDeliveryReceipt(id, `auto-investigate:${id}`, 'uncertain')).toBeNull()
    const started = await service.beginInvestigation(id, { title: 'Crash', brief: '# Recovered context', readable: [] }, 'Investigate', undefined, [], `auto-investigate:${id}`)
    expect(started.sessionId).toBe(empty.sessionId)
    expect(daemon.spawns).toHaveLength(1)
    expect(service.sentRef(id, `auto-investigate:${id}`, 0)).toBe(true)
  })

  it('attaches user images to the investigation instruction alongside its issue handoff', async () => {
    const source = { provider: 'demo', instance: 'default', name: 'Demo', key: 'D-1', url: 'https://demo.test/issues/D-1' }
    const image = await attachmentsAt(root).put(pngBytes(4, 3))
    const opened = await service.openInvestigation('claude', [], undefined, {}, { source, title: 'Crash' })
    const started = await service.beginInvestigation(opened.id, { title: 'Crash', brief: '# Issue context', readable: [] }, '看这张图', undefined, [image.id, image.id])
    await settle()
    expect(daemon.written(started.sessionId!).at(-1)).toMatchObject({ message: { content: [{ type: 'image' }, { type: 'text', text: expect.stringContaining('看这张图') }] } })
    expect(handoffFile(started.sessionId!)).toBe('# Issue context')
    expect(service.chatPage(started.id).items.filter((item) => item.kind === 'user')).toMatchObject([{ images: [{ id: image.id, width: 4, height: 3 }], text: expect.stringContaining('看这张图') }])
  })

  it('keeps an issue conversation preparing with what went wrong, and one a restart cut off', async () => {
    const source = { provider: 'demo', instance: 'default', name: 'Demo', key: 'D-2', url: 'https://demo.test/issues/D-2' }
    const opened = await service.openInvestigation('claude', [], undefined, {}, { source, title: 'Crash' })
    service.setPreparing(opened.id, 'issue', { reason: 'source-request-failed', message: 'fetch failed' })
    expect(service.get(opened.id).preparing).toEqual({ step: 'issue', error: 'fetch failed', reason: 'source-request-failed' })
    await expect(service.send(opened.id, 'hello')).rejects.toMatchObject({ reason: 'conversation-preparing' })

    // One that started is not preparing, whatever happens after.
    const other = await service.openInvestigation('claude', [], undefined, {}, { source: { ...source, key: 'D-3' }, title: 'Other' })
    const started = await service.beginInvestigation(other.id, { title: 'Other', brief: 'brief', readable: [] }, 'note')
    await service.stop(started.id)
    // A new service knows nothing of the fetch: an issue and no stage reads as cut off.
    const restarted = serve()
    expect(restarted.get(opened.id).preparing).toMatchObject({ step: 'issue', reason: 'investigation-interrupted' })
    expect(restarted.get(other.id).preparing).toBeUndefined()
  })

  it('gives whoever watches issue comments the issue conversations alone, as the list has them', async () => {
    const source = { provider: 'demo', instance: 'default', name: 'Demo', key: 'D-2', url: 'https://demo.test/issues/D-2' }
    const preparing = await service.openInvestigation('claude', [], undefined, {}, { source, title: 'Crash' })
    const other = await service.openInvestigation('claude', [], undefined, {}, { source: { ...source, key: 'D-3' }, title: 'Other' })
    const started = await service.beginInvestigation(other.id, { title: 'Other', brief: 'brief', readable: [] }, 'note')
    await service.stop(started.id)
    await service.setArchived(started.id, true)
    await service.create('claude', [])
    // One whose issue no longer reads is no issue's conversation.
    const unreadable = await service.create('claude', [])
    const database = new DatabaseSync(path.join(root, 'antumi.db'))
    database.prepare('UPDATE conversations SET source=? WHERE id=?').run('{"provider":1}', unreadable.id)
    database.close()

    const issues = service.issueConversations()
    expect(issues).toEqual(service.list().filter((each) => each.source).map((each) => ({ id: each.id, source: each.source, archivedAt: each.archivedAt, ...(each.preparing ? { preparing: each.preparing } : {}) })))
    expect(issues.find((each) => each.id === preparing.id)).toEqual({ id: preparing.id, source: { ...source, title: 'Crash' }, archivedAt: null, preparing: { step: 'issue', error: null } })
    expect(issues.find((each) => each.id === other.id)).toMatchObject({ source: { key: 'D-3' }, archivedAt: expect.any(Number) })
    expect(issues).toHaveLength(2)
  })

  it('keeps nothing as said for a handoff without a note', async () => {
    const created = await codexOpens(service.create('codex', []))
    await service.stop(created.id)
    await service.handoff(created.id, 'claude', '', false)
    await settle()
    expect(service.messages(created.id).filter((message) => message.role === 'user')).toEqual([])
    expect(service.get(created.id).title).toBe('新会话')
  })

  it('runs Codex through app-server and binds the thread it opens', async () => {
    const created = await codexOpens(service.create('codex', []))
    expect(daemon.spawns[0]).toMatchObject({ command: 'codex', args: ['app-server'] })
    expect(daemon.written('pipe-1').find((frame) => JSON.stringify(frame).includes('thread/start')))
      .toMatchObject({ params: { approvalPolicy: 'on-request', sandbox: 'workspace-write' } })
    expect(service.stages(created.id)[0]?.providerSessionId).toBe('thread-1')
  })

  it('answers a question Codex asks in passing with a message, into the turn while it runs and after it otherwise', async () => {
    const created = await codexOpens(service.create('codex', []))
    const sessionId = created.sessionId!
    daemon.reply = () => {}
    await service.send(created.id, 'release it')
    await settle()
    daemon.emit(sessionId, { method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-1' } } })
    const asked = (id: string) => ({
      method: 'item/completed',
      params: { threadId: 'thread-1', turnId: 'turn-1', item: { type: 'agentMessage', id, text: '可以提交吗？\n- 可以\n- 先不要', delivery: 'async', questions: [{ title: '可以提交吗？', options: ['可以', '先不要'] }] } }
    })
    daemon.emit(sessionId, asked('call_1'))
    expect(service.get(created.id).chat).toMatchObject({ turn: 'running', request: { requestId: 'async:call_1', kind: 'question', title: '可以提交吗？', open: 1, async: true } })

    await service.respond(created.id, 'async:call_1', { decision: 'allow', answers: { q1: ['可以'] } })
    expect(daemon.written(sessionId).at(-1)).toMatchObject({ method: 'turn/steer', params: { input: [{ type: 'text', text: '可以' }], expectedTurnId: 'turn-1' } })
    expect(service.get(created.id).chat?.request).toBeUndefined()

    daemon.emit(sessionId, asked('call_2'))
    daemon.emit(sessionId, { method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } })
    expect(service.get(created.id).chat).toMatchObject({ turn: 'idle', request: { requestId: 'async:call_2', async: true } })
    await service.respond(created.id, 'async:call_2', { decision: 'allow', answers: { q1: ['先不要'] } })
    expect(daemon.written(sessionId).at(-1)).toMatchObject({ method: 'turn/start', params: { input: [{ type: 'text', text: '先不要' }] } })
  })

  it('drops a chat stage that fails to start, leaving nothing to resume', async () => {
    daemon.answerInit = false
    daemon.reply = () => {}
    const creating = service.create('claude', [])
    while (!daemon.sessions.get('pipe-1')) await settle()
    daemon.sessions.get('pipe-1')!.stderr = 'Not logged in'
    daemon.exit('pipe-1', 1)
    await expect(creating).rejects.toMatchObject({ reason: 'chat-start-failed' })
    const [conversation] = service.list()
    expect(service.stages(conversation!.id)).toEqual([])
    expect(conversation?.sessionId).toBeNull()
  })

  it('remembers a switched option for the next start, and bypass only when allowed', async () => {
    const created = await service.create('claude', [])
    await service.setOption(created.id, 'permissionMode', 'plan')
    expect(daemon.written(created.sessionId!).at(-1)).toMatchObject({ request: { subtype: 'set_permission_mode', mode: 'plan' } })
    await expect(service.setOption(created.id, 'permissionMode', 'bypass')).rejects.toMatchObject({ reason: 'chat-option-invalid' })
    await service.stop(created.id)
    await service.continue(created.id, true)
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--permission-mode', 'plan', '--allow-dangerously-skip-permissions']))
  })

  it('remembers the mode the stage was left in, as approving a plan leaves it', async () => {
    const created = await service.create('claude', [])
    await service.setOption(created.id, 'permissionMode', 'plan')
    await settle()
    // Carrying out the plan with edits accepted: Claude reports the switch itself.
    daemon.emit(created.sessionId!, { type: 'system', subtype: 'status', status: null, permissionMode: 'acceptEdits' })
    await settle()
    await service.stop(created.id)
    await service.continue(created.id)
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--permission-mode', 'acceptEdits']))
  })

  it('starts a new chat in the permission mode picked for it, one the agent has', async () => {
    const created = await service.create('claude', [], false, { permissionMode: 'plan' })
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--permission-mode', 'plan']))
    expect(service.get(created.id).chatOptions?.permissionMode).toBe('plan')
    await expect(service.create('claude', [], false, { permissionMode: 'readOnly' })).rejects.toMatchObject({ reason: 'chat-option-invalid' })
    expect(service.list()).toHaveLength(1)
  })

  it('switches a project\'s branch while the agent is idle, counting changes from there and telling the agent next', async () => {
    const repo = path.join(root, 'app')
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim()
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    git('commit', '-q', '--allow-empty', '-m', 'init')
    git('branch', 'feature')
    git('checkout', '-q', 'feature')
    git('commit', '-q', '--allow-empty', '-m', 'feature work')
    git('checkout', '-q', 'main')
    const created = await service.create('claude', [repo])
    const [project] = created.projectPaths
    await settle()

    const options = await service.branchOptions(created.id)
    expect(options).toMatchObject([{ path: project, git: true, branch: 'main', sharedWith: [] }])
    expect(options[0]?.refs.sort()).toEqual(['refs/heads/feature', 'refs/heads/main'])
    await service.switchBranch(created.id, project!, 'refs/heads/feature')
    expect(git('symbolic-ref', '--short', 'HEAD')).toBe('feature')
    // The feature branch's own commit is not the conversation's doing.
    expect((await service.changes(created.id))[0]?.commits).toEqual([])
    await service.createBranch(created.id, project!, 'fix/login')

    await service.send(created.id, 'Carry on')
    await settle()
    expect(service.messages(created.id).map((message) => message.text)[0])
      .toBe('（我切换了分支：app 现在在分支 fix/login。文件已经变了，需要时请重新读。）\n\nCarry on')
    // The title is the user's own words.
    expect(service.get(created.id).title).toBe('Carry on')
    await service.send(created.id, 'And then')
    await settle()
    expect(service.messages(created.id).filter((message) => message.role === 'user').map((message) => message.text)[1]).toBe('And then')
    await expect(service.switchBranch(created.id, root, 'refs/heads/main')).rejects.toMatchObject({ reason: 'repo-not-found' })
  })

  it('marks what its agent starts as the conversation\'s, to find a server the agent outlives', async () => {
    const created = await service.create('claude', [])
    expect(parseProcessOwner(daemon.spawns.at(-1)?.env?.[PROCESS_OWNER_ENV] ?? ''))
      .toEqual({ kind: 'conversation', id: created.id, stageId: service.stages(created.id)[0]!.id })
  })

  it('offers a new chat the models the agent listed last, after a restart too, and starts with one picked', async () => {
    const created = await service.create('claude', [])
    const ids = async () => (await service.chatCatalog('claude'))?.models.map((model) => model.id)
    expect(await ids()).toEqual(['sonnet', 'haiku'])
    await service.stop(created.id)
    service = serve()
    expect(await ids()).toEqual(['sonnet', 'haiku'])
    await service.create('claude', [], false, { model: 'haiku' })
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--model', 'haiku']))
    // An effort alone goes with the default model, Sonnet here.
    await service.create('claude', [], false, { effort: 'high' })
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--effort', 'high']))
    await expect(service.create('claude', [], false, { model: 'opus' })).rejects.toMatchObject({ reason: 'chat-option-invalid' })
    await expect(service.create('claude', [], false, { model: 'haiku', effort: 'low' })).rejects.toMatchObject({ reason: 'chat-option-invalid' })
  })

  it('uses a complete Antigravity catalog across restarts and live updates, and starts with its saved model and effort', async () => {
    const catalog = { models: [
      { id: 'flash', label: 'Flash', description: null, efforts: ['low', 'medium', 'high'], isDefault: true },
      { id: 'neon', label: 'Neon', description: null, efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: false }
    ] }
    const config = (model: string) => ({ configOptions: [
      { id: 'mode', name: 'Session Mode', category: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
      { id: 'model', name: 'Model', category: 'model', currentValue: model, options: catalog.models.map((entry) => ({ value: entry.id, name: entry.label })) },
      { id: 'thinking_level', name: 'Thinking Level', category: 'thought_level', currentValue: 'low', options: (catalog.models.find((entry) => entry.id === model)?.efforts ?? []).map((value) => ({ value, name: value })) }
    ] })
    const init = { protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }] }
    const recorded = store.create('antigravity', root, [root], randomUUID(), {})
    const stage = store.startStage(recorded.id, 'antigravity', 'recorded', 0)
    ChatLog.of(path.join(root, 'sessions'), recorded.id, stage.id).append([
      { dir: 'out', at: 0, frame: { id: 'antigravity-init', method: 'initialize' } },
      { dir: 'in', at: 1, frame: { id: 'antigravity-init', result: init } },
      { dir: 'out', at: 2, frame: { id: 'antigravity-auth', method: 'authenticate' } },
      { dir: 'in', at: 3, frame: { id: 'antigravity-auth', result: {} } },
      { dir: 'out', at: 4, frame: { id: 'antigravity-session', method: 'session/new' } },
      { dir: 'in', at: 5, frame: { id: 'antigravity-session', result: { sessionId: 'recorded', ...config('flash') } } }
    ])
    expect(service.stageChatItems(recorded.id, stage.id).findLast((item) => item.kind === 'state')?.models[1]?.efforts).toEqual([])
    const probe = vi.spyOn(antigravity, 'catalog').mockResolvedValue(catalog)
    if (!antigravity.launch) throw new Error('missing Antigravity launch')
    const prepare = vi.spyOn(antigravity.launch, 'prepare').mockResolvedValue({})
    try {
      expect(await service.chatCatalog('antigravity')).toEqual(catalog)
      expect(probe).toHaveBeenCalledTimes(1)
      service = serve()
      expect(await service.chatCatalog('antigravity')).toEqual(catalog)
      expect(probe).toHaveBeenCalledTimes(2)
      await expect(service.validateStartOptions('antigravity', { model: 'neon', effort: 'xhigh' })).resolves.toBeUndefined()
      const sessionId = `pipe-${daemon.spawns.length + 1}`
      const creating = service.create('antigravity', [], false, { model: 'neon', effort: 'xhigh' })
      const answer = async (id: string, result: unknown) => {
        await vi.waitFor(() => expect(daemon.written(sessionId)).toEqual(expect.arrayContaining([expect.objectContaining({ id })])))
        daemon.emit(sessionId, { id, result })
      }
      await answer('antigravity-init', init)
      await answer('antigravity-auth', {})
      await answer('antigravity-session', { sessionId: 'live', ...config('flash') })
      await answer('antigravity-initial-model', config('neon'))
      await answer('antigravity-initial-effort', {})
      const created = await creating
      expect(service.configuration(created.id)).toMatchObject({ model: 'neon', effort: 'xhigh' })
      expect(await service.chatCatalog('antigravity')).toEqual(catalog)
      expect(probe).toHaveBeenCalledTimes(2)
      const live = service.stageChatItems(created.id, service.stages(created.id).at(-1)!.id).findLast((item) => item.kind === 'state')
      expect(live?.models.find((model) => model.isDefault)?.id).toBe('neon')
      expect(service.messages(created.id)).toEqual([])
      await service.stop(created.id)
    } finally { probe.mockRestore(); prepare.mockRestore() }
  })

  it('rejects an isolated launch on an old daemon without leaving a stage behind', async () => {
    const created = await service.create('antigravity', [], false, { deferStart: true })
    if (!antigravity.launch) throw new Error('missing Antigravity launch')
    const prepare = vi.spyOn(antigravity.launch, 'prepare').mockResolvedValue({ unsetEnv: ['GOOGLE_API_KEY'] })
    daemon.features = []
    try {
      await expect(service.continue(created.id)).rejects.toMatchObject({ reason: 'daemon-outdated' })
      expect(daemon.spawns).toHaveLength(0)
      expect(daemon.ptySpawns).toHaveLength(0)
      expect(service.stages(created.id)).toHaveLength(0)
      expect(service.get(created.id)).toMatchObject({ sessionId: null, starting: false })
    } finally { prepare.mockRestore() }
  })

  it('keeps the previous Codex session claimed when a stop times out', async () => {
    const created = await codexOpens(service.create('codex', []))
    const old = created.sessionId!
    const methods = () => daemon.writes.flatMap(({ sessionId, frame }) => {
      const method = typeof frame === 'object' && frame !== null ? Reflect.get(frame, 'method') : null
      return method ? [sessionId + ':' + method] : []
    })
    const trace = async (action: string, result: unknown = null) => {
      if (!process.env.ANTUMI_SESSION_FIXTURE_TRACE) return
      const snapshots = (await daemon.request('list', {})).sessions
      console.info('session fixture', JSON.stringify({
        action, result, coreSessionId: service.get(created.id).sessionId,
        attach: await Promise.all(snapshots.map(async ({ sessionId }) => {
          const { exited } = await daemon.request('attach', { sessionId })
          return { sessionId, exited }
        })),
        spawns: daemon.spawns.length, methods: methods(), writes: methods().filter((method) => method.endsWith('turn/start')).length
      }))
    }

    try {
      // A finished turn leaves the Codex app-server alive between messages.
      await service.send(created.id, 'Reply only with ANTUMI_FIXTURE', [], false, false, 'before')
      daemon.emit(old, { id: 'antumi-turn-1', result: { turn: { id: 'turn-1' } } })
      daemon.emit(old, { method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } })
      await expect(service.continue(created.id)).resolves.toMatchObject({ sessionId: old })
      await trace('continue: idle between turns')
      expect(daemon.spawns).toHaveLength(1)

      // A core reconnect opens the previously attached live agent and writes no prompt.
      service = serve()
      await service.reconcile((await daemon.request('list', {})).sessions)
      await expect(service.continue(created.id)).resolves.toMatchObject({ sessionId: old })
      await trace('reconcile then continue')
      expect(methods().filter((method) => method.endsWith('turn/start'))).toEqual([old + ':turn/start'])
      expect(daemon.spawns).toHaveLength(1)

      daemon.exitOnKill = false
      vi.useFakeTimers()
      const stop = service.stop(created.id).then(() => 'resolved', (error: Rejection) => error.reason)
      await vi.advanceTimersByTimeAsync(10_000)
      const stopped = await stop
      vi.useRealTimers()
      await trace('stop without exit event', stopped)
      expect(stopped).toBe('chat-stop-timeout')
      expect(service.get(created.id).sessionId).toBe(old)
      await expect(daemon.request('attach', { sessionId: old })).resolves.toMatchObject({ exited: false })
      expect(service.stages(created.id)).toHaveLength(1)
      expect(daemon.spawns).toHaveLength(1)

      service = serve()
      await service.reconcile((await daemon.request('list', {})).sessions)
      await trace('reconcile after stop timed out')
      expect(service.get(created.id).sessionId).toBe(old)
      expect(daemon.spawns).toHaveLength(1)

      daemon.exit(old, 0)
      await trace('old process exits')
      const resumed = await codexOpens(service.continue(created.id))
      const replacement = resumed.sessionId!
      expect(replacement).not.toBe(old)
      expect(methods()).toContain(replacement + ':thread/resume')
      await service.send(created.id, 'Reply only with ANTUMI_RESUMED', [], false, false, 'after')
      await trace('continue opens replacement then sends once')
      expect(methods().filter((method) => method.endsWith('turn/start'))).toEqual([old + ':turn/start', replacement + ':turn/start'])
    } finally {
      vi.useRealTimers()
      for (const sessionId of daemon.sessions.keys()) daemon.exit(sessionId, 0)
      await settle()
    }
  })

  it('waits for the Codex task chat to exit before resuming with changed projects', async () => {
    const extra = path.join(root, 'extra')
    mkdirSync(extra)
    const taskService = new TaskService(tasks, projects, path.join(root, 'worktrees'), () => {}, attachmentsAt(root), service)
    const task = taskService.create({ title: 'Task fixture', agent: 'codex', repos: [root] })
    const chat = await codexOpens(service.startForTask({ ...task, agent: 'codex' }, {
      cwd: root, extraDirs: [], planOnly: true, session: 'new'
    }))
    const old = chat.sessionId!
    const dispatches = () => daemon.writes.filter(({ frame }) => JSON.stringify(frame).includes('"method":"turn/start"')).map(({ sessionId }) => sessionId)
    const trace = async (action: string, sessionId: string) => {
      if (!process.env.ANTUMI_SESSION_FIXTURE_TRACE) return
      const { exited } = await daemon.request('attach', { sessionId })
      console.info('task session fixture', JSON.stringify({
        action, coreSessionId: service.get(chat.id).sessionId, attach: { sessionId, exited }, dispatches: dispatches(), spawns: daemon.spawns.length
      }))
    }
    try {
      await taskService.resumeChat(task.id)
      await trace('tasks.resumeChat on idle process', old)
      expect(service.get(chat.id).sessionId).toBe(old)
      expect(daemon.spawns).toHaveLength(1)

      taskService.update({ id: task.id, repos: [root, extra] })
      daemon.exitOnKill = false
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const rejected = expect(taskService.resumeChat(task.id)).rejects.toMatchObject({ reason: 'chat-stop-timeout' })
      await vi.waitFor(() => expect(daemon.killed).toHaveLength(1))
      await vi.advanceTimersByTimeAsync(8_000)
      await rejected
      vi.useRealTimers()
      await trace('tasks.resumeChat stopped waiting for exit', old)
      expect(service.get(chat.id)).toMatchObject({ sessionId: old, projectPaths: [realpathSync(root)] })
      expect(daemon.spawns).toHaveLength(1)
      expect(dispatches()).toEqual([])

      daemon.exit(old, 0)
      await trace('task agent exits', old)
      await codexOpens(taskService.resumeChat(task.id))
      const resumed = service.get(chat.id)
      expect(resumed.projectPaths).toEqual([realpathSync(root), realpathSync(extra)])
      expect(daemon.written(resumed.sessionId!).some((frame) => JSON.stringify(frame).includes('"method":"thread/resume"'))).toBe(true)
      taskService.checkChatSend(task.id, resumed)
      await service.send(chat.id, 'Reply only with ANTUMI_TASK_FIXTURE', [], false, false, 'task-send')
      await trace('tasks.resumeChat opens replacement and sends once', resumed.sessionId!)
      expect(dispatches()).toEqual([resumed.sessionId])
    } finally {
      vi.useRealTimers()
      for (const sessionId of daemon.sessions.keys()) daemon.exit(sessionId, 0)
      await settle()
    }
  })

  it('shares the stop sequence and keeps the session attached without confirmation', async () => {
    const created = await service.create('claude', [])
    daemon.exitOnKill = false
    try {
      vi.useFakeTimers()
      const stops = [service.stop(created.id), service.stop(created.id)].map((stop) =>
        expect(stop).rejects.toMatchObject({ reason: 'chat-stop-timeout' }))
      await vi.advanceTimersByTimeAsync(60_000)
      await Promise.all(stops)
      expect(service.get(created.id).sessionId).toBe(created.sessionId)
      expect(daemon.killed).toEqual([{ sessionId: created.sessionId, force: false }, { sessionId: created.sessionId, force: true }])
    } finally {
      vi.useRealTimers()
      daemon.exit(created.sessionId!, 143)
    }
  })

  it.each([
    ['stop first', 'exit'], ['cancel first', 'exit'],
    ['stop first', 'timeout'], ['cancel first', 'timeout']
  ])('shares an ACP stop sequence (%s, %s)', async (order, outcome) => {
    const backend = vi.spyOn(antigravity, 'resolveBackend').mockResolvedValue('agy-cli')
    if (!antigravity.launch) throw new Error('missing Antigravity launch')
    const prepare = vi.spyOn(antigravity.launch, 'prepare').mockResolvedValue({})
    const open = async <T,>(starting: Promise<T>, pipe: string): Promise<T> => {
      const answer = async (id: string, result: unknown) => {
        await vi.waitFor(() => expect(daemon.written(pipe)).toContainEqual(expect.objectContaining({ id })))
        daemon.emit(pipe, { id, result })
      }
      await answer('antigravity-init', { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, authMethods: [{ id: 'oauth-personal' }] })
      await answer('antigravity-auth', {})
      await answer('antigravity-session', { sessionId: 'live-agy', configOptions: [
        { id: 'mode', name: 'Session Mode', category: 'mode', currentValue: 'plan', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] }
      ] })
      return starting
    }
    const old = 'pipe-1'
    const taskService = new TaskService(tasks, projects, path.join(root, 'worktrees'), () => {}, attachmentsAt(root), service)
    const task = taskService.create({ title: 'Stop fixture', agent: 'antigravity', repos: [root] })
    const created = await open(service.startForTask({ ...task, agent: 'antigravity' }, {
      cwd: root, extraDirs: [], planOnly: false, session: 'new'
    }), old)
    daemon.exitOnKill = false
    await service.send(created.id, 'fixture turn')
    await service.send(created.id, 'fixture queued', [], true, false, 'queued-before-stop')
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const cancel = () => service.interrupt(created.id)
      const stop = () => service.stop(created.id)
      const first = order === 'stop first' ? stop() : cancel()
      const firstResult = Promise.allSettled([first])
      await vi.advanceTimersByTimeAsync(0)
      const second = order === 'stop first' ? cancel() : stop()
      const strict = service.stopForTask(task.id)
      const secondResult = Promise.allSettled([second, strict])
      await vi.advanceTimersByTimeAsync(3_001)
      await expect(service.send(created.id, 'fixture blocked')).rejects.toMatchObject({ reason: 'chat-busy' })
      daemon.emit(old, { id: 'antigravity-prompt-1', result: { stopReason: 'end_turn' } })
      const count = () => daemon.written(old).filter((frame) => JSON.stringify(frame).includes('"method":"session/prompt"')).length
      expect(count()).toBe(1)
      if (outcome === 'exit') {
        daemon.exit(old, 143)
        await vi.advanceTimersByTimeAsync(0)
      } else await vi.advanceTimersByTimeAsync(8_000)
      expect(vi.getTimerCount()).toBe(0)
      const stopResult = order === 'stop first' ? (await firstResult)[0] : (await secondResult)[0]
      expect(stopResult).toMatchObject(outcome === 'exit' ? { status: 'fulfilled' } : { status: 'rejected', reason: { reason: 'chat-stop-timeout' } })
      const cancelResult = order === 'stop first' ? (await secondResult)[0] : (await firstResult)[0]
      expect(cancelResult).toMatchObject({ status: 'fulfilled' })
      expect(daemon.killed).toEqual(outcome === 'exit' ? [{ sessionId: old, force: false }]
        : [{ sessionId: old, force: false }, { sessionId: old, force: true }])
      expect(service.get(created.id).sessionId).toBe(outcome === 'exit' ? null : old)
      expect((await secondResult)[1]).toMatchObject(outcome === 'exit' ? { status: 'fulfilled' } : { status: 'rejected', reason: { reason: 'chat-stop-timeout' } })
      expect(service.stages(created.id)).toHaveLength(1)
      expect(daemon.spawns).toHaveLength(1)
      if (outcome === 'timeout') daemon.exit(old, 137)
      vi.useRealTimers()
      const resumed = await open(service.startForTask({ ...task, agent: 'antigravity' }, {
        cwd: root, extraDirs: [], planOnly: false, session: 'resume'
      }), 'pipe-2')
      service.handleExit(old, 143)
      expect(service.get(created.id).sessionId).toBe(resumed.sessionId)
      expect([...daemon.sessions].filter(([, session]) => session.exitCode === null).map(([id]) => id)).toEqual([resumed.sessionId])
      await service.send(created.id, 'fixture replacement')
      expect(daemon.written(resumed.sessionId!).filter((frame) => JSON.stringify(frame).includes('"method":"session/prompt"'))).toHaveLength(1)
    } finally {
      vi.useRealTimers()
      for (const session of daemon.sessions.keys()) daemon.exit(session, 137)
      backend.mockRestore()
      prepare.mockRestore()
    }
  })

  it('does not leave agy-cli bypass or spawn a replacement without confirmed exit', async () => {
    const resolveBackend = vi.spyOn(antigravity, 'resolveBackend').mockResolvedValue('agy-cli')
    if (!antigravity.launch) throw new Error('missing Antigravity launch')
    const prepare = vi.spyOn(antigravity.launch, 'prepare').mockResolvedValue({})
    const sessionId = 'pipe-1'
    try {
      const creating = service.create('antigravity', [], true, { permissionMode: 'bypass' })
      const answer = async (id: string, result: unknown) => {
        await vi.waitFor(() => expect(daemon.written(sessionId)).toContainEqual(expect.objectContaining({ id })))
        daemon.emit(sessionId, { id, result })
      }
      await answer('antigravity-init', { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, authMethods: [{ id: 'oauth-personal' }] })
      await answer('antigravity-auth', {})
      await answer('antigravity-session', { sessionId: 'live-agy', configOptions: [
        { id: 'mode', name: 'Mode', category: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] }
      ] })
      const created = await creating
      expect(daemon.spawns[0]?.args).toContain('--dangerously-skip-permissions')
      expect(store.chatOptions(created.id).permissionMode).toBe('bypass')
      daemon.exitOnKill = false
      vi.useFakeTimers()
      const switched = expect(service.setOption(created.id, 'permissionMode', 'ask')).rejects.toMatchObject({ reason: 'chat-stop-timeout' })
      await vi.advanceTimersByTimeAsync(60_000)
      await switched
      expect(daemon.spawns).toHaveLength(1)
      expect(service.get(created.id).sessionId).toBe(sessionId)
      expect(store.chatOptions(created.id).permissionMode).toBe('bypass')
    } finally {
      vi.useRealTimers()
      daemon.exit(sessionId, 143)
      prepare.mockRestore()
      resolveBackend.mockRestore()
    }
  })

  it('restarts agy-cli with and without --dangerously-skip-permissions when entering or leaving bypass while preserving backend, account, model and effort', async () => {
    const agyOptions = [
      { value: 'default', name: 'Default' },
      { value: 'accept-edits', name: 'Accept edits' },
      { value: 'auto', name: 'Auto' },
      { value: 'plan', name: 'Plan' }
    ]
    const opened = (model = 'gemini-4-neon', effort = 'high') => ({
      sessionId: 'live-agy',
      configOptions: [
        { id: 'mode', name: 'Mode', category: 'mode', currentValue: 'default', options: agyOptions },
        { id: 'model', name: 'Model', category: 'model', currentValue: model, options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }] },
        { id: 'thinking_level', name: 'Thinking Level', category: 'thought_level', currentValue: effort, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }
      ]
    })
    const init = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, authMethods: [{ id: 'oauth-personal' }] }
    let globalBackend: 'agy-cli' | 'managed-acp' = 'agy-cli'
    let activeAccountId = 'acct-a'
    const launchedAccounts: Array<string | undefined> = []
    const resolveBackend = vi.spyOn(antigravity, 'resolveBackend').mockImplementation(async () => globalBackend)
    if (!antigravity.launch) throw new Error('missing Antigravity launch')
    const prepare = vi.spyOn(antigravity.launch, 'prepare').mockResolvedValue({})
    service.setAccounts({
      activeOf: () => activeAccountId,
      exists: (_agent, id) => id === 'acct-a' || id === 'acct-b' || id === 'default',
      launch: async (_agent, picked) => {
        const id = picked ?? activeAccountId
        launchedAccounts.push(id)
        return { id, env: { GEMINI_HOME: path.join(root, id) } }
      }
    })
    const handshake = async (pipeId: string, expectMethod: 'session/new' | 'session/resume', model = 'gemini-4-neon', effort = 'high') => {
      const answer = async (id: string, result: unknown) => {
        await vi.waitFor(() => expect(daemon.written(pipeId)).toEqual(expect.arrayContaining([expect.objectContaining({ id })])))
        daemon.emit(pipeId, { id, result })
      }
      await answer('antigravity-init', init)
      await answer('antigravity-auth', {})
      await vi.waitFor(() => expect(daemon.written(pipeId)).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'antigravity-session', method: expectMethod })])))
      daemon.emit(pipeId, { id: 'antigravity-session', result: opened(model, effort) })
    }
    try {
      const p1 = `pipe-${daemon.spawns.length + 1}`
      const creating = service.create('antigravity', [], true, { permissionMode: 'ask' })
      await handshake(p1, 'session/new')
      const created = await creating
      expect(daemon.spawns.at(-1)?.args).not.toContain('--dangerously-skip-permissions')
      expect(service.stages(created.id).at(-1)).toMatchObject({ backend: 'agy-cli', account: 'acct-a' })
      expect(service.stageChatItems(created.id, service.stages(created.id).at(-1)!.id).findLast((item) => item.kind === 'state')).toMatchObject({
        permissionMode: 'ask',
        permissionModes: ['ask', 'acceptEdits', 'auto', 'plan', 'bypass'],
        model: 'gemini-4-neon',
        effort: 'high'
      })

      // Even if global runtime AND global active account change while running, entering bypass
      // stays on agy-cli + acct-a + gemini-4-neon/high and resumes via session/resume with no handoff.
      globalBackend = 'managed-acp'
      activeAccountId = 'acct-b'
      const p2 = `pipe-${daemon.spawns.length + 1}`
      const entering = service.setOption(created.id, 'permissionMode', 'bypass')
      await handshake(p2, 'session/resume')
      await entering
      expect(daemon.spawns.at(-1)?.args).toContain('--dangerously-skip-permissions')
      expect(service.stages(created.id).at(-1)).toMatchObject({ backend: 'agy-cli', account: 'acct-a', providerSessionId: 'live-agy' })
      expect(launchedAccounts.at(-1)).toBe('acct-a')
      expect(service.stageChatItems(created.id, service.stages(created.id).at(-1)!.id).findLast((item) => item.kind === 'state')).toMatchObject({
        permissionMode: 'bypass',
        model: 'gemini-4-neon',
        effort: 'high'
      })

      // Leave bypass back to ask: stops bypass process, restarts WITHOUT flag on same backend/account/model/effort.
      const p3 = `pipe-${daemon.spawns.length + 1}`
      const leaving = service.setOption(created.id, 'permissionMode', 'ask')
      await handshake(p3, 'session/resume')
      await leaving
      expect(daemon.spawns.at(-1)?.args).not.toContain('--dangerously-skip-permissions')
      expect(service.stages(created.id).at(-1)).toMatchObject({ backend: 'agy-cli', account: 'acct-a', providerSessionId: 'live-agy' })
      expect(launchedAccounts.at(-1)).toBe('acct-a')
      expect(service.stageChatItems(created.id, service.stages(created.id).at(-1)!.id).findLast((item) => item.kind === 'state')?.permissionMode).toBe('ask')

      // Reopening a stopped existing agy-cli conversation on the same account after global runtime
      // switched to managed-acp still resumes agy-cli via session/resume (no cross-backend handoff).
      activeAccountId = 'acct-a'
      await service.stop(created.id)
      const p4 = `pipe-${daemon.spawns.length + 1}`
      const resuming = service.continue(created.id, true)
      await handshake(p4, 'session/resume')
      await resuming
      expect(service.stages(created.id).at(-1)).toMatchObject({ backend: 'agy-cli', account: 'acct-a', providerSessionId: 'live-agy' })
      await service.stop(created.id)

      // When the original backend is unavailable, reopening fails with a clear error rather than
      // silently falling back to managed-acp or triggering a handoff.
      prepare.mockRejectedValueOnce(new Rejection('antigravity-agy-missing', '未检测到支持 ACP 的 agy CLI'))
      await expect(service.continue(created.id, true)).rejects.toMatchObject({ reason: 'antigravity-agy-missing' })

      // A brand-new conversation follows the new global runtime setting (managed-acp).
      const p5 = `pipe-${daemon.spawns.length + 1}`
      const freshManaged = service.create('antigravity', [], true, { permissionMode: 'ask' })
      await handshake(p5, 'session/new', 'gemini-3.8-flash', 'low')
      const managedConv = await freshManaged
      expect(service.stages(managedConv.id).at(-1)?.backend).toBe('managed-acp')
      await service.stop(managedConv.id)

      // Switching model via optionsFromState and chooseForNextStart preserves account binding.
      globalBackend = 'agy-cli'
      const p6 = `pipe-${daemon.spawns.length + 1}`
      const creatingWithAcct = service.create('antigravity', [], false, { permissionMode: 'ask', account: 'acct-a' })
      await handshake(p6, 'session/new')
      const withAcct = await creatingWithAcct
      expect(service.stageChatItems(withAcct.id, service.stages(withAcct.id).at(-1)!.id).findLast((item) => item.kind === 'state')?.permissionModes).toEqual(['ask', 'acceptEdits', 'auto', 'plan'])
      await expect(service.setOption(withAcct.id, 'permissionMode', 'bypass')).rejects.toMatchObject({ reason: 'chat-option-invalid' })
      const switchingModel = service.setOption(withAcct.id, 'model', 'gemini-3.8-flash')
      await vi.waitFor(() => expect(daemon.written(p6)).toEqual(expect.arrayContaining([expect.objectContaining({ method: 'session/set_config_option', params: expect.objectContaining({ configId: 'model', value: 'gemini-3.8-flash' }) })])))
      const reqId = daemon.written(p6).flatMap((frame) => {
        if (typeof frame !== 'object' || frame === null || !('method' in frame) || frame.method !== 'session/set_config_option' || !('id' in frame)) return []
        return [frame.id]
      }).at(-1)
      daemon.emit(p6, { id: reqId, result: opened('gemini-3.8-flash', 'low') })
      await switchingModel
      expect(store.chatOptions(withAcct.id).antigravity).toEqual({ account: 'acct-a', model: 'gemini-3.8-flash', effort: 'low' })
      await service.stop(withAcct.id)
      await service.setOption(withAcct.id, 'model', 'gemini-4-neon')
      expect(store.chatOptions(withAcct.id).antigravity).toEqual({ account: 'acct-a', model: 'gemini-4-neon', effort: 'low' })
    } finally { resolveBackend.mockRestore(); prepare.mockRestore() }
  })

  it('guards agy-cli cross-agent handoff return by account isolation and falls back to session/load when valid session resume asks for it', async () => {
    const agyOptions = [
      { value: 'default', name: 'Default' },
      { value: 'accept-edits', name: 'Accept edits' },
      { value: 'auto', name: 'Auto' },
      { value: 'plan', name: 'Plan' }
    ]
    const opened = (sessionId: string) => ({
      sessionId,
      configOptions: [
        { id: 'mode', name: 'Mode', category: 'mode', currentValue: 'default', options: agyOptions },
        { id: 'model', name: 'Model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }] }
      ]
    })
    const init = { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } }, authMethods: [{ id: 'oauth-personal' }] }
    const resolveBackend = vi.spyOn(antigravity, 'resolveBackend').mockResolvedValue('agy-cli')
    const catalog = vi.spyOn(antigravity, 'catalog').mockResolvedValue({
      models: [
        { id: 'gemini-4-neon', label: 'Gemini 4 Neon', description: null, efforts: ['low', 'high'], isDefault: true },
        { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', description: null, efforts: ['low', 'high'], isDefault: false }
      ]
    })
    if (!antigravity.launch) throw new Error('missing Antigravity launch')
    const prepare = vi.spyOn(antigravity.launch, 'prepare').mockResolvedValue({})
    let activeAccountId = 'acct-a'
    service.setAccounts({
      activeOf: () => activeAccountId,
      exists: (_agent, id) => id === 'acct-a' || id === 'default',
      launch: async (_agent, picked) => {
        const id = picked ?? activeAccountId
        return { id, env: id === 'default' ? null : { GEMINI_HOME: path.join(root, id) } }
      }
    })
    const answerFrame = async (pipeId: string, id: string, frame: Record<string, unknown>) => {
      await vi.waitFor(() => expect(daemon.written(pipeId)).toEqual(expect.arrayContaining([expect.objectContaining({ id })])))
      daemon.emit(pipeId, { id, ...frame })
    }
    try {
      // 1. Start Antigravity on agy-cli with acct-a -> session 'agy-sess-a'.
      const p1 = `pipe-${daemon.spawns.length + 1}`
      const creating = service.create('antigravity', [], true, { permissionMode: 'ask', account: 'acct-a' })
      await answerFrame(p1, 'antigravity-init', { result: init })
      await answerFrame(p1, 'antigravity-auth', { result: {} })
      await answerFrame(p1, 'antigravity-session', { result: opened('agy-sess-a') })
      const conv = await creating
      await service.stop(conv.id)
      // Simulate an intervening Codex stage recorded on the conversation.
      const codexStage = store.startStage(conv.id, 'codex', 'codex-thread-1', 0)
      store.addMessage({ conversationId: conv.id, stageId: codexStage.id, role: 'user', agent: 'codex', text: 'hi codex', eventKey: 'chat:1:user', complete: true })
      store.addMessage({ conversationId: conv.id, stageId: codexStage.id, role: 'assistant', agent: 'codex', text: 'hi back', eventKey: 'chat:1:assistant', complete: true })
      store.endStage(codexStage.id, 0)
      store.update(conv.id, { agent: 'codex', sessionId: null })

      // 2. Hand off back to Antigravity on the SAME account (acct-a) with a model choice:
      //    pickModel must keep account='acct-a', and session/resume error falls back to session/load on 'agy-sess-a'.
      const p2 = `pipe-${daemon.spawns.length + 1}`
      const returningSame = service.handoff(conv.id, 'antigravity', 'back to agy', false, true, { model: 'gemini-4-neon' })
      await answerFrame(p2, 'antigravity-init', { result: init })
      await answerFrame(p2, 'antigravity-auth', { result: {} })
      await vi.waitFor(() => expect(daemon.written(p2)).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'antigravity-session', method: 'session/resume', params: expect.objectContaining({ sessionId: 'agy-sess-a' }) })])))
      daemon.emit(p2, { id: 'antigravity-session', error: { code: -32603, message: 'Failed to read session; retry, or load it with session/load' } })
      await vi.waitFor(() => expect(daemon.written(p2)).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'antigravity-session-load', method: 'session/load', params: expect.objectContaining({ sessionId: 'agy-sess-a' }) })])))
      daemon.emit(p2, { id: 'antigravity-session-load', result: opened('agy-sess-a') })
      await vi.waitFor(() => expect(daemon.written(p2)).toEqual(expect.arrayContaining([expect.objectContaining({ method: 'session/prompt' })])))
      await returningSame
      expect(store.chatOptions(conv.id).antigravity?.account).toBe('acct-a')
      expect(service.stages(conv.id).at(-1)).toMatchObject({ agent: 'antigravity', backend: 'agy-cli', account: 'acct-a', providerSessionId: 'agy-sess-a' })
      await service.stop(conv.id)

      // 3. Switch account to 'default' (isolated agy-cli directory without 'agy-sess-a'), then hand off back from Codex:
      //    must NOT try to session/resume 'agy-sess-a' in default's folder; opens clean session/new instead.
      store.setChatOptions(conv.id, { antigravity: { account: 'default' } })
      store.update(conv.id, { agent: 'codex', sessionId: null })
      const p3 = `pipe-${daemon.spawns.length + 1}`
      const returningOther = service.handoff(conv.id, 'antigravity', 'switch account return', false, true)
      await answerFrame(p3, 'antigravity-init', { result: init })
      await answerFrame(p3, 'antigravity-auth', { result: {} })
      await vi.waitFor(() => expect(daemon.written(p3)).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'antigravity-session', method: 'session/new' })])))
      daemon.emit(p3, { id: 'antigravity-session', result: opened('agy-sess-default') })
      await vi.waitFor(() => expect(daemon.written(p3)).toEqual(expect.arrayContaining([expect.objectContaining({ method: 'session/prompt' })])))
      await returningOther
      expect(service.stages(conv.id).at(-1)).toMatchObject({ agent: 'antigravity', backend: 'agy-cli', account: 'default', providerSessionId: 'agy-sess-default' })
      await service.stop(conv.id)
    } finally { resolveBackend.mockRestore(); catalog.mockRestore(); prepare.mockRestore() }
  })

  it.each([
    ['stop', false],
    ['interrupt', false],
    ['stop', true]
  ] as const)('can %s Antigravity while it waits for OAuth (authorization races: %s)', async (action, racing) => {
    const other = await service.create('claude', [])
    const created = await service.create('antigravity', [], false, { deferStart: true })
    const sessionId = `pipe-${daemon.spawns.length + 1}`
    const next = `pipe-${daemon.spawns.length + 2}`
    if (!antigravity.launch) throw new Error('missing Antigravity launch')
    const prepare = vi.spyOn(antigravity.launch, 'prepare').mockResolvedValue({})
    const starting = service.continue(created.id).catch((error: unknown) => error)
    const waitFor = (method: string, pipe = sessionId) =>
      vi.waitFor(() => expect(daemon.written(pipe)).toContainEqual(expect.objectContaining({ method })))
    const session = (id: string) => ({ sessionId: id, configOptions: [
      { id: 'mode', name: 'Session Mode', category: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] }
    ] })
    try {
      await waitFor('initialize')
      const init = { protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }] }
      daemon.emit(sessionId, { id: 'antigravity-init', result: init })
      await waitFor('authenticate')
      expect(service.get(created.id)).toMatchObject({ starting: true, sessionId })
      daemon.exitOnKill = !racing
      const stopping = Promise.allSettled([service[action](created.id), service.stop(created.id)])
      if (racing) {
        await vi.waitFor(() => expect(daemon.killed).toHaveLength(1))
        daemon.emit(sessionId, { id: 'antigravity-auth', result: {} })
        await waitFor('session/new')
        daemon.emit(sessionId, { id: 'antigravity-session', result: session('racing') })
        await settle()
        expect(service.get(created.id)).toMatchObject({ starting: true, sessionId })
        daemon.exit(sessionId, 143)
      }
      const results = await stopping
      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled'])
      expect(await starting).toMatchObject({ reason: 'chat-start-cancelled' })
      expect(daemon.killed).toEqual([{ sessionId, force: false }])
      if (!racing) expect(daemon.written(sessionId)).not.toContainEqual(expect.objectContaining({ method: 'session/new' }))
      expect(daemon.written(sessionId)).not.toContainEqual(expect.objectContaining({ method: 'session/prompt' }))
      expect(service.get(created.id)).toMatchObject({ starting: false, sessionId: null })
      expect(service.stages(created.id)).toEqual([])
      expect(service.get(other.id).sessionId).toBe(other.sessionId)

      const retrying = service.continue(created.id).catch((error: unknown) => error)
      await waitFor('initialize', next)
      daemon.emit(next, { id: 'antigravity-init', result: init })
      await waitFor('authenticate', next)
      daemon.emit(next, { id: 'antigravity-auth', result: {} })
      await waitFor('session/new', next)
      daemon.emit(next, { id: 'antigravity-session', result: session('after-retry') })
      expect(await retrying).toMatchObject({ starting: false, sessionId: next })
    } finally {
      daemon.exit(sessionId, 143)
      daemon.exit(next, 143)
      await starting
      prepare.mockRestore()
    }
  })

  it('says why an agent listed no models, until it lists some', async () => {
    const catalog = vi.spyOn(dsh, 'catalog')
    try {
      catalog.mockRejectedValueOnce(new Rejection('dsh-runtime-install-failed', 'no pnpm'))
      expect(await service.chatCatalog('dsh')).toBeNull()
      expect(service.chatCatalogProblem('dsh')).toEqual({ reason: 'dsh-runtime-install-failed', message: 'no pnpm' })
      catalog.mockResolvedValueOnce({ models: [{ id: 'flash', label: 'Flash', description: null, efforts: [], isDefault: true }] })
      expect((await service.chatCatalog('dsh'))?.models.map((model) => model.id)).toEqual(['flash'])
      expect(service.chatCatalogProblem('dsh')).toBeNull()
    } finally { catalog.mockRestore() }
  })

  it('checks the current native model catalog on request instead of reusing a known list', async () => {
    const model = (id: string) => ({ id, label: id, description: null, efforts: [], isDefault: true })
    const catalog = vi.spyOn(dsh, 'catalog')
      .mockResolvedValueOnce({ models: [model('old')] })
      .mockResolvedValueOnce({ models: [model('current')] })
      .mockRejectedValueOnce(new Rejection('dsh-runtime-install-failed', 'no pnpm'))
    try {
      expect(await service.chatCatalog('dsh')).toEqual({ models: [model('old')] })
      expect(await service.chatCatalog('dsh')).toEqual({ models: [model('old')] })
      expect(await service.chatCatalog('dsh', undefined, true)).toEqual({ models: [model('current')] })
      expect(await service.chatCatalog('dsh')).toEqual({ models: [model('current')] })
      expect(await service.chatCatalog('dsh', undefined, true)).toBeNull()
      expect(service.chatCatalogProblem('dsh')).toEqual({ reason: 'dsh-runtime-install-failed', message: 'no pnpm' })
      expect(catalog).toHaveBeenCalledTimes(3)
    } finally { catalog.mockRestore() }
  })

  it('does not let an older catalog probe replace the refreshed status', async () => {
    let rejectOld = (_error: Error): void => {}
    const old = new Promise<null>((_resolve, reject) => { rejectOld = reject })
    const fresh = { models: [{ id: 'current', label: 'Current', description: null, efforts: [], isDefault: true }] }
    const catalog = vi.spyOn(dsh, 'catalog').mockReturnValueOnce(old).mockResolvedValueOnce(fresh)
    try {
      const pending = service.chatCatalog('dsh')
      expect(await service.chatCatalog('dsh', undefined, true)).toEqual(fresh)
      rejectOld(new Rejection('dsh-runtime-install-failed', 'old failure'))
      expect(await pending).toBeNull()
      expect(service.chatCatalogProblem('dsh')).toBeNull()
      expect(await service.chatCatalog('dsh')).toEqual(fresh)
    } finally { catalog.mockRestore() }
  })

  it('hands off to the model and effort picked, refusing one the agent does not list before stopping anything', async () => {
    const created = await service.create('claude', [])
    const codex = await codexOpens(service.handoff(created.id, 'codex', '', false))
    await expect(service.handoff(created.id, 'claude', '', true, undefined, { model: 'opus' })).rejects.toMatchObject({ reason: 'chat-option-invalid' })
    expect(service.get(created.id)).toMatchObject({ agent: 'codex', sessionId: codex.sessionId })
    await service.handoff(created.id, 'claude', '', true, undefined, { model: 'haiku' })
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--model', 'haiku']))
    expect(service.get(created.id).chatOptions).toMatchObject({ model: 'haiku' })
  })

  it('hands off in the permission mode picked, refusing one the agent lacks before stopping anything', async () => {
    const created = await service.create('claude', [])
    await expect(service.handoff(created.id, 'codex', '', true, undefined, { permissionMode: 'auto' })).rejects.toMatchObject({ reason: 'chat-option-invalid' })
    expect(service.get(created.id)).toMatchObject({ agent: 'claude', sessionId: created.sessionId })
    const codex = await codexOpens(service.handoff(created.id, 'codex', '', true, undefined, { permissionMode: 'readOnly' }))
    expect(service.get(created.id).chatOptions).toMatchObject({ permissionMode: 'readOnly' })
    expect(daemon.written(codex.sessionId!).find((frame) => JSON.stringify(frame).includes('thread/start')))
      .toMatchObject({ params: { sandbox: 'read-only' } })
    await service.handoff(created.id, 'claude', '', true, undefined, { permissionMode: 'plan' })
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--permission-mode', 'plan']))
  })

  it('takes options for the next start while no agent runs, from what the last stage offered', async () => {
    const created = await service.create('claude', [])
    await service.stop(created.id)
    await service.setOption(created.id, 'model', 'sonnet')
    await service.setOption(created.id, 'effort', 'high')
    await service.setOption(created.id, 'permissionMode', 'plan')
    expect(service.get(created.id).chatOptions).toEqual({ permissionMode: 'plan', model: 'sonnet', effort: 'high', account: null })
    await expect(service.setOption(created.id, 'model', 'opus')).rejects.toMatchObject({ reason: 'chat-option-invalid' })
    await expect(service.setOption(created.id, 'effort', 'max')).rejects.toMatchObject({ reason: 'chat-option-invalid' })
    await expect(service.setOption(created.id, 'permissionMode', 'readOnly')).rejects.toMatchObject({ reason: 'chat-option-invalid' })
    // Haiku takes no effort, so the one chosen for Sonnet goes with it.
    await service.setOption(created.id, 'model', 'haiku')
    expect(service.get(created.id).chatOptions).toMatchObject({ model: 'haiku', effort: null })
    await service.setOption(created.id, 'model', 'sonnet')
    await service.setOption(created.id, 'effort', 'low')
    await service.continue(created.id)
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--permission-mode', 'plan', '--model', 'sonnet', '--effort', 'low']))
  })

  it('takes models for an imported ZCode session before its first resume and keeps the choice across restarts', async () => {
    const catalog = vi.spyOn(zcode, 'catalog').mockResolvedValue({ models: [
      { id: 'zai/glm', label: 'GLM', description: null, efforts: ['disabled', 'enabled'], isDefault: true },
      { id: 'zai/flash', label: 'Flash', description: null, efforts: [], isDefault: false }
    ] })
    try {
      const created = await service.create('zcode', [], undefined, { deferStart: true })
      service.importStage(created.id, 'zcode', 'sess_imported', {
        entries: [{ at: 1, item: { id: 'u:old', kind: 'user', text: 'earlier message', images: [] } }], messages: []
      })
      expect(service.chatPage(created.id).items.find((item) => item.kind === 'state')).toMatchObject({ models: [] })
      await expect(service.setOption(created.id, 'model', 'unknown')).rejects.toMatchObject({ reason: 'chat-option-invalid' })
      await service.setOption(created.id, 'model', 'zai/glm')
      await service.setOption(created.id, 'effort', 'enabled')
      expect(service.get(created.id).chatOptions).toMatchObject({ model: 'zai/glm', effort: 'enabled' })
      await service.setOption(created.id, 'model', 'zai/flash')
      await expect(service.setOption(created.id, 'effort', 'enabled')).rejects.toMatchObject({ reason: 'chat-option-invalid' })
      service = serve()
      expect(service.get(created.id).chatOptions).toMatchObject({ model: 'zai/flash', effort: null })
      expect(service.stages(created.id).at(-1)?.providerSessionId).toBe('sess_imported')
      expect(daemon.spawns).toEqual([])
    } finally { catalog.mockRestore() }
  })

  it('lets an idle chat agent go after 30 minutes, and never one with work in hand', async () => {
    const idle = await service.create('claude', [])
    await service.send(idle.id, 'first')
    await settle()
    daemon.reply = () => {}
    const busy = await service.create('claude', [])
    await service.send(busy.id, 'still going')
    await settle()
    await service.releaseIdle(Date.now() + 29 * 60_000)
    expect(service.get(idle.id).sessionId).not.toBeNull()
    await service.releaseIdle(Date.now() + 31 * 60_000)
    expect(service.get(idle.id)).toMatchObject({ sessionId: null, lastExit: { code: null } })
    expect(service.get(busy.id).sessionId).not.toBeNull()
  })

  it('lets every idle chat agent go at once when asked, as before an update, still not one at work', async () => {
    const idle = await service.create('claude', [])
    await service.send(idle.id, 'first')
    await settle()
    daemon.reply = () => {}
    const busy = await service.create('claude', [])
    await service.send(busy.id, 'still going')
    await settle()
    expect(await service.releaseIdle(Infinity)).toBe(1)
    expect(service.get(idle.id).sessionId).toBeNull()
    expect(service.get(busy.id).sessionId).not.toBeNull()
  })

  it('makes way for a handoff from an idle agent but not a working one, which a continue leaves as it is', async () => {
    const idle = await service.create('claude', [])
    expect((await codexOpens(service.handoff(idle.id, 'codex', '', false))).agent).toBe('codex')
    expect(daemon.killed).toEqual([{ sessionId: idle.sessionId, force: false }])

    daemon.reply = () => {}
    const working = await service.create('claude', [])
    await service.send(working.id, 'still going')
    await settle()
    await expect(service.handoff(working.id, 'codex', '', false)).rejects.toMatchObject({ reason: 'conversation-running' })
    const spawned = daemon.spawns.length
    expect((await service.continue(working.id)).sessionId).toBe(working.sessionId)
    expect(daemon.spawns).toHaveLength(spawned)
  })

  it.each(['develop', 'readOnly'] as const)('rejects handing off a %s profile before stopping or changing its session', async (capability) => {
    const profile = AgentProfile.parse({ id: randomUUID(), name: 'Reviewer', agent: 'claude', capability, archivedAt: null, createdAt: 1, updatedAt: 1 })
    const created = await service.create('claude', [], undefined, { profile })
    const spawned = daemon.spawns.length
    const killed = daemon.killed.length
    const options = store.chatOptions(created.id)
    await expect(service.handoff(created.id, 'codex', 'review this', true, true, { model: 'other' })).rejects.toMatchObject({ reason: 'profile-managed' })
    expect(service.get(created.id).agent).toBe('claude')
    expect(service.get(created.id).sessionId).toBe(created.sessionId)
    expect(store.chatOptions(created.id)).toEqual(options)
    expect(daemon.spawns).toHaveLength(spawned)
    expect(daemon.killed).toHaveLength(killed)
  })

  const task = { id: 'task-1', title: 'Chat me', agent: 'claude' as const }
  const exitPlanMode = (requestId: string) => ({
    type: 'control_request', request_id: requestId,
    request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: '# Plan' }, tool_use_id: `toolu_${requestId}` }
  })

  const planRequest = { requestId: 'attention-plan', kind: 'approval', tool: 'ExitPlanMode', title: expect.any(String), decisions: expect.any(Array), open: 1 }

  it('lists task attention summaries before opening their chat and after a core restart', async () => {
    const started = await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: true, session: 'new' })
    daemon.reply = () => {}
    await service.send(started.id, 'plan this')
    daemon.emit(started.sessionId!, exitPlanMode('attention-plan'))
    const chat = { turn: 'awaiting', request: planRequest, turnStartedAt: expect.any(Number) }
    expect(service.list(true)).toEqual([expect.objectContaining({ id: started.id, taskId: task.id, chat })])
    expect(service.list()).toEqual([])
    service = serve()
    await service.reconcile((await daemon.request('list', {})).sessions)
    expect(service.list(true)).toEqual([expect.objectContaining({ id: started.id, chat })])
    daemon.exit(started.sessionId!, 1)
    expect(service.list(true)).toEqual([expect.objectContaining({ id: started.id, sessionId: null, lastExit: { code: 1, at: expect.any(Number) } })])
    service = serve()
    await service.reconcile((await daemon.request('list', {})).sessions)
    expect(service.list(true)[0]?.lastExit?.code).toBe(1)
  })

  it('starts a task\'s chat afresh in plan mode, then goes on with the same session in the same folder', async () => {
    const started = await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: false, session: 'new' })
    expect(started).toMatchObject({ taskId: 'task-1', title: 'Chat me', titleLocked: true, workspacePath: realpathSync(root) })
    const first = daemon.spawns.at(-1)!.args
    expect(first).toEqual(expect.arrayContaining(['--permission-mode', 'plan', '--session-id']))
    await service.send(started.id, 'go')
    await settle()
    // Going on with the live agent leaves it as it is.
    await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: false, session: 'resume' })
    expect(daemon.spawns).toHaveLength(1)
    await service.stop(started.id)
    await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: false, session: 'resume' })
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--resume', sessionArg(first)]))
    expect(service.list()).toEqual([])
    await expect(service.continue(started.id)).rejects.toMatchObject({ reason: 'task-conversation' })
    await expect(service.handoff(started.id, 'codex', '', true)).rejects.toMatchObject({ reason: 'task-conversation' })
    await expect(service.delete(started.id)).rejects.toMatchObject({ reason: 'task-conversation' })
  })

  it('drops a previous reasoning override when the next task stage selects another model', async () => {
    const first = await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: false, session: 'new', model: 'sonnet', effort: 'high' })
    await service.stop(first.id)
    const next = await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: false, session: 'new', model: 'haiku' })
    expect(next.chatOptions).toMatchObject({ model: 'haiku', effort: null })
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--model', 'haiku']))
    expect(daemon.spawns.at(-1)?.args).not.toContain('--effort')
  })

  it('can explicitly return a task stage to the agent and model defaults', async () => {
    const first = await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: false, session: 'new', model: 'sonnet', effort: 'high' })
    await service.stop(first.id)
    const next = await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: false, session: 'new', model: null, effort: null })
    expect(next.chatOptions).toMatchObject({ model: null, effort: null })
    expect(daemon.spawns.at(-1)?.args).not.toContain('--model')
    expect(daemon.spawns.at(-1)?.args).not.toContain('--effort')
  })

  it('keeps a plan-only stage read-only across a core restart, and keeps its plan when asked', async () => {
    const web = mkdtempSync(path.join(root, 'web-'))
    const planning = await service.startForTask(task, { cwd: root, extraDirs: [web], planOnly: true, session: 'new', allowBypass: true })
    const args = daemon.spawns.at(-1)!.args
    expect(args).toEqual(expect.arrayContaining(['--permission-mode', 'plan', '--disallowedTools', claudeEditDenials([realpathSync(root), realpathSync(web)]).join(',')]))
    expect(args).not.toContain('--allow-dangerously-skip-permissions')
    const [stage] = service.stages(planning.id)
    expect(stage?.planOnly).toBe(true)

    service = serve()
    await service.reconcile((await daemon.request('list', {})).sessions)
    daemon.emit(planning.sessionId!, exitPlanMode('plan-1'))
    await settle()
    await expect(service.respond(planning.id, 'plan-1', { decision: 'allow' })).rejects.toMatchObject({ reason: 'plan-only' })
    expect(await service.savePlan(planning.id, stage!.id, 'plan-1')).toEqual({ markdown: '# Plan', agent: 'claude' })
    expect(daemon.written(planning.sessionId!).at(-1)).toMatchObject({ response: { request_id: 'plan-1', response: { behavior: 'deny' } } })
  })

  it('starts a Claude stage moved to another folder from a handoff rather than resuming it', async () => {
    const worktree = mkdtempSync(path.join(root, 'wt-'))
    const planning = await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: true, session: 'new' })
    await service.send(planning.id, 'hello')
    await settle()
    await service.stop(planning.id)
    const moved = await service.startForTask(task, { cwd: worktree, extraDirs: [], planOnly: false, session: 'resume' })
    expect(moved.workspacePath).toBe(realpathSync(worktree))
    const args = daemon.spawns.at(-1)!.args
    expect(args).not.toContain('--resume')
    expect(args).toEqual(expect.arrayContaining(['--allowedTools', expect.stringContaining('handoffs')]))
    const sessionId = service.get(moved.id).sessionId!
    expect(JSON.stringify(daemon.written(sessionId))).toContain('请先阅读 Antumi 移交文件')
    expect(service.stages(moved.id).map((each) => each.planOnly)).toEqual([true, false])
  })

  it('hands the chat to another agent the task goes on with, with a word from the user', async () => {
    const started = await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: false, session: 'new' })
    await service.send(started.id, 'Build an API')
    await settle()
    const codex = await codexOpens(service.startForTask({ ...task, agent: 'codex' }, {
      cwd: root, extraDirs: [], planOnly: false, session: 'resume', handoffNote: 'Check the tests'
    }))
    expect(codex.agent).toBe('codex')
    const handed = handoffFile(codex.sessionId!)
    expect(handed).toContain('Build an API')
    expect(handed).toContain('Check the tests')
    // A stage of its own starts afresh, with nothing handed on.
    await service.stop(started.id)
    const fresh = await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: false, session: 'new' })
    expect(JSON.stringify(daemon.written(fresh.sessionId!))).not.toContain('移交文件')
  })

  it('goes on with the same Claude session when only another directory is added', async () => {
    const web = mkdtempSync(path.join(root, 'web-'))
    const started = await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: false, session: 'new' })
    const first = daemon.spawns.at(-1)!.args
    await service.send(started.id, 'hello')
    await settle()
    const regrouped = await service.startForTask(task, { cwd: root, extraDirs: [web], planOnly: false, session: 'resume' })
    expect(regrouped.projectPaths).toEqual([realpathSync(root), realpathSync(web)])
    expect(daemon.spawns).toHaveLength(2)
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--resume', sessionArg(first), '--add-dir', realpathSync(web)]))
    expect(JSON.stringify(daemon.written(service.get(started.id).sessionId!))).not.toContain('请先阅读 Antumi 移交文件')
  })

  it('restarts an idle chat agent on its session to give it the additional projects, the primary kept', async () => {
    const app = mkdtempSync(path.join(root, 'app-'))
    const web = mkdtempSync(path.join(root, 'web-'))
    const created = await service.create('claude', [app])
    const first = daemon.spawns.at(-1)!.args
    await service.send(created.id, 'hello')
    await settle()
    const added = await service.setAdditionalProjects(created.id, [web])
    expect(added.projectPaths).toEqual([realpathSync(app), realpathSync(web)])
    expect(daemon.spawns).toHaveLength(2)
    expect(daemon.spawns.at(-1)).toMatchObject({ cwd: realpathSync(app) })
    expect(daemon.spawns.at(-1)?.args).toEqual(expect.arrayContaining(['--resume', sessionArg(first), '--add-dir', realpathSync(web)]))
    expect(projects.recent()).toContain(web)
    // The same list again changes nothing; the primary cannot come in as one of them.
    await service.setAdditionalProjects(created.id, [web])
    expect(daemon.spawns).toHaveLength(2)
    await expect(service.setAdditionalProjects(created.id, [app])).rejects.toMatchObject({ reason: 'duplicate-project' })
    await service.stop(created.id)
    const removed = await service.setAdditionalProjects(created.id, [])
    expect(removed.projectPaths).toEqual([realpathSync(app)])
    expect(removed.sessionId).toBeNull()
    expect(daemon.spawns).toHaveLength(2)
  })

  it('keeps the additional projects of a working agent, a task\'s chat and a projectless conversation', async () => {
    const web = mkdtempSync(path.join(root, 'web-'))
    daemon.reply = () => {}
    const working = await service.create('claude', [root])
    await service.send(working.id, 'still going')
    await settle()
    await expect(service.setAdditionalProjects(working.id, [web])).rejects.toMatchObject({ reason: 'chat-busy' })
    const scratch = await service.create('claude', [])
    await expect(service.setAdditionalProjects(scratch.id, [web])).rejects.toMatchObject({ reason: 'managed-workspace' })
    const started = await service.startForTask(task, { cwd: web, extraDirs: [], planOnly: false, session: 'new' })
    await expect(service.setAdditionalProjects(started.id, [root])).rejects.toMatchObject({ reason: 'task-conversation' })
  })

  it('adds a primary project without moving scratch files and continues the same chat from its history', async () => {
    const project = realpathSync(mkdtempSync(path.join(root, 'project-')))
    const scratch = await service.create('claude', [])
    const originalStage = service.stages(scratch.id)[0]!
    const originalFile = path.join(scratch.workspacePath, 'draft.txt')
    writeFileSync(originalFile, 'keep me')
    await service.send(scratch.id, 'Build the API')
    await settle()
    const history = service.messages(scratch.id)

    await expect(service.addProject(scratch.id, path.join(project, 'missing'))).rejects.toMatchObject({ reason: 'invalid-workspace' })
    expect(daemon.killed).toHaveLength(0)
    const added = await service.addProject(scratch.id, project)
    expect(added).toMatchObject({ id: scratch.id, projectPaths: [project], workspacePath: project, managedWorkspace: false, sessionId: null })
    expect(service.messages(scratch.id)).toEqual(history)
    expect(service.stages(scratch.id)[0]).toMatchObject({ id: originalStage.id, workspacePath: scratch.workspacePath })
    expect(daemon.spawns).toHaveLength(1)
    expect(readFileSync(originalFile, 'utf8')).toBe('keep me')
    expect(existsSync(path.join(project, 'draft.txt'))).toBe(false)
    await expect(service.addProject(scratch.id, root)).rejects.toMatchObject({ reason: 'conversation-project-fixed' })

    service = serve()
    const continued = await service.continue(scratch.id)
    expect(daemon.spawns.at(-1)?.cwd).toBe(project)
    expect(daemon.spawns.at(-1)?.args).not.toContain('--resume')
    expect(handoffFile(continued.sessionId!)).toContain('Build the API')
    expect(handoffFile(continued.sessionId!)).toContain(`当前目录：${project}`)
    await service.send(scratch.id, 'Keep going', [], true)
    await settle()
    expect(service.messages(scratch.id).some((message) => message.text === 'Keep going')).toBe(true)
    await service.stop(scratch.id)
    await service.continue(scratch.id)
    expect(daemon.spawns.at(-1)?.args).toContain('--resume')
  })

  it('waits for an idle chat and rejects a second project selection while stopping it', async () => {
    const project = realpathSync(mkdtempSync(path.join(root, 'project-')))
    const scratch = await service.create('claude', [])
    daemon.reply = () => {}
    await service.send(scratch.id, 'Still working')
    await expect(service.addProject(scratch.id, project)).rejects.toMatchObject({ reason: 'chat-busy' })
    expect(daemon.killed).toEqual([])

    daemon.emit(scratch.sessionId!, { type: 'result', subtype: 'success', terminal_reason: 'completed' })
    await settle()
    const request = daemon.request
    let release = () => {}
    const stopping = new Promise<void>((resolve) => { release = resolve })
    vi.spyOn(daemon, 'request').mockImplementation(async (method, params) => {
      if (method === 'kill') await stopping
      return request(method, params)
    })
    const add = service.addProject(scratch.id, project)
    try {
      await vi.waitFor(() => expect(service.get(scratch.id).starting).toBe(true))
      await expect(service.addProject(scratch.id, root)).rejects.toMatchObject({ reason: 'chat-busy' })
      await expect(service.send(scratch.id, 'New turn')).rejects.toMatchObject({ reason: 'chat-busy' })
    } finally {
      release()
      await add
    }
    expect(service.get(scratch.id).projectPaths).toEqual([project])
  })

  // #44: a client readies the agent, then sends; nothing should let it go as idle in between.
  it('holds an agent readied for a message as awaiting it until one goes, and refuses one while it stops', async () => {
    const chat = await service.create('claude', [root], false, { deferStart: true })
    daemon.reply = () => {}
    const continued = await service.continue(chat.id, undefined, undefined, false, true)
    expect(service.awaitingMessage(chat.id)).toBe(true)
    await service.send(chat.id, 'First')
    expect(service.awaitingMessage(chat.id)).toBe(false)
    daemon.emit(continued.sessionId!, { type: 'result', subtype: 'success', terminal_reason: 'completed' })
    await settle()
    expect(service.agentIdle(chat.id)).toBe(true)
    expect(service.awaitingMessage(chat.id)).toBe(false)
    await service.continue(chat.id)
    expect(service.awaitingMessage(chat.id)).toBe(true)

    const request = daemon.request
    let release = () => {}
    const killing = new Promise<void>((resolve) => { release = resolve })
    let killed = false
    vi.spyOn(daemon, 'request').mockImplementation(async (method, params) => {
      if (method === 'kill') { killed = true; await killing }
      return request(method, params)
    })
    const stop = service.stop(chat.id)
    try {
      await vi.waitFor(() => expect(killed).toBe(true))
      await expect(service.send(chat.id, 'Too late')).rejects.toMatchObject({ reason: 'chat-busy' })
    } finally {
      release()
      await stop
    }
    expect(service.get(chat.id).sessionId).toBeNull()
    expect(service.messages(chat.id).some((message) => message.text === 'Too late')).toBe(false)
  })

  it('deletes a task\'s chat with its task, logs and all', async () => {
    const started = await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: false, session: 'new' })
    await service.deleteForTask(task.id)
    expect(() => service.get(started.id)).toThrow(expect.objectContaining({ reason: 'conversation-not-found' }))
    expect(existsSync(path.join(root, 'sessions', started.id))).toBe(false)
    await service.deleteForTask('no-such-task')
  })

  it('takes a running chat stage back after core restarts', async () => {
    const created = await service.create('claude', [])
    await service.send(created.id, 'first')
    await settle()
    const written = daemon.written(created.sessionId!).length

    service = serve()
    await service.reconcile((await daemon.request('list', {})).sessions)
    expect(daemon.written(created.sessionId!)).toHaveLength(written)
    await service.send(created.id, 'second')
    await settle()
    expect(service.messages(created.id).map((message) => message.text))
      .toEqual(['first', 'echo: first', 'second', 'echo: second'])
  })
  it('sends only images the store holds, each once, and notes them in the message it keeps', async () => {
    const created = await service.create('claude', [])
    await expect(service.send(created.id, 'see', [`${'b'.repeat(64)}.png`])).rejects.toMatchObject({ reason: 'attachment-not-found' })
    const stored = await attachmentsAt(root).put(pngBytes(4, 3))
    await service.send(created.id, 'see', [stored.id, stored.id])
    await settle()
    expect(daemon.written(created.sessionId!).at(-1)).toMatchObject({ message: { content: [{ type: 'image' }, { type: 'text', text: 'see' }] } })
    expect(service.chatPage(created.id).items.find((item) => item.kind === 'user')).toMatchObject({ images: [{ id: stored.id, width: 4, height: 3 }] })
    expect(service.messages(created.id)[0]?.text).toBe('see\n\n（附了 1 张图片）')
  })

  describe('on a model provider', () => {
    const KEY = 'sk-gateway-secret-77'
    let providers: ModelProviderStore
    const gateway = (changes: Partial<ModelProviderInput> = {}): ModelProviderInput => ({
      id: null, name: 'Gateway', preset: 'custom', agents: ['claude'], apiKey: KEY,
      anthropic: { baseUrl: 'http://127.0.0.1:4000', auth: 'auth_token', env: {} }, openai: null,
      models: [{ id: 'gw-big', label: 'GW Big', contextWindow: null, maxOutput: null, efforts: [] }, { id: 'gw-small', label: null, contextWindow: null, maxOutput: null, efforts: [] }],
      defaultModel: 'gw-big', smallModel: 'gw-small', ...changes
    })
    beforeEach(async () => {
      const credentials = new CredentialStore(path.join(root, 'credentials.json'))
      await credentials.load()
      providers = new ModelProviderStore(path.join(root, 'model-providers.json'), credentials)
      await providers.load()
      service.setModelProviders(providers)
    })
    const lastSpawn = () => daemon.spawns.at(-1)!

    it('switches an idle native chat to a provider and back, handing history across routes', async () => {
      const saved = await providers.save(gateway())
      const created = await service.create('claude', [root])
      store.setChatOptions(created.id, { claude: { model: 'old-native-model', effort: 'high' } })
      await service.send(created.id, 'Remember the acceptance criteria')
      await settle()
      const switched = await service.setModelProvider(created.id, saved.id)
      expect(switched.modelProvider).toBe(saved.id)
      expect(lastSpawn().env).toMatchObject({ ANTHROPIC_AUTH_TOKEN: KEY })
      expect(lastSpawn().args).toContain('gw-big')
      expect(handoffFile(switched.sessionId!)).toContain('Remember the acceptance criteria')
      expect(store.chatOptions(created.id).claude?.effort).toBeUndefined()
      await settle()
      const native = await service.setModelProvider(created.id, null)
      expect(native.modelProvider).toBeNull()
      expect(service.stages(created.id).at(-1)?.route).toBeNull()
      expect(lastSpawn().env?.ANTHROPIC_AUTH_TOKEN).not.toBe(KEY)
    })

    it('refuses unavailable providers and busy chats without changing their current route', async () => {
      const saved = await providers.save(gateway())
      const created = await service.create('claude', [root])
      await providers.remove(saved.id)
      await expect(service.setModelProvider(created.id, saved.id)).rejects.toMatchObject({ reason: 'model-provider-unavailable' })
      expect(service.get(created.id).modelProvider ?? null).toBeNull()
      const ready = await providers.save(gateway())
      daemon.reply = () => {}
      await service.send(created.id, 'still working')
      await expect(service.setModelProvider(created.id, ready.id)).rejects.toMatchObject({ reason: 'chat-busy' })
      expect(service.get(created.id).modelProvider ?? null).toBeNull()
      expect(daemon.spawns).toHaveLength(1)
    })

    it('serializes competing provider switches and preserves managed profiles', async () => {
      const first = await providers.save(gateway())
      const second = await providers.save(gateway({ name: 'Second gateway' }))
      const created = await service.create('claude', [root])
      const results = await Promise.allSettled([
        service.setModelProvider(created.id, first.id),
        service.setModelProvider(created.id, second.id)
      ])
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
      expect(daemon.spawns).toHaveLength(2)
      const selected = service.get(created.id).modelProvider
      store.setProfile(created.id, AgentProfile.parse({ id: randomUUID(), name: 'Fixed profile', agent: 'claude', modelProvider: selected, createdAt: 0, updatedAt: 0, archivedAt: null }))
      await expect(service.setModelProvider(created.id, null)).rejects.toMatchObject({ reason: 'profile-managed' })
      expect(service.get(created.id).modelProvider).toBe(selected)
    })

    it('retains the explicitly chosen provider after a failed restart and never falls back on retry', async () => {
      const saved = await providers.save(gateway())
      const created = await service.create('claude', [root])
      await service.stop(created.id)
      const launch = vi.spyOn(daemon, 'request')
      launch.mockRejectedValueOnce(new Error('spawn failed'))
      await expect(service.setModelProvider(created.id, saved.id)).rejects.toThrow('spawn failed')
      launch.mockRestore()
      service = serve()
      service.setModelProviders(providers)
      expect(service.get(created.id)).toMatchObject({ modelProvider: saved.id, providerChangePending: true })
      const resumed = await service.continue(created.id)
      expect(resumed.route?.reason).toBe('served')
      expect(lastSpawn().env).toMatchObject({ ANTHROPIC_AUTH_TOKEN: KEY })
      await service.stop(created.id)
      await providers.remove(saved.id)
      await expect(service.continue(created.id)).rejects.toMatchObject({ reason: 'model-provider-unavailable' })
    })

    it('starts the agent on the provider, keeps the route with the stage, and resumes on the same route', async () => {
      const { id: providerId } = await providers.save(gateway())
      const created = await service.create('claude', [root], undefined, { modelProvider: providerId })
      expect(created).toMatchObject({ modelProvider: providerId, route: { providerId, name: 'Gateway', reason: 'served' } })
      expect(lastSpawn().env).toMatchObject({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000', ANTHROPIC_AUTH_TOKEN: KEY })
      expect(lastSpawn().args.join(' ')).not.toContain(KEY)
      expect(lastSpawn().args).toEqual(expect.arrayContaining(['--model', 'gw-big']))
      const [first] = service.stages(created.id)
      expect(first?.route).toMatchObject({ providerId, wire: 'anthropic', models: [{ id: 'gw-big' }, { id: 'gw-small' }] })
      expect(JSON.stringify(first?.route)).not.toContain(KEY)
      await service.send(created.id, 'hello')
      await settle()
      await service.stop(created.id)
      await service.continue(created.id)
      expect(lastSpawn().args).toEqual(expect.arrayContaining(['--resume', first!.providerSessionId]))
      expect(service.configuration(created.id).modelProvider).toBe(providerId)
    })

    it('hands off to an agent the provider does not serve on its own account, and back onto the provider', async () => {
      const { id: providerId } = await providers.save(gateway())
      const created = await service.create('claude', [root], undefined, { modelProvider: providerId })
      const [first] = service.stages(created.id)
      await service.send(created.id, 'Build an API')
      await settle()
      const codex = await codexOpens(service.handoff(created.id, 'codex', '', true))
      expect(codex.route).toMatchObject({ providerId, reason: 'agent-unsupported' })
      expect(service.stages(created.id).at(-1)?.route).toBeNull()
      expect(Object.values(lastSpawn().env ?? {})).not.toContain(KEY)
      const back = await service.handoff(created.id, 'claude', '', true)
      expect(back.route).toMatchObject({ reason: 'served' })
      expect(lastSpawn().env).toMatchObject({ ANTHROPIC_AUTH_TOKEN: KEY })
      expect(lastSpawn().args).toEqual(expect.arrayContaining(['--resume', first!.providerSessionId]))
    })

    it('hands off onto the provider picked for the agent, over the account it last ran on here, and back to its own account', async () => {
      const { id: providerId } = await providers.save(gateway())
      const created = await service.create('claude', [root])
      const [first] = service.stages(created.id)
      await service.send(created.id, 'Build an API')
      await settle()
      await codexOpens(service.handoff(created.id, 'codex', '', true))
      await expect(service.handoff(created.id, 'claude', '', true, undefined, { modelProvider: 'nobody' })).rejects.toMatchObject({ reason: 'model-provider-unavailable' })
      const claude = await service.handoff(created.id, 'claude', '', true, undefined, { modelProvider: providerId })
      expect(claude).toMatchObject({ modelProvider: providerId, route: { providerId, reason: 'served' } })
      expect(lastSpawn().env).toMatchObject({ ANTHROPIC_AUTH_TOKEN: KEY })
      // Its session on its own account would reach another account: it starts afresh from the handoff.
      expect(lastSpawn().args).not.toContain(first!.providerSessionId)
      await expect(service.handoff(created.id, 'codex', '', true, undefined, { modelProvider: providerId })).rejects.toMatchObject({ reason: 'model-provider-agent-unsupported' })
      const codex = await codexOpens(service.handoff(created.id, 'codex', '', true, undefined, { modelProvider: null }))
      expect(codex.modelProvider).toBeNull()
      expect(service.stages(created.id).at(-1)?.route).toBeNull()
      expect(Object.values(lastSpawn().env ?? {})).not.toContain(KEY)
    })

    it('sends small jobs where the provider says: its small model with its headers, the agent\'s own account, or nowhere', async () => {
      const saved = await providers.save(gateway({ headers: { 'User-Agent': 'proxy-client/1' } }))
      const created = await service.create('claude', [root], undefined, { modelProvider: saved.id })
      expect(service.quickProvider(created.id)).toMatchObject({ model: 'gw-small', headers: { 'User-Agent': 'proxy-client/1' } })
      await providers.save(gateway({ id: saved.id, apiKey: null, smallJobs: 'account' }))
      expect(service.quickProvider(created.id)).toBeUndefined()
      await providers.save(gateway({ id: saved.id, apiKey: null, smallJobs: 'off' }))
      expect(() => service.quickProvider(created.id)).toThrow(expect.objectContaining({ reason: 'model-provider-small-jobs-off' }))
      expect(() => service.quickProviderFor(saved.id, 'claude')).toThrow(expect.objectContaining({ reason: 'model-provider-small-jobs-off' }))
    })

    it('starts afresh from a handoff once the provider\'s address changed, and not at all once it is gone', async () => {
      const saved = await providers.save(gateway())
      const created = await service.create('claude', [root], undefined, { modelProvider: saved.id })
      await service.send(created.id, 'Fix the build')
      await settle()
      await service.stop(created.id)
      await providers.save(gateway({ id: saved.id, apiKey: 'sk-gateway-moved', anthropic: { baseUrl: 'http://127.0.0.1:4001', auth: 'auth_token', env: {} } }))
      const moved = await service.continue(created.id)
      expect(lastSpawn().args).not.toContain('--resume')
      expect(handoffFile(moved.sessionId!)).toContain('Fix the build')
      await service.stop(created.id)
      await providers.remove(saved.id)
      expect(service.get(created.id).route).toMatchObject({ reason: 'unavailable', name: 'Gateway' })
      await expect(service.continue(created.id)).rejects.toMatchObject({ reason: 'model-provider-unavailable' })
    })

    it('starts on the provider\'s default model, saying so, once the model it last ran is no longer served', async () => {
      const saved = await providers.save(gateway())
      const created = await service.create('claude', [root], undefined, { modelProvider: saved.id, model: 'gw-small' })
      expect(lastSpawn().args).toEqual(expect.arrayContaining(['--model', 'gw-small']))
      await service.stop(created.id)
      await providers.save(gateway({ id: saved.id, apiKey: null, models: [{ id: 'gw-big', label: 'GW Big', contextWindow: null, maxOutput: null, efforts: [] }], smallModel: 'gw-big' }))
      await service.continue(created.id)
      expect(lastSpawn().args).toEqual(expect.arrayContaining(['--model', 'gw-big']))
      expect(lastSpawn().args).not.toContain('gw-small')
      const notices = service.chatPage(created.id).items.flatMap((item) => (item.kind === 'notice' ? [item.text] : []))
      expect(notices).toContain('服务商不再提供上次用的模型 gw-small，这次改用它的默认模型 GW Big')
    })

    it('validates and resumes a legacy 1M provider selection with its effort', async () => {
      const model = 'claude-opus-5-5[1M]'
      const saved = await providers.save(gateway({ models: [
        { id: 'gw-big', label: 'GW Big', contextWindow: null, maxOutput: null, efforts: [] },
        { id: 'claude-opus-5-5', label: null, contextWindow: 1_000_000, maxOutput: null, efforts: ['high'] }
      ], smallModel: 'gw-big' }))
      await expect(service.validateStartOptions('claude', { model, effort: 'high' }, saved.id)).resolves.toBeUndefined()
      const created = await service.create('claude', [root], undefined, { modelProvider: saved.id })
      await service.stop(created.id)
      store.setChatOptions(created.id, { claude: { model, effort: 'high' } })
      await service.continue(created.id)
      expect(lastSpawn().args).toEqual(expect.arrayContaining(['--model', 'claude-opus-5-5[1m]', '--effort', 'high']))
      expect(service.chatPage(created.id).items.some((item) => item.kind === 'notice' && item.text.includes('服务商不再提供上次用的模型'))).toBe(false)
    })

    it('refuses a provider that does not serve the agent, and offers each agent the provider\'s models', async () => {
      const { id: providerId } = await providers.save(gateway())
      await expect(service.create('codex', [root], undefined, { modelProvider: providerId })).rejects.toMatchObject({ reason: 'model-provider-agent-unsupported' })
      await expect(service.create('claude', [root], undefined, { modelProvider: 'nobody' })).rejects.toMatchObject({ reason: 'model-provider-unavailable' })
      expect((await service.chatCatalog('claude', providerId))?.models.map((model) => [model.id, model.isDefault])).toEqual([['gw-big', true], ['gw-small', false]])
      expect(await service.chatCatalog('codex', providerId)).toBeNull()
      await expect(service.create('claude', [root], undefined, { modelProvider: providerId, model: 'sonnet' })).rejects.toMatchObject({ reason: 'chat-option-invalid' })
    })

    it('forks onto the same provider, taking the session over only on its route', async () => {
      const { id: providerId } = await providers.save(gateway())
      const source = await service.create('claude', [], undefined, { modelProvider: providerId })
      await service.send(source.id, 'first')
      await settle()
      const stage = service.stages(source.id).at(-1)!
      const reply = service.chatPage(source.id).items.find((item) => item.kind === 'assistant')!
      const fork = await service.fork(source.id, stage.id, reply.id)
      expect(fork).toMatchObject({ modelProvider: providerId, route: { reason: 'served' } })
      expect(lastSpawn().args).toEqual(expect.arrayContaining(['--resume', stage.providerSessionId, '--fork-session']))
      expect(lastSpawn().env).toMatchObject({ ANTHROPIC_AUTH_TOKEN: KEY })
      expect(service.stages(fork.id).every((each) => each.route?.providerId === providerId)).toBe(true)
    })

    it('says an edit that forks starts from a handoff once the session ran on another route', async () => {
      const saved = await providers.save(gateway())
      const source = await service.create('claude', [root], undefined, { modelProvider: saved.id })
      await service.send(source.id, 'first')
      await settle()
      await service.send(source.id, 'second')
      await settle()
      await service.stop(source.id)
      await providers.save(gateway({ id: saved.id, apiKey: 'sk-gateway-moved', anthropic: { baseUrl: 'http://127.0.0.1:4001', auth: 'auth_token', env: {} } }))
      await service.continue(source.id)
      const second = service.chatPage(source.id).items.find((item) => item.kind === 'user' && item.text === 'second')!
      expect(await service.rewindCheck(source.id, second.stageId, second.id)).toMatchObject({ inPlace: false, forkHandoff: true })
      const fork = await service.fork(source.id, second.stageId, second.id)
      expect(lastSpawn().args).not.toContain('--resume')
      expect(handoffFile(service.get(fork.id).sessionId!)).toContain('first')
    })
  })

  describe('forking at a message', () => {
    const userTexts = (id: string) => service.chatPage(id).items.flatMap((item) => (item.kind === 'user' ? [item.text] : []))
    const stageOf = (id: string) => service.stages(id).at(-1)!

    async function twoTurns() {
      const source = await service.create('claude', [])
      await service.send(source.id, 'first')
      await settle()
      await service.send(source.id, 'second')
      await settle()
      return source
    }

    it("forks through an agent's reply: the chat to there, the session from there, the same folder", async () => {
      const source = await twoTurns()
      const stage = stageOf(source.id)
      const reply = service.chatPage(source.id).items.find((item) => item.kind === 'assistant' && item.text === 'echo: first')!
      const fork = await service.fork(source.id, stage.id, reply.id)
      expect(fork).toMatchObject({ agent: 'claude', forkedFromId: source.id, title: `${service.get(source.id).title} · 分支`, titleLocked: true, workspacePath: source.workspacePath })
      expect(fork.projectPaths).toEqual(source.projectPaths)
      const spawn = daemon.spawns.at(-1)!
      expect(spawn.cwd).toBe(source.workspacePath)
      expect(spawn.args).toEqual(expect.arrayContaining(['--resume', stage.providerSessionId, '--resume-session-at', 'uuid-first', '--fork-session']))
      expect(spawn.args).not.toContain('--session-id')
      // The copied chat ends with the first turn; the second never happened here.
      expect(userTexts(fork.id)).toEqual(['first'])
      expect(service.chatPage(fork.id).items.filter((item) => item.kind === 'turn')).toHaveLength(1)
      expect(store.messages(fork.id).map((message) => message.text)).toEqual(['first', 'echo: first'])
      expect(service.stages(fork.id)).toHaveLength(2)
      expect(service.stages(fork.id)[0]?.endedAt).not.toBeNull()
      // The source goes on untouched.
      expect(userTexts(source.id)).toEqual(['first', 'second'])
      expect(service.get(source.id).sessionId).not.toBeNull()
    })

    it('forks before a user message, leaving that message for the user to send', async () => {
      const source = await twoTurns()
      const stage = stageOf(source.id)
      const second = service.chatPage(source.id).items.find((item) => item.kind === 'user' && item.text === 'second')!
      const fork = await service.fork(source.id, stage.id, second.id)
      await settle()
      expect(daemon.spawns.at(-1)!.args).toEqual(expect.arrayContaining(['--resume-session-at', 'uuid-first', '--fork-session']))
      expect(userTexts(fork.id)).toEqual(['first'])
      expect(service.chatPage(fork.id).items.filter((item) => item.kind === 'assistant').map((item) => item.text)).toEqual(['echo: first'])
      expect(store.messages(fork.id).map((message) => message.text)).toEqual(['first', 'echo: first'])
      expect(service.get(fork.id).chat?.turn).toBe('idle')
    })

    it('forks before the first message afresh, with nothing to resume', async () => {
      const source = await twoTurns()
      const stage = stageOf(source.id)
      const first = service.chatPage(source.id).items.find((item) => item.kind === 'user' && item.text === 'first')!
      const fork = await service.fork(source.id, stage.id, first.id)
      await settle()
      const args = daemon.spawns.at(-1)!.args
      expect(args).toContain('--session-id')
      expect(args).not.toContain('--resume')
      expect(userTexts(fork.id)).toEqual([])
      expect(JSON.stringify(daemon.written(service.get(fork.id).sessionId ?? ''))).not.toContain('移交文件')
    })

    it('edits a message where it is: the chat from it taken back, the session from the turn before, the files put back', async () => {
      const source = await twoTurns()
      const stage = stageOf(source.id)
      const second = service.chatPage(source.id).items.find((item) => item.kind === 'user' && item.text === 'second')!
      expect(await service.rewindCheck(source.id, stage.id, second.id)).toEqual({ inPlace: true, reason: null, files: true, preview: { canRewind: true, files: ['/work/a.txt'], insertions: 1, deletions: 1, error: null } })
      const checkpoint = daemon.written(stage.sessionId!).map((frame) => Reflect.get(Object(frame), 'uuid')).filter(Boolean)[1]
      const result = await service.rewind(source.id, stage.id, second.id, 'second, better', [], undefined, true)
      await settle()
      expect(result.files).toMatchObject({ canRewind: true, files: ['/work/a.txt'] })
      expect(daemon.spawns.at(-1)!.args).toEqual(expect.arrayContaining(['--resume', stage.providerSessionId, '--resume-session-at', 'uuid-first', '--fork-session']))
      const resumed = service.get(source.id).sessionId!
      expect(daemon.written(resumed)).toEqual(expect.arrayContaining([expect.objectContaining({ request: { subtype: 'rewind_files', user_message_id: checkpoint } })]))
      // The same conversation: what followed the message is gone from it, the edit in its place.
      expect(userTexts(source.id)).toEqual(['first', 'second, better'])
      expect(service.chatPage(source.id).items.filter((item) => item.kind === 'assistant').map((item) => item.text)).toEqual(['echo: first', 'echo: second, better'])
      expect(service.stages(source.id)[0]).toMatchObject({ id: stage.id, rewoundAt: second.at })
      expect(store.messages(source.id).map((message) => message.text)).toEqual(['first', 'echo: first', 'second, better', 'echo: second, better'])
      expect(service.chatPage(source.id).items.some((item) => item.kind === 'notice' && item.text === '已撤回 1 个文件的改动')).toBe(true)
      // A fork of it later leaves the taken-back turn behind too.
      const reply = service.chatPage(source.id).items.find((item) => item.kind === 'assistant' && item.text === 'echo: second, better')!
      const fork = await service.fork(source.id, stageOf(source.id).id, reply.id)
      expect(userTexts(fork.id)).toEqual(['first', 'second, better'])
    })

    it('edits the first message afresh, and only forks where the message is not in the latest stage or the agent cannot', async () => {
      const source = await twoTurns()
      const stage = stageOf(source.id)
      const first = service.chatPage(source.id).items.find((item) => item.kind === 'user' && item.text === 'first')!
      await service.rewind(source.id, stage.id, first.id, 'first, better')
      await settle()
      expect(daemon.spawns.at(-1)!.args).toContain('--session-id')
      expect(userTexts(source.id)).toEqual(['first, better'])
      const edited = service.chatPage(source.id).items.find((item) => item.kind === 'user' && item.text === 'first, better')!
      expect(await service.rewindCheck(source.id, stage.id, first.id).catch((error: unknown) => error)).toMatchObject({ reason: 'chat-item-not-found' })
      expect(await service.rewindCheck(source.id, stageOf(source.id).id, edited.id)).toMatchObject({ inPlace: true })
      await service.stop(source.id)
      await service.continue(source.id)
      expect(await service.rewindCheck(source.id, edited.stageId, edited.id)).toMatchObject({ inPlace: false, reason: '只能在原处编辑最近这段对话里的消息' })
      await expect(service.rewind(source.id, edited.stageId, edited.id, 'again')).rejects.toMatchObject({ reason: 'rewind-unsupported' })
      const reply = service.chatPage(source.id).items.find((item) => item.kind === 'assistant')!
      await expect(service.rewindCheck(source.id, reply.stageId, reply.id)).rejects.toMatchObject({ reason: 'invalid-params' })
    })

    it('says an edit that forks goes on from the session where the agent can, and not before the first message', async () => {
      const source = await twoTurns()
      await service.stop(source.id)
      await service.continue(source.id)
      const items = service.chatPage(source.id).items
      const first = items.find((item) => item.kind === 'user' && item.text === 'first')!
      const second = items.find((item) => item.kind === 'user' && item.text === 'second')!
      expect(await service.rewindCheck(source.id, second.stageId, second.id)).toMatchObject({ inPlace: false, reason: '只能在原处编辑最近这段对话里的消息', forkHandoff: false })
      expect(await service.rewindCheck(source.id, first.stageId, first.id)).toMatchObject({ inPlace: false, forkHandoff: false })
      const fork = await service.fork(source.id, second.stageId, second.id)
      expect(daemon.spawns.at(-1)!.args).toEqual(expect.arrayContaining(['--resume-session-at', 'uuid-first', '--fork-session']))
      expect(JSON.stringify(daemon.written(service.get(fork.id).sessionId ?? ''))).not.toContain('移交文件')
    })

    it("keeps a saved agent's whole profile, read-only workspace and reference folders on every fork", async () => {
      const profile = AgentProfile.parse({
        id: randomUUID(), name: 'Reviewer', agent: 'claude', capability: 'readOnly', instructions: 'Review only, never edit.',
        callableProfiles: [randomUUID()], callableSquads: [randomUUID()], archivedAt: null, createdAt: 1, updatedAt: 1
      })
      const referencePaths = [path.join(root, 'docs')]
      const source = await service.create('claude', [], undefined, { profile, readOnly: true, referencePaths })
      await service.send(source.id, 'first')
      await settle()
      await service.send(source.id, 'second')
      await settle()
      const kept = (id: string) => expect(service.get(id)).toMatchObject({ profile, workspaceReadOnly: true, referencePaths, parentConversationId: null })
      const replyIn = (id: string) => service.chatPage(id).items.find((item) => item.kind === 'assistant' && item.text === 'echo: first')!
      // Forked at a reply, and that fork forked again.
      const fork = await service.fork(source.id, stageOf(source.id).id, replyIn(source.id).id)
      kept(fork.id)
      const again = await service.fork(fork.id, replyIn(fork.id).stageId, replyIn(fork.id).id)
      kept(again.id)
      // An edit that cannot be made in place forks before the message instead.
      await service.stop(source.id)
      await service.continue(source.id)
      const second = service.chatPage(source.id).items.find((item) => item.kind === 'user' && item.text === 'second')!
      expect(await service.rewindCheck(source.id, second.stageId, second.id)).toMatchObject({ inPlace: false })
      const edited = await service.fork(source.id, second.stageId, second.id)
      kept(edited.id)
    })

    it('says which conversation a fork was made from before the fork\'s agent starts', async () => {
      const told: { id: string; sourceId: string; spawns: number }[] = []
      service = serve((event) => { if (event.type === 'forked') told.push({ id: event.id, sourceId: event.sourceId, spawns: daemon.spawns.length }) })
      const source = await twoTurns()
      const spawns = daemon.spawns.length
      const reply = service.chatPage(source.id).items.find((item) => item.kind === 'assistant' && item.text === 'echo: first')!
      const fork = await service.fork(source.id, stageOf(source.id).id, reply.id)
      expect(told).toEqual([{ id: fork.id, sourceId: source.id, spawns }])
      expect(daemon.spawns.length).toBe(spawns + 1)
    })

    it('refuses a turn still going, a message it cannot find, and a task\'s conversation', async () => {
      const source = await service.create('claude', [])
      const stage = stageOf(source.id)
      daemon.reply = () => {}
      await service.send(source.id, 'slow')
      await settle()
      const slow = service.chatPage(source.id).items.find((item) => item.kind === 'user' && item.text === 'slow')!
      await expect(service.fork(source.id, stage.id, 'c:nothing:0')).rejects.toMatchObject({ reason: 'chat-item-not-found' })
      await expect(service.fork(source.id, randomUUID(), slow.id)).rejects.toMatchObject({ reason: 'stage-not-found' })
      // The user message itself can be forked before; nothing after it can.
      const fork = await service.fork(source.id, stage.id, slow.id)
      expect(userTexts(fork.id)).toEqual([])
      const task = store.create('claude', root, [root], randomUUID(), {}, { id: 'task-1', title: 'Dark mode' })
      await expect(service.fork(task.id, stage.id, slow.id)).rejects.toMatchObject({ reason: 'task-conversation' })
    })
  })

  it('rejects read-only conversations on agents without read-only support before persisting or spawning', async () => {
    const legacy = AgentProfile.parse({ id: randomUUID(), name: 'Legacy reader', agent: 'gemini', capability: 'readOnly', archivedAt: null, createdAt: 0, updatedAt: 0 })
    await expect(service.create('gemini', [], false, { profile: legacy })).rejects.toMatchObject({ reason: 'agent-read-only-unsupported' })
    await expect(service.create('kimi', [], false, { readOnly: true })).rejects.toMatchObject({ reason: 'agent-read-only-unsupported' })
    expect(service.list()).toEqual([])
    expect(daemon.spawns).toEqual([])
  })

  it('starts whoever runs as an agent without the CLI\'s own memory, and leaves it to the user\'s own conversations', async () => {
    const memoryOff = (index: number) => {
      const { args } = daemon.spawns[index]!
      return args.includes('--settings') ? JSON.parse(args[args.indexOf('--settings') + 1] ?? '{}') : null
    }
    const off = { autoMemoryEnabled: false, env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } }
    const profile = AgentProfile.parse({ id: randomUUID(), name: 'Reviewer', agent: 'claude', archivedAt: null, createdAt: 1, updatedAt: 1 })
    // The user's own: a plain conversation and a task's chat.
    const plain = await service.create('claude', [root])
    await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: false, session: 'new' })
    expect(memoryOff(0)).toBeNull()
    expect(memoryOff(1)).toBeNull()
    // A conversation with a saved agent, and one delegated to it.
    await service.create('claude', [root], false, { profile })
    await service.create('claude', [root], false, { profile, parentId: plain.id, callId: randomUUID(), readOnly: true })
    // A squad member with no profile of its own.
    await service.create('claude', [root], false, {}, null, randomUUID(), null, { runId: randomUUID(), readOnly: false })
    // Someone asking from a chat platform.
    service.setChannelTools({ mcp: () => ({ command: 'node', args: ['mcp.mjs'] }), tools: () => ['project_read'] })
    await service.create('claude', [], undefined, { profile, channel: { channelId: randomUUID(), platform: 'slack', asker: 'U1', place: 'C1' } })
    expect(daemon.spawns).toHaveLength(6)
    expect(daemon.clean.has(5)).toBe(true)
    for (const index of [2, 3, 4, 5]) expect(memoryOff(index), String(index)).toEqual(off)
    // Codex takes it as config overrides.
    await codexOpens(service.create('codex', []))
    expect(daemon.spawns[6]!.args.join(' ')).not.toContain('memories')
    await codexOpens(service.create('codex', [], false, { profile: { ...profile, agent: 'codex' } }), 'thread-2')
    expect(daemon.spawns[7]!.args).toEqual(expect.arrayContaining(['features.memories=false', 'memories.generate_memories=false', 'memories.use_memories=false']))
    // A task's chat once the task is a squad's: its leader, planning and then leading, with no
    // agent of its own and no run named on the conversation.
    service.setSquadLeader((conversation) => conversation.taskId === task.id)
    const planning = await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: true, session: 'new' })
    expect(planning).toMatchObject({ planOnly: true, profile: null })
    expect(memoryOff(8)).toEqual(off)
    const leading = await service.startForTask(task, { cwd: root, extraDirs: [], planOnly: false, session: 'new', workspaceReadOnly: true })
    expect(leading.squadRunId ?? null).toBeNull()
    expect(memoryOff(9)).toEqual(off)
    expect(daemon.spawns).toHaveLength(10)
  })

})
