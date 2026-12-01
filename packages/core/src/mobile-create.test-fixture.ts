import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PROTOCOL_VERSION, type ChatItem, type RpcParams } from '@antumi/protocol'
import type { MobileConnection } from '@antumi/protocol/mobile'
import { vi } from 'vitest'
import { pngBytes } from './image-fixtures'
import { WebSocket } from 'ws'
import { AttachmentStore } from './attachment-store'
import { ConversationService } from './conversation-service'
import { ConversationStore } from './conversation-store'
import { CredentialStore } from './credential-store'
import { fakeChatDaemon } from './fake-chat-agent'
import { GitFavoriteStore } from './git-favorite-store'
import { MobileService } from './mobile-service'
import { MobileStore } from './mobile-store'
import { ModelProviderStore } from './model-providers'
import { ProjectRegistry } from './project-registry'
import { createRpcHandlers } from './rpc-handlers'
import { startRpcServer } from './rpc-server'
import { SourceService } from './source-service'
import { TaskService } from './task-service'
import { TaskStore } from './task-store'
import { WorktreeService } from './worktree-service'

export function mobileCreateFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'antumi-phone-create-'))
  const project = path.join(root, 'project')
  const worktreesRoot = path.join(root, 'worktrees')
  const registered = [project]
  const database = path.join(root, 'antumi.db')
  const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args], { encoding: 'utf8' })
  mkdirSync(project)
  git('init', '-q', '-b', 'main')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'fixture')

  const daemon = fakeChatDaemon()
  const request = daemon.request
  vi.spyOn(daemon, 'request').mockImplementation(async (method, params) => {
    const result = await request(method, params)
    if (method === 'write' && 'sessionId' in params && typeof params.sessionId === 'string' && 'data' in params) {
      const { sessionId } = params
      if (String(params.data).includes('"method":"initialize"')) {
        queueMicrotask(() => daemon.emit(sessionId, { id: 'antumi-init', result: {} }))
      } else if (String(params.data).includes('"method":"thread/start"') || String(params.data).includes('"method":"thread/resume"')) {
        queueMicrotask(() => daemon.emit(sessionId, { id: 'antumi-thread', result: { thread: { id: sessionId } } }))
      }
    }
    return result
  })

  async function serve() {
    const tasks = new TaskStore(database)
    const store = new ConversationStore(database)
    const projects = new ProjectRegistry(database)
    const favorites = new GitFavoriteStore(database)
    const devices = new MobileStore(database)
    devices.add({ id: 'phone', publicKey: 'fixture', access: 'operate', name: 'Phone', platform: 'android', pairedAt: 1 })
    devices.add({ id: 'viewer', publicKey: 'viewer', access: 'view', name: 'Viewer', platform: 'android', pairedAt: 2 })
    devices.add({ id: 'other-phone', publicKey: 'other-phone', access: 'operate', name: 'Other phone', platform: 'android', pairedAt: 3 })
    projects.remember(registered)
    mkdirSync(path.join(root, 'attachments'), { recursive: true })
    const attachments = new AttachmentStore(path.join(root, 'attachments'))
    const conversations = new ConversationService(store, daemon, path.join(root, 'sessions'), () => {}, projects, attachments, null, worktreesRoot)
    daemon.deliver = (event) => {
      if (event.event === 'data') conversations.handleData(event)
      else if (event.event === 'exit') conversations.handleExit(event.sessionId, event.exitCode)
    }
    await conversations.reconcile((await daemon.request('list', {})).sessions)
    const taskService = new TaskService(tasks, projects, worktreesRoot, () => {}, attachments)
    const worktrees = new WorktreeService(worktreesRoot, taskService, () => {})
    const sources = new SourceService([], undefined!, undefined!, undefined!, taskService, tasks, attachments, undefined!)
    const mobile = new MobileService(devices, { dir: path.join(root, 'mobile'), connections: () => [], changed() {} })
    const limits = { mark: () => 0, cancelFor() {}, decorate: (items: ChatItem[]) => items } as never
    const usage = { list: () => [] } as never
    const providers = new ModelProviderStore(path.join(root, 'providers.json'), new CredentialStore(path.join(root, 'credentials.json')))
    const handlers = createRpcHandlers(taskService, conversations, projects, favorites,
      daemon, usage, sources, { store: attachments, uploads: undefined! }, undefined!, worktrees,
      undefined!, undefined!, undefined!, limits, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!,
      undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, providers, undefined!, undefined!,
      undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!,
      mobile)
    const links: MobileConnection[] = []
    const requests: { method: string; params: unknown }[] = []
    const server = await startRpcServer({ port: 0, token: 'fixture', handlers })
    return {
      list: () => store.list(),
      requests,
      pauseSends(guard: () => Promise<void>) { conversations.setGitGuard(guard) },
      image: () => attachments.put(pngBytes(2, 2)),
      stopChat: (id: string) => conversations.stop(id),
      worktrees: () => git('worktree', 'list', '--porcelain').match(/^worktree .+/gm) ?? [],
      async stop() {
        links.forEach((link) => link.close())
        await Promise.all(links.map((link) => link.closed))
        await server.close()
        await vi.waitFor(() => { if (server.connections.size) throw new Error('connections still closing') })
        mobile.stop()
        devices.close()
        favorites.close()
        projects.close()
        store.close()
        tasks.close()
      },
      async open(fault?: { sent: (params: RpcParams<'conversations.create'>) => void; dropped: (id: string) => void } | { method: string; dropped: () => void; before?: (params: RpcParams<'conversations.send'>) => void; hold?: Promise<void> }, desktop = false, deviceId = 'phone'): Promise<MobileConnection> {
        const url = 'ws://127.0.0.1:' + server.port + '/?token=fixture'
        const socket = new WebSocket(url)
        await once(socket, 'open')
        let createReply: number | undefined
        const { createRpcClient } = await import('@antumi/protocol')
        const rpc = createRpcClient((frame) => {
          const request = JSON.parse(frame)
          if (fault && 'method' in fault && fault.method === request.method && fault.before) {
            fault.before(request.params)
            fault.dropped()
            socket.terminate()
            return
          }
          requests.push({ method: request.method, params: request.params })
          if (fault && request.method === ('method' in fault ? fault.method : 'conversations.create')) {
            createReply = request.id
            if ('sent' in fault) fault.sent(request.params)
          }
          socket.send(frame)
        })
        socket.on('message', (frame) => {
          const reply = JSON.parse(frame.toString())
          if (fault && createReply !== undefined && reply.id === createReply && ('method' in fault || reply.result?.id)) {
            if ('method' in fault) fault.dropped()
            else fault.dropped(reply.result.id)
            if ('method' in fault && fault.hold) void fault.hold.then(() => socket.terminate())
            else socket.terminate()
          } else {
            rpc.receive(frame.toString())
          }
        })
        const closed = once(socket, 'close').then(() => {
          rpc.failAll(new Error('connection closed'))
          return 'closed'
        })
        const hello = await rpc.call('system.hello', { protocolVersion: PROTOCOL_VERSION, ...(desktop ? {} : { client: { kind: 'mobile', deviceId } }) })
        const link: MobileConnection = { ...rpc, url, closed, close: () => socket.close(),
          welcome: { type: 'welcome', computer: 'Fixture', deviceId, access: deviceId === 'viewer' ? 'view' : 'operate', features: hello.features ?? [], serverVersion: hello.serverVersion } }
        links.push(link)
        return link
      }
    }
  }

  return {
    project: realpathSync(project), serve,
    projectAlias() {
      const alias = path.join(root, 'project-alias')
      symlinkSync(project, alias, process.platform === 'win32' ? 'junction' : 'dir')
      registered.push(alias)
      return alias
    },
    anotherProject() {
      const other = path.join(root, 'another-project')
      mkdirSync(other)
      registered.push(other)
      return other
    },
    emit: daemon.emit,
    steerWrites: () => daemon.writes.filter(({ frame }) => JSON.stringify(frame).includes('"method":"turn/steer"')),
    promptWrites: () => daemon.writes.filter(({ frame }) => JSON.stringify(frame).includes('"method":"turn/start"')),
    cleanup: () => rmSync(root, { force: true, recursive: true })
  }
}
