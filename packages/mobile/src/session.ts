import { AppState, Platform } from 'react-native'
import * as Application from 'expo-application'
import * as Device from 'expo-device'
import { randomUUID } from 'expo-crypto'
import { create } from 'zustand'
import {
  ATTACHMENT_CHUNK_BYTES,
  AgentKind,
  ChatItem,
  Conversation,
  MAX_CHAT_IMAGES,
  RPC_ERROR,
  RpcError,
  USAGE_WINDOW_KINDS,
  appendChatText,
  conversationAlert,
  conversationAsking,
  conversationWaiting,
  base64Url,
  chatReferencesIn,
  decodePairingCode,
  mergeChatItems,
  prependChatItems,
  replaceChatStage,
  type ChatCatalog,
  type ChatDecision,
  type ChatOption,
  type ChatQueued,
  type AgentUsage,
  type ChatPermissionMode,
  type MentionRange,
  type ScopedProjectFileMatch,
  type MobileAccess,
  type MobileHello,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
  type Task,
  type ModelProvider,
  AGENT_KINDS, agentReadiness
} from '@antumi/protocol'
import { connectMobile, MobileConnectError, type MobileConnection, type MobileWelcome, type NoiseKeyPair } from '@antumi/protocol/mobile'
import { t } from './i18n'
import { editDraftText, fileVerificationIssue, firstMessageDraft, hasMovedDraftFiles, hasOutOfScopeDraftFiles, pickedDraftFiles, placeDraftFile, supportsFileVerification, verifyDraftFiles, type DraftReference, type DraftSelection, type FileMentionScope } from './file-mentions'
import { requestModelCatalog } from './model-catalog'
import { androidNotices, backgroundService, scheduleLink } from './android-connection'
import { LiveListUpdates, routeNotification, samePairing, type ConversationNoticeTarget, type NotificationTarget } from './conversation-notifications'
import { push, reset, useNavigation, type Route } from './navigation'
import { reconcileDeliveries, type ChatDelivery } from './chat-deliveries'
import { requestFailure as failure } from './request-failure'
import { conversationOnScreen, forgetPush, onPushChanged, pushOwnsAlert, stopPush, syncPush } from './push'
import { clearFirstFollowups, clearPendingCreation, dropCache, loadComputers, loadFirstFollowups, loadPendingCreation, loadSettings, saveFirstFollowup, savePendingCreation, phoneKey, readCache, saveComputers, saveSettings, writeCache, type Computer, type NewConversationOptions, type PendingNewConversation, type Settings } from './storage'

// The phone's one link to a computer at a time, and what it holds of it. After every connect it
// reads everything again rather than catching up (docs/MOBILE.md, 断线恢复与冲突).

export type LinkStatus = 'idle' | 'connecting' | 'online' | 'offline' | 'disconnected' | 'revoked'
export type ChatView = { items: ChatItem[]; before: string | null; truncated: boolean }
// Images in a draft are already uploaded, so they belong to the computer they went to.
export type DraftImage = { id: string; width: number; height: number }
export type Draft = { text: string; images: DraftImage[]; references?: DraftReference[] }
export const NEW_CONVERSATION_DRAFT = 'new-conversation'
export const EMPTY_DRAFT: Draft = { text: '', images: [] }

type State = {
  ready: boolean
  locked: boolean
  settings: Settings
  computers: Computer[]
  current: string | null
  status: LinkStatus
  backgroundState: 'stopped' | 'starting' | 'running' | 'failed'
  welcome: MobileWelcome | null
  conversations: Record<string, Conversation>
  tasks: Record<string, Task>
  chats: Record<string, ChatView>
  // Each agent's usage limits on this computer; null until it says, or when it cannot.
  providers: ModelProvider[]
  usage: AgentUsage[] | null
  // What the user wrote in a chat and has not sent, by conversation.
  drafts: Record<string, Draft>
  savedFollowups: ReadonlySet<string>
  newProjectPaths: string[] | null
  pendingNewConversation: PendingNewConversation | null
  deliveries: Record<string, ChatDelivery[]>
  // A short message for the user, shown once.
  notice: string | null
}

export const useSession = create<State>()(() => ({
  ready: false,
  locked: false,
  settings: { lock: false, backgroundConnection: false, conversationAlerts: false },
  computers: [],
  current: null,
  status: 'idle',
  backgroundState: 'stopped',
  welcome: null,
  conversations: {},
  tasks: {},
  chats: {},
  providers: [],
  usage: null,
  drafts: {},
  savedFollowups: new Set(),
  newProjectPaths: null,
  pendingNewConversation: null,
  deliveries: {},
  notice: null
}))

const PAGE_LIMIT = 200
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000]

let key: NoiseKeyPair | null = null
let connection: MobileConnection | null = null
let handshake: AbortController | null = null
let pairing: { computer: string; cancel: () => void } | null = null
let cancelRetry: (() => void) | undefined
let cancelProbe: (() => void) | undefined
let probing: MobileConnection | null = null
let service: { owner: number; computer: string; cancelStart: () => void } | null = null
let serviceOwner = 0
let generation = 0
let attempt = 0
let cacheTimer: ReturnType<typeof setTimeout> | null = null
let backgroundAt: number | null = null
const watched = new Set<string>()
const opened: string[] = []
let computerWrites = Promise.resolve()
let settingWrites = Promise.resolve()
let conversationUpdates = new LiveListUpdates<Conversation>()
let taskUpdates = new LiveListUpdates<Task>()
type TaskNotice = { target: ConversationNoticeTarget; alert: 'finished' | 'finishedAsking'; title: string }
const taskNotices = new Map<string, TaskNotice[]>()
let refreshId = 0
let routeTarget: NotificationTarget | null = null
let pushRevocation = 0
let resolvingTarget: NotificationTarget | null = null
const forgetting = new Set<string>()

function hello(): MobileHello {
  return {
    name: Device.deviceName ?? Device.modelName ?? 'Phone',
    platform: Platform.OS === 'android' ? 'android' : Platform.OS === 'ios' ? 'ios' : 'other',
    app: Application.nativeApplicationVersion ?? ''
  }
}

// The hosts first, which win when near; a bridge, which reaches the computer from anywhere, after.
function urls(computer: Pick<Computer, 'hosts' | 'port' | 'bridges'>): string[] {
  return [...computer.hosts.map((host) => `ws://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${computer.port}/`), ...computer.bridges]
}

export function computerOf(state: State = useSession.getState()): Computer | null {
  return state.computers.find((computer) => computer.key === state.current) ?? null
}

// What the computer lets this phone do: as this link was told, or as last saved while offline.
function access(): MobileAccess | null {
  const state = useSession.getState()
  return state.welcome?.access ?? computerOf(state)?.access ?? null
}

export function canOperate(): boolean {
  return access() === 'operate'
}

export function viewsOnly(): boolean {
  return access() === 'view'
}

function say(text: string): void {
  useSession.setState({ notice: text })
}

async function updateComputers(change: (computers: Computer[]) => Computer[]): Promise<void> {
  const computers = change(useSession.getState().computers)
  useSession.setState({ computers })
  computerWrites = computerWrites.catch(() => {}).then(() => saveComputers(computers))
  await computerWrites
}

export async function boot(): Promise<void> {
  key = await phoneKey()
  const [computers, settings] = await Promise.all([loadComputers(), loadSettings()])
  useSession.setState({ computers, settings, locked: settings.lock, ready: true })
  backgroundService.listen(({ type, owner }) => {
    if (service?.owner !== owner || service.computer !== useSession.getState().current) return
    if (type === 'started') {
      service.cancelStart()
      useSession.setState({ backgroundState: 'running' })
      resumeLink()
    } else if (type === 'network') {
      if (useSession.getState().backgroundState === 'running') resumeLink()
    } else {
      stopBackground(type === 'failed' ? 'failed' : 'stopped')
      if (!foreground()) suspendLink()
    }
  })
  AppState.addEventListener('change', (state) => {
    if (state === 'active') {
      if (backgroundAt !== null && useSession.getState().settings.lock && Date.now() - backgroundAt > 60_000) useSession.setState({ locked: true })
      backgroundAt = null
      startBackgroundConnection()
      resumeLink()
    } else {
      backgroundAt ??= Date.now()
      if (Platform.OS === 'android' && !mayConnect()) suspendLink()
    }
  })
  const first = computers[0]
  if (!first) return
  if (first.paused) {
    useSession.setState({ current: first.key, status: first.paused })
    if (first.paused === 'disconnected') await showCached(first.key, generation)
  } else if (mayConnect()) {
    void connectComputer(first, false)
  } else {
    useSession.setState({ current: first.key })
    await showCached(first.key, generation)
  }
}

// Connects to a paired computer unless already on it; false when it is not paired here.
export function openComputer(computerKey: string): boolean {
  const { computers, current, status } = useSession.getState()
  if (forgetting.has(computerKey) || !computers.some((computer) => computer.key === computerKey)) return false
  if (computerKey !== current || status === 'offline' || status === 'idle') void connect(computerKey)
  return true
}

export function unlock(): void {
  useSession.setState({ locked: false })
}

export async function setConversationAlerts(enabled: boolean): Promise<void> {
  if (!enabled) clearConversationNotices()
  await updateSettings({ conversationAlerts: enabled }).catch(() => say(t('settingsSaveFailed')))
}

function clearConversationNotices(computer?: string, conversation?: string): void {
  for (const [taskId, notices] of taskNotices) {
    const remaining = notices.filter(({ target }) => (computer && target.computer !== computer) || (conversation && target.conversation !== conversation))
    if (remaining.length) taskNotices.set(taskId, remaining)
    else taskNotices.delete(taskId)
  }
  if ((!computer || routeTarget?.computer === computer) && (!conversation || routeTarget?.conversation === conversation)) routeTarget = null
  androidNotices.clear(computer, conversation)
}

function noticeEnabled(target: NotificationTarget): boolean {
  return (target.task !== undefined && target.pushed) || useSession.getState().settings.conversationAlerts
}

export function startNotificationRouting(): () => void {
  if (!androidNotices.available) return () => {}
  const readTap = async () => {
    const revocation = pushRevocation
    const target = await androidNotices.take().catch(() => null)
    const { computers } = useSession.getState()
    if (target && (target.task === undefined || !target.pushed || revocation === pushRevocation)
      && noticeEnabled(target) && !forgetting.has(target.computer)
      && samePairing(target, computers.find((computer) => computer.key === target.computer))) routeTarget = target
    void openNotification()
  }
  const tapped = androidNotices.listen(() => void readTap())
  const resumed = AppState.addEventListener('change', (state) => { if (state === 'active') void readTap() })
  const stateChanged = useSession.subscribe((state, before) => {
    if (state.locked !== before.locked || state.status !== before.status || state.current !== before.current) queueMicrotask(() => void openNotification())
  })
  void readTap()
  return () => { tapped?.remove(); resumed.remove(); stateChanged() }
}

async function openNotification(): Promise<void> {
  const target = routeTarget
  if (!target || resolvingTarget === target) return
  const paired = () => useSession.getState().computers.find((computer) => computer.key === target.computer)
  const eligible = () => {
    const state = useSession.getState()
    if (routeTarget !== target || !noticeEnabled(target) || !samePairing(target, paired())) return 'drop'
    if (!state.ready || state.locked || !foreground() || state.current !== target.computer || state.status !== 'online' || !connection) return 'wait'
    return 'ready'
  }
  const computer = paired()
  const state = useSession.getState()
  if (computer && samePairing(target, computer) && noticeEnabled(target) && state.ready && !state.locked && foreground() && state.current !== computer.key && !handshake) {
    void connectComputer(computer, false)
    return
  }
  const link = connection
  let found: Conversation | undefined
  let task: Task | undefined
  resolvingTarget = target
  try {
    const result = await routeNotification(target, eligible, async (destination) => {
      if (!link) return false
      if (destination.task !== undefined) {
        const before = taskUpdates.get(destination.task)
        const list = await link.call('tasks.list', {})
        const current = taskUpdates.get(destination.task)
        if (!taskUpdates.isDeleted(destination.task)) {
          task = current !== before ? current : list.find((item) => item.id === destination.task)
        }
        return Boolean(task)
      }
      found = await link.call('conversations.get', { id: destination.conversation })
      return found.id === destination.conversation && found.archivedAt == null && !found.channel
    })
    if (routeTarget !== target || link !== connection || result === 'wait') return
    routeTarget = null
    if (result === 'ready' && task) {
      const delivered = task
      useSession.setState((s) => ({ tasks: { ...s.tasks, [delivered.id]: delivered } }))
      reset({ name: 'tasks' })
      push({ name: 'task', id: delivered.id })
    } else if (result === 'ready' && found) {
      const conversation = found
      useSession.setState((s) => s.conversations[conversation.id] ? {} : { conversations: { ...s.conversations, [conversation.id]: conversation } })
      reset({ name: 'conversations' })
      push({ name: 'chat', id: conversation.id })
    }
  } catch (error) {
    if (routeTarget === target && link === connection) {
      routeTarget = null
      say(error instanceof RpcError && error.reason === 'conversation-not-found' ? t('noticeConversationGone') : failure(error))
    }
  } finally {
    if (resolvingTarget === target) resolvingTarget = null
    if (routeTarget && (routeTarget !== target || connection !== link)) void openNotification()
  }
}

export async function setLock(lock: boolean): Promise<void> {
  await updateSettings({ lock })
}

async function updateSettings(change: Partial<Settings>): Promise<void> {
  const settings = { ...useSession.getState().settings, ...change }
  useSession.setState({ settings })
  settingWrites = settingWrites.catch(() => {}).then(() => saveSettings(settings))
  await settingWrites
}

function clearRetry(): void {
  cancelRetry?.()
  cancelRetry = undefined
}

function foreground(): boolean {
  return AppState.currentState === 'active' || (Platform.OS !== 'android' && AppState.currentState == null && backgroundAt === null)
}

function mayConnect(): boolean {
  return foreground() || useSession.getState().backgroundState === 'running'
}

function stopBackground(backgroundState: State['backgroundState'] = 'stopped'): void {
  const running = service
  service = null
  running?.cancelStart()
  if (running) backgroundService.stop(running.owner)
  useSession.setState({ backgroundState })
}

export function startBackgroundConnection(): void {
  const state = useSession.getState()
  const computer = computerOf(state)
  if (!backgroundService.available || !state.settings.backgroundConnection || !computer || computer.paused || service || !foreground()) return
  const owner = ++serviceOwner
  const fail = () => {
    if (service?.owner !== owner) return
    stopBackground('failed')
    if (!foreground()) suspendLink()
  }
  const cancelStart = scheduleLink(fail, 8_000)
  service = { owner, computer: computer.key, cancelStart }
  useSession.setState({ backgroundState: 'starting' })
  void backgroundService.start(owner).then((requested) => { if (!requested) fail() }, fail)
}

export async function setBackgroundConnection(enabled: boolean): Promise<void> {
  const saved = updateSettings({ backgroundConnection: enabled })
  if (enabled) startBackgroundConnection()
  else {
    stopBackground()
    clearRetry()
    if (!foreground()) suspendLink()
    else if (!connection) {
      const computer = computerOf()
      if (computer && useSession.getState().status === 'offline') retryLater(computer.key)
    } else if (!probing) clearProbe()
  }
  await saved.catch(() => say(t('settingsSaveFailed')))
}

function clearProbe(): void {
  cancelProbe?.()
  cancelProbe = undefined
}

function probe(link: MobileConnection): void {
  if (probing === link) return
  clearProbe()
  probing = link
  cancelProbe = scheduleLink(() => { if (connection === link) link.close() }, 10_000)
  // This existing read-only RPC checks the authenticated route end to end.
  void link.call('system.environment', {}).then(() => true, (error: unknown) => error instanceof RpcError).then((answered) => {
    if (connection !== link) return
    probing = null
    clearProbe()
    if (answered) scheduleProbe(link)
    else link.close()
  })
}

function scheduleProbe(link: MobileConnection): void {
  if (useSession.getState().backgroundState === 'running') {
    cancelProbe = scheduleLink(() => { if (connection === link) probe(link) }, 60_000)
  }
}

function resumeLink(): void {
  if (!mayConnect() || handshake) return
  const state = useSession.getState()
  const computer = computerOf(state)
  if (!computer || computer.paused) return
  if (connection && Platform.OS === 'android') probe(connection)
  else if (state.status === 'offline' || state.status === 'idle') void connectComputer(computer, false)
}

function retryLater(computerKey: string): void {
  clearRetry()
  if (!mayConnect()) return
  const delay = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!
  attempt += 1
  const owner = generation
  cancelRetry = scheduleLink(() => {
    const computer = computerOf()
    if (owner === generation && computer?.key === computerKey && !computer.paused && mayConnect()) void connectComputer(computer, false)
  }, delay)
}

function detachLink(): MobileConnection | null {
  generation += 1
  clearRetry()
  clearProbe()
  probing = null
  handshake?.abort()
  handshake = null
  const open = connection
  connection = null
  taskNotices.clear()
  return open
}

function closeLink(): void {
  detachLink()?.close()
}

function suspendLink(): void {
  clearRetry()
  if (!connection && !handshake) return
  closeLink()
  useSession.setState({ status: 'offline' })
}

export async function disconnect(): Promise<void> {
  pairing?.cancel()
  const computer = computerOf()
  if (computer) clearConversationNotices(computer.key)
  closeLink()
  stopBackground()
  if (!computer || computer.paused === 'revoked') return
  useSession.setState({ status: 'disconnected', welcome: null, usage: null })
  await updateComputers((computers) => computers.map((each) => each.key === computer.key ? { ...each, paused: 'disconnected' } : each))
    .catch(() => say(t('settingsSaveFailed')))
}

async function showCached(computerKey: string, owner: number): Promise<void> {
  const computer = computerOf()
  const cached = await readCache(computerKey, {
    conversation: (raw) => Conversation.safeParse(raw).data ?? null,
    item: (raw) => ChatItem.safeParse(raw).data ?? null
  })
  if (generation !== owner || useSession.getState().current !== computerKey) return
  if (computer) {
    try {
      const followups = loadFirstFollowups(computer)
      useSession.setState({ drafts: followups, savedFollowups: new Set(Object.keys(followups)) })
    } catch { say(t('newConversationRecoveryUnavailable')) }
    try {
      const pending = loadPendingCreation(computer)
      if (pending) {
        const id = pending.phase ? pending.id : NEW_CONVERSATION_DRAFT
        useSession.setState((state) => ({
          pendingNewConversation: pending,
          ...(pending.phase ? {} : { newProjectPaths: [...pending.options.projectPaths] }),
          ...(id && (pending.phase === 'submitting' || pending.phase === 'undelivered') && pending.ref
            ? { deliveries: { ...state.deliveries, [id]: [draftDelivery(pending.draft, pending.ref, 'failed', pending.phase === 'submitting')] } }
            : id && !state.drafts[id] ? { drafts: withDraft(state.drafts, id, pending.draft) } : {})
        }))
      }
    } catch { say(t('newConversationRecoveryUnavailable')) }
  }
  useSession.setState({
    conversations: Object.fromEntries(cached.conversations.map((conversation) => [conversation.id, conversation])),
    chats: Object.fromEntries(Object.entries(cached.chats).map(([id, items]) => [id, { items, before: null, truncated: true }]))
  })
}

export async function connect(computerKey: string): Promise<void> {
  const computer = useSession.getState().computers.find((each) => each.key === computerKey)
  if (!computer || computer.paused === 'revoked' || forgetting.has(computerKey)) return
  pairing?.cancel()
  if (routeTarget?.computer !== computerKey) routeTarget = null
  if (computer.paused) {
    void updateComputers((computers) => computers.map((each) => each.key === computerKey ? { ...each, paused: undefined } : each))
      .catch(() => say(t('settingsSaveFailed')))
  }
  await connectComputer({ ...computer, paused: undefined }, true)
}

async function connectComputer(computer: Computer, explicit: boolean): Promise<void> {
  const staticKey = key
  if (!staticKey || !mayConnect() || forgetting.has(computer.key)) return
  const computerKey = computer.key
  const switching = useSession.getState().current !== computerKey
  const previous = useSession.getState().current
  if (switching && previous) clearConversationNotices(previous)
  closeLink()
  const owner = generation
  const abort = new AbortController()
  handshake = abort
  if (switching || explicit) attempt = 0
  if (switching) stopBackground()
  useSession.setState({ current: computerKey, status: 'connecting', ...(switching ? { welcome: null, conversations: {}, tasks: {}, chats: {}, providers: [], usage: null, drafts: {}, savedFollowups: new Set(), newProjectPaths: null, pendingNewConversation: null, deliveries: {} } : {}) })
  if (switching || explicit) startBackgroundConnection()
  if (switching) {
    watched.clear()
    opened.length = 0
  }
  try {
    if (switching) await showCached(computerKey, owner)
    if (generation !== owner) return
    const link = await connectMobile({ urls: urls(computer), mode: 'connect', staticKey, computerKey: base64Url.decode(computerKey), hello: hello(), unsupportedItemText: t('unsupported'), signal: abort.signal, schedule: scheduleLink })
    if (generation !== owner) {
      link.close()
      return
    }
    handshake = null
    await connected(link, computer)
  } catch (error) {
    if (generation !== owner) return
    handshake = null
    if (error instanceof MobileConnectError && error.reason === 'rejected') {
      revoked(computerKey)
      return
    }
    useSession.setState({ status: 'offline' })
    retryLater(computerKey)
  }
}

function revoked(computerKey: string): void {
  clearConversationNotices(computerKey)
  closeLink()
  stopBackground()
  dropCache(computerKey)
  forgetPush(computerKey)
  useSession.setState({ status: 'revoked', welcome: null, conversations: {}, tasks: {}, chats: {}, providers: [], usage: null, drafts: {}, savedFollowups: new Set(), newProjectPaths: null, pendingNewConversation: null, deliveries: {} })
  void updateComputers((computers) => computers.map((each) => each.key === computerKey ? { ...each, paused: 'revoked' } : each)).catch(() => {})
}

async function connected(link: MobileConnection, computer: Computer): Promise<void> {
  connection = link
  const updates = new LiveListUpdates<Conversation>()
  const tasks = new LiveListUpdates<Task>()
  conversationUpdates = updates
  taskUpdates = tasks
  attempt = 0
  const { welcome } = link
  const hosts = [...new Set([...(welcome.hosts ?? []), ...computer.hosts])].slice(0, 16)
  // A computer that says which bridges it has is believed: one it left would only fail.
  const bridges = welcome.bridges ?? computer.bridges
  void updateComputers((computers) => computers.map((each) => each.key === computer.key
    ? { ...each, name: welcome.computer, deviceId: welcome.deviceId, access: welcome.access, hosts, bridges, lastOnlineAt: Date.now() }
    : each)).catch(() => {})
  useSession.setState({ status: 'online', welcome })
  link.on('conversations.workFailed', (notice) => {
    const target = { computer: computer.key, pairedAt: computer.pairedAt, conversation: notice.conversationId }
    if (connection !== link || !mayShowNotice(target.conversation) || !samePairing(target, computerOf() ?? undefined)) return
    androidNotices.showFailure(target, notice)
  })
  link.on('conversations.changed', ({ conversation, ordinaryTask }) => {
    if (connection !== link) return
    const before = updates.changed(conversation)
    alertLocally(link, computer, tasks, before, conversation, updates.hasSnapshot, ordinaryTask)
    useSession.setState((state) => ({ conversations: { ...state.conversations, [conversation.id]: conversation } }))
    saveCacheSoon()
  })
  link.on('conversations.deleted', ({ id }) => {
    if (connection !== link) return
    updates.deleted(id)
    clearConversationNotices(computer.key, id)
    useSession.setState((state) => {
      const { [id]: _gone, ...conversations } = state.conversations
      const { [id]: _chat, ...chats } = state.chats
      const { [id]: _deliveries, ...deliveries } = state.deliveries
      return { conversations, chats, deliveries }
    })
    saveCacheSoon()
  })
  link.on('conversations.chatItems', ({ conversationId, items, replaceStage }) => {
    if (connection !== link) return
    reconcileFirstDelivery(conversationId, items)
    useSession.setState((state) => {
      const chat = state.chats[conversationId]
      if (!chat) return {}
      const next = replaceStage ? replaceChatStage(chat.items, replaceStage, items) ?? chat.items : mergeChatItems(chat.items, items)
      return { chats: { ...state.chats, [conversationId]: { ...chat, items: next } }, deliveries: { ...state.deliveries, [conversationId]: reconcileDeliveries(state.deliveries[conversationId] ?? [], next) } }
    })
    saveCacheSoon()
  })
  link.on('conversations.chatDelta', ({ conversationId, stageId, itemId, append }) => {
    if (connection !== link) return
    useSession.setState((state) => {
      const chat = state.chats[conversationId]
      return chat ? { chats: { ...state.chats, [conversationId]: { ...chat, items: appendChatText(chat.items, stageId, itemId, append) } } } : {}
    })
  })
  link.on('usage.changed', ({ usage }) => {
    if (connection !== link) return
    useSession.setState((state) => ({
      usage: [...(state.usage ?? []).filter((each) => each.agent !== usage.agent || each.account !== usage.account), usage]
    }))
  })
  link.on('modelProviders.changed', ({ providers }) => {
    if (connection === link) useSession.setState({ providers })
  })
  link.on('tasks.reviewReady', (notice) => {
    if (connection !== link || !useSession.getState().settings.conversationAlerts) return
    const target = { computer: computer.key, pairedAt: computer.pairedAt, task: notice.taskId, pushed: false }
    if (samePairing(target, computerOf() ?? undefined)) androidNotices.showTaskReview(target, notice.id)
  })
  link.on('tasks.changed', ({ task }) => {
    if (connection !== link) return
    tasks.changed(task)
    useSession.setState((state) => ({ tasks: { ...state.tasks, [task.id]: task } }))
    // A pending task can be reassigned. Its new owner cannot prove who owned an earlier turn.
    showTaskNotices(task, task.status !== 'pending')
  })
  link.on('tasks.deleted', ({ id }) => {
    if (connection !== link) return
    tasks.deleted(id)
    taskNotices.delete(id)
    useSession.setState((state) => {
      const { [id]: _gone, ...tasks } = state.tasks
      return { tasks }
    })
  })
  void link.closed.then((reason) => {
    if (connection !== link) return
    connection = null
    taskNotices.clear()
    probing = null
    clearProbe()
    if (reason === 'revoked') {
      revoked(computer.key)
      return
    }
    useSession.setState({ status: 'offline' })
    void updateComputers((computers) => computers.map((each) => each.key === computer.key ? { ...each, lastOnlineAt: Date.now() } : each)).catch(() => {})
    retryLater(computer.key)
  })
  scheduleProbe(link)
  void syncPush(link, computer, true, () => connection === link).catch(() => {})
  await refresh()
}

function mayShowNotice(id: string): boolean {
  return useSession.getState().settings.conversationAlerts && conversationOnScreen() !== id
}

function showTaskNotices(task: Task, canConfirmEarlierTurn = true): void {
  const notices = taskNotices.get(task.id)
  taskNotices.delete(task.id)
  if (!canConfirmEarlierTurn || task.squadId || !notices) return
  for (const { target, alert, title } of notices) {
    if (mayShowNotice(target.conversation) && samePairing(target, computerOf() ?? undefined)) androidNotices.show(target, alert, title)
  }
}

function alertLocally(
  link: MobileConnection, computer: Computer, tasks: LiveListUpdates<Task>, before: Conversation | undefined,
  conversation: Conversation, hasSnapshot: boolean, ordinaryTask: boolean | undefined
): void {
  if (!mayShowNotice(conversation.id)) return
  const alert = conversationAlert(before, conversation, (taskId) => ordinaryTask === false || (ordinaryTask === undefined && Boolean(tasks.get(taskId)?.squadId)))
  if (!alert) return
  const completion = alert === 'finished' || alert === 'finishedAsking'
  if (!hasSnapshot && (!completion || conversation.lastTurn?.state !== 'completed')) return
  if (pushOwnsAlert(link, computer.key)) return
  const target = { computer: computer.key, pairedAt: computer.pairedAt, conversation: conversation.id }
  const taskId = conversation.taskId
  if (ordinaryTask === undefined && taskId && !tasks.get(taskId) && !conversationWaiting(conversation) && !conversationAsking(conversation)) {
    if (completion && !tasks.isDeleted(taskId)) {
      const notice = { target, alert, title: conversation.title }
      const pending = taskNotices.get(taskId)
      if (pending) pending.push(notice)
      else taskNotices.set(taskId, [notice])
    }
    return
  }
  androidNotices.show(target, alert, conversation.title)
}

// The distributor answered for a computer: tell it, if it is the one connected.
onPushChanged((computerKey) => {
  const link = connection
  const computer = computerOf()
  if (link && computer?.key === computerKey) void syncPush(link, computer, false, () => connection === link).catch(() => {})
})

// Pushes turned on in settings: register with the computer connected now; others on connecting.
export async function pushTurnedOn(): Promise<void> {
  const computer = computerOf()
  const link = connection
  if (link && computer) await syncPush(link, computer, true, () => connection === link)
}

export async function pushTurnedOff(): Promise<void> {
  pushRevocation++
  if (routeTarget?.task !== undefined && routeTarget.pushed) routeTarget = null
  await stopPush(connection)
}

// Everything again, from scratch: the list, the tasks, and each chat being looked at.
export async function refresh(): Promise<void> {
  const link = connection
  if (!link) return
  const id = ++refreshId
  const merge = conversationUpdates.snapshot()
  try {
    if (useSession.getState().welcome?.features.includes('provider-selection-v2')) {
      const providers = await link.call('modelProviders.list', {})
      if (connection === link) useSession.setState({ providers })
    }
    // Delegated members too: one waiting on the user is answered here, as on the computer.
    const list = await link.call('conversations.list', { includeTasks: true, includeDelegates: true })
    if (connection !== link || id !== refreshId) return
    useSession.setState({ conversations: merge(list) })
    const mergeTasks = taskUpdates.snapshot()
    const tasks = await link.call('tasks.list', {})
    if (connection !== link || id !== refreshId) return
    const byId = mergeTasks(tasks)
    useSession.setState({ tasks: byId })
    for (const task of Object.values(byId)) showTaskNotices(task)
    await Promise.all([...watched].map(async (id) => { await recoverQueuedEdit(id); await loadChat(id) }))
    saveCacheSoon()
  } catch (error) {
    if (connection === link) say(failure(error))
  }
  await loadUsage(link)
}

// Apart from the rest: a computer that does not let phones read it still works without.
async function loadUsage(link: MobileConnection): Promise<void> {
  try {
    const usage = await link.call('usage.list', { windowKinds: [...USAGE_WINDOW_KINDS] })
    if (connection === link) useSession.setState({ usage })
  } catch {}
}

function settleFirstDelivery(id: string, ref: string, status: 'submitted' | 'queued' | 'undelivered', keepDelivery = false): void {
  const { pendingNewConversation: pending, drafts, deliveries } = useSession.getState()
  const computer = computerOf()
  if (!computer || !pending || pending.id !== id || pending.ref !== ref ||
    (pending.phase !== 'submitting' && pending.phase !== 'undelivered')) return
  const remaining = (deliveries[id] ?? []).filter((message) => message.ref !== ref)
  try {
    if (status !== 'undelivered') {
      clearPendingCreation(computer)
      useSession.setState({ pendingNewConversation: null, ...(keepDelivery ? {} : { deliveries: { ...deliveries, [id]: remaining } }) })
    } else if (drafts[id]) {
      const refused = { ...pending, phase: 'undelivered' as const }
      savePendingCreation(computer, refused)
      useSession.setState({ pendingNewConversation: refused, deliveries: { ...deliveries, [id]: [...remaining, draftDelivery(pending.draft, ref, 'failed')] } })
      say(t('newConversationDraftExists'))
    } else {
      const restored = { ...pending, phase: 'draft' as const, attempt: undefined }
      savePendingCreation(computer, restored)
      useSession.setState({ pendingNewConversation: restored, drafts: withDraft(drafts, id, pending.draft), deliveries: { ...deliveries, [id]: remaining } })
    }
  } catch { say(t('newConversationRecoveryUnavailable')) }
}

function reconcileFirstDelivery(id: string, items: readonly ChatItem[], status?: RpcResult<'conversations.watchChat'>['deliveryStatus']): void {
  const pending = useSession.getState().pendingNewConversation
  if (!pending?.ref || pending.id !== id || pending.phase !== 'submitting') return
  const ref = pending.ref
  if (status && status !== 'uncertain') settleFirstDelivery(id, ref, status)
  else if (items.some((item) => (item.kind === 'user' && item.id === `u:${ref}` && item.delivery === 'submitted') ||
    (item.kind === 'state' && item.queue.some((entry) => entry.ref === ref)))) settleFirstDelivery(id, ref, 'submitted')
}

async function loadChat(id: string): Promise<void> {
  const link = connection
  if (!link) return
  const pending = useSession.getState().pendingNewConversation
  const delivery = pending?.id === id && pending.phase === 'submitting' && pending.ref && pending.attempt &&
    link.welcome.features.includes('chat-send-attempt') ? { ref: pending.ref, attempt: pending.attempt } : undefined
  const page = await link.call('conversations.watchChat', { id, limit: PAGE_LIMIT, ...(delivery ? { delivery } : {}) })
  if (connection !== link) return
  const status = page.deliveryStatus
  const needsClosure = status === 'undelivered' && link.welcome.features.includes('mobile-first-send-recovery')
  reconcileFirstDelivery(id, page.items, !needsClosure && useSession.getState().pendingNewConversation === pending ? status : undefined)
  useSession.setState((state) => ({ chats: { ...state.chats, [id]: { items: page.items, before: page.before, truncated: page.truncated ?? false } }, deliveries: { ...state.deliveries, [id]: reconcileDeliveries(state.deliveries[id] ?? [], page.items) } }))
}

export async function watch(id: string): Promise<void> {
  watched.add(id)
  const at = opened.indexOf(id)
  if (at >= 0) opened.splice(at, 1)
  opened.push(id)
  try {
    await recoverQueuedEdit(id)
    await loadChat(id)
    saveCacheSoon()
  } catch (error) {
    say(failure(error))
  }
}

export function unwatch(id: string): void {
  watched.delete(id)
  void connection?.call('conversations.unwatchChat', { id }).catch(() => {})
}

export async function loadOlder(id: string): Promise<void> {
  const link = connection
  const chat = useSession.getState().chats[id]
  if (!link || !chat?.before) return
  try {
    const page = await link.call('conversations.chatItems', { id, before: chat.before, limit: PAGE_LIMIT })
    if (connection !== link) return
    reconcileFirstDelivery(id, page.items)
    useSession.setState((state) => {
      const current = state.chats[id]
      if (!current) return {}
      return {
        chats: { ...state.chats, [id]: { items: prependChatItems(current.items, page.items), before: page.before, truncated: page.truncated ?? false } },
        deliveries: { ...state.deliveries, [id]: reconcileDeliveries(state.deliveries[id] ?? [], page.items) }
      }
    })
  } catch (error) {
    say(failure(error))
  }
}

function saveCacheSoon(): void {
  if (cacheTimer) clearTimeout(cacheTimer)
  cacheTimer = setTimeout(() => {
    const state = useSession.getState()
    if (!state.current || state.status === 'revoked') return
    const chats = Object.fromEntries(Object.entries(state.chats).map(([id, chat]) => [id, chat.items]))
    void writeCache(state.current, Object.values(state.conversations), chats, opened).catch(() => {})
  }, 1_000)
}

async function call<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M> | null> {
  const link = connection
  if (!link) {
    say(t('offline'))
    return null
  }
  try {
    const result = await link.call(method, params)
    return connection === link ? result : null
  } catch (error) {
    if (connection === link) say(failure(error))
    return null
  }
}

function withDraft(drafts: State['drafts'], id: string, draft: Draft): State['drafts'] {
  const next = { ...drafts }
  if (draft.text || draft.images.length) next[id] = draft
  else delete next[id]
  return next
}

function persistFollowup(id: string, draft: Draft): ReadonlySet<string> {
  const { pendingNewConversation: pending, savedFollowups } = useSession.getState()
  const computer = computerOf()
  if (!computer || (!savedFollowups.has(id) && !(pending?.id === id && (pending.phase === 'submitting' || pending.phase === 'undelivered')))) return savedFollowups
  saveFirstFollowup(computer, id, draft)
  const saved = new Set(savedFollowups)
  if (draft.text || draft.images.length) saved.add(id)
  else saved.delete(id)
  return saved
}

// A function of the current draft, so an upload finishing after the chat was left still lands.
export function setDraft(id: string, change: (draft: Draft) => Draft): boolean {
  const state = useSession.getState()
  const previous = state.drafts[id] ?? EMPTY_DRAFT
  const draft = change(previous)
  if (draft === previous) return true
  const pending = state.pendingNewConversation
  const computer = computerOf()
  if (computer && pending && ((!pending.phase && id === NEW_CONVERSATION_DRAFT) || (pending.phase === 'draft' && id === pending.id))) {
    const edited = { ...pending, draft }
    try {
      const cleared = pending.phase === 'draft' && !draft.text && !draft.images.length
      if (cleared) clearPendingCreation(computer)
      else savePendingCreation(computer, edited)
      useSession.setState({ drafts: withDraft(state.drafts, id, draft), pendingNewConversation: cleared ? null : edited })
      return true
    } catch { say(t('newConversationRecoveryUnavailable')); return false }
  }
  try {
    const savedFollowups = persistFollowup(id, draft)
    useSession.setState({ drafts: withDraft(state.drafts, id, draft), savedFollowups })
    return true
  } catch { say(t('newConversationRecoveryUnavailable')); return false }
}

export function setDraftText(id: string, text: string, before?: DraftSelection, after?: DraftSelection): void {
  setDraft(id, (draft) => editDraftText(draft, text, before, after))
}

export function pickDraftFile(id: string, before: string, range: MentionRange, match: ScopedProjectFileMatch, agent: AgentKind, cwd: string | null): number | null {
  let caret: number | null = null
  setDraft(id, (draft) => {
    if (draft.text !== before || (draft.references?.length ?? 0) >= 1000) return draft
    const placed = placeDraftFile(draft, range, match, agent, cwd)
    caret = placed.caret
    return placed.draft
  })
  return caret
}

export async function searchProjectFiles(scope: FileMentionScope, query: string): Promise<ScopedProjectFileMatch[] | null> {
  const link = connection
  if (!link || link.welcome.access !== 'operate' || !supportsFileVerification(link.welcome.features)) return null
  const matches = await link.call('conversations.searchProjectFiles', { scope, query })
  return connection === link ? matches : null
}

// Keep requests ordered, including starting a stopped conversation, without holding the input.
const outgoing = new Map<string, Promise<void>>()
const verifyingDrafts = new Set<string>()

function workspaceKey(id: string): string {
  const chat = useSession.getState().conversations[id]
  return JSON.stringify(chat && [chat.workspacePath, chat.projectPaths, chat.referencePaths, chat.agent])
}

function watchDraftAttempt(id: string, draft: Draft, link: MobileConnection, context: () => string, contextChanged: () => string) {
  const computer = useSession.getState().current
  const route = useNavigation.getState().stack.at(-1)
  const initialContext = context()
  let left = false
  let problem: string | null = null
  const stopNavigation = useNavigation.subscribe(({ stack }) => { if (stack.at(-1) !== route) left = true })
  const stopDraft = useSession.subscribe((state) => {
    if (state.current !== computer) left = true
    if (problem || left) return
    if (context() !== initialContext) problem = contextChanged()
    else if (state.drafts[id] !== draft) problem = t('fileMentionVerifyDraftChanged')
  })
  return {
    active: () => {
      if (left) return false
      if (connection !== link) { say(t('fileMentionVerifyUnknown')); return false }
      if (problem) { say(problem); return false }
      return true
    },
    stop: () => { stopDraft(); stopNavigation() }
  }
}

async function prepareDraftSession(link: MobileConnection, id: string): Promise<boolean> {
  if (connection !== link) throw new Error(t('offline'))
  if (link.welcome.access !== 'operate') throw new Error(t('viewOnly'))
  const { conversations, tasks } = useSession.getState()
  const conversation = conversations[id]
  const task = conversation?.taskId ? tasks[conversation.taskId] : undefined
  const stopped = conversation && (!conversation.sessionId || conversation.chat === null)
  if (conversation?.taskId && (stopped || conversation.planOnly || (task && task.status !== 'running'))) {
    if (!link.welcome.features.includes('mobile-task-chat-resume')) throw new Error(t('taskChatUpgrade'))
    const resumed = await link.call('tasks.resumeChat', { id: conversation.taskId })
    if (connection !== link) throw new Error(t('offline'))
    if (resumed.conversationId !== id) throw new Error(t('taskChatOpenFromTask'))
    useSession.setState((state) => ({ tasks: { ...state.tasks, [resumed.id]: resumed } }))
    return true
  }
  if (stopped) {
    const resumed = await link.call('conversations.continue', { id })
    if (connection !== link) throw new Error(t('offline'))
    useSession.setState((state) => ({ conversations: { ...state.conversations, [id]: resumed } }))
    return true
  }
  return false
}

export function submitDraft(id: string, first = false): void | Promise<void> {
  const { drafts, pendingNewConversation } = useSession.getState()
  const draft = drafts[id] ?? EMPTY_DRAFT
  if (verifyingDrafts.has(id) || (!draft.text.trim() && !draft.images.length)) return
  if (draft.images.length > MAX_CHAT_IMAGES) { say(t('draftImagesFull', { count: MAX_CHAT_IMAGES })); return }
  if (viewsOnly()) { say(t('viewOnly')); return }
  if (pendingNewConversation?.id === id && pendingNewConversation.phase === 'submitting') {
    say(t('firstSendStillUnconfirmed'))
    return
  }
  if (!pickedDraftFiles(draft).length) {
    deliverDraft(id, draft, first)
    return
  }

  const link = connection
  if (!link) { say(t('fileMentionVerifyUnknown')); return }
  const attempt = watchDraftAttempt(id, draft, link, () => workspaceKey(id), () => t('fileMentionWorkspaceChanged'))
  verifyingDrafts.add(id)
  const verify = () => {
    const { conversations, pendingNewConversation } = useSession.getState()
    const ref = pendingNewConversation?.id === id && pendingNewConversation.phase === 'draft' ? pendingNewConversation.ref ?? undefined : undefined
    return verifyDraftFiles(link, draft, { kind: 'conversation', id }, conversations[id]?.workspacePath, ref)
  }
  return (async () => {
    try {
      await outgoing.get(id)
      if (!attempt.active()) return
      let issue = await verify()
      if (!attempt.active()) return
      if (issue) { say(issue); return }
      const resumed = await prepareDraftSession(link, id)
      if (!attempt.active()) return
      if (resumed) issue = await verify()
      if (!attempt.active()) return
      if (issue) { say(issue); return }
      deliverDraft(id, draft, first, true)
    } catch (error) {
      if (attempt.active()) say(failure(error))
    } finally {
      attempt.stop()
      verifyingDrafts.delete(id)
    }
  })()
}

function draftDelivery(draft: Draft, ref: string, phase: ChatDelivery['phase'], uncertain = false): ChatDelivery {
  const text = draft.text.trim()
  const references = chatReferencesIn(draft.text, text, draft.references)
  return { ref, text, images: [...draft.images], ...(references.length ? { references } : {}), at: Date.now(), phase, error: null, uncertain }
}

function deliverDraft(id: string, draft: Draft, first: boolean, prepared = false): void {
  const { current: origin, pendingNewConversation: pending } = useSession.getState()
  const creation = pending?.id === id && pending.phase === 'draft' && pending.ref ? pending : null
  const computer = creation ? computerOf() : null
  if (creation && (!computer || outgoing.has(id))) return
  const message = draftDelivery(draft, creation?.ref ?? randomUUID(), 'sending')
  const { text, references } = message
  const link = connection
  const showSending = (submitting?: PendingNewConversation) => {
    const savedFollowups = submitting ? useSession.getState().savedFollowups : persistFollowup(id, EMPTY_DRAFT)
    useSession.setState((state) => ({
      drafts: withDraft(state.drafts, id, EMPTY_DRAFT),
      savedFollowups,
      deliveries: { ...state.deliveries, [id]: [...(state.deliveries[id] ?? []), message] },
      ...(submitting ? { pendingNewConversation: submitting } : {})
    }))
  }
  if (!creation) {
    try { showSending() } catch { say(t('newConversationRecoveryUnavailable')); return }
  }
  const update = (phase: ChatDelivery['phase'], error: string | null, uncertain = false) => {
    useSession.setState((state) => ({ deliveries: { ...state.deliveries, [id]: reconcileDeliveries((state.deliveries[id] ?? []).map((each) => each.ref === message.ref ? { ...each, phase, error, uncertain } : each), state.chats[id]?.items ?? []) } }))
  }
  const send = async () => {
    let submitting = false
    try {
      if (!link || connection !== link) throw new Error(t('offline'))
      if (!prepared) await prepareDraftSession(link, id)
      if (connection !== link) throw new Error(t('offline'))
      const current = useSession.getState().conversations[id]
      if (current && hasMovedDraftFiles(draft, current.workspacePath)) throw new Error(t('fileMentionWorkspaceChanged'))
      const files = pickedDraftFiles({ ...draft, text, references })
      const selections = files.flatMap(({ fileSelection }) => fileSelection
        ? [{ identity: fileSelection.identity, ...(fileSelection.source ? { source: fileSelection.source } : {}) }]
        : [])
      if (files.length && (!current || !supportsFileVerification(link.welcome.features) || selections.length !== files.length)) {
        throw new Error(t('fileMentionVerifyUnknown'))
      }
      if (creation && computer) {
        if (useSession.getState().drafts[id] !== draft || useSession.getState().pendingNewConversation !== creation) return
        const stored = { ...creation, phase: 'submitting' as const, attempt: randomUUID(), draft }
        try { savePendingCreation(computer, stored) } catch { say(t('newConversationRecoveryUnavailable')); return }
        showSending(stored)
      }
      submitting = true
      const attempt = creation ? useSession.getState().pendingNewConversation?.attempt : undefined
      await link.call('conversations.send', {
        id, ref: message.ref, text: message.text, images: message.images.map((image) => image.id), ...(!first && !creation ? { queue: true } : {}),
        ...(attempt && link.welcome.features.includes('chat-send-attempt') ? { deliveryAttempt: attempt } : {}),
        ...(message.references?.length && link.welcome.features.includes('chat-references') ? {
          references: message.references.map(({ start, end, target }) => ({ start, end, target }))
        } : {}),
        ...(selections.length && current ? { projectFileVerification: { workspace: current.workspacePath, selections } } : {})
      })
      if (useSession.getState().current === origin) {
        if (creation) settleFirstDelivery(id, message.ref, 'submitted', true)
        update('sent', null)
      }
    } catch (error) {
      if (useSession.getState().current !== origin) return
      const uncertain = submitting && (!(error instanceof RpcError) || error.code === RPC_ERROR.internal || error.reason === 'delivery-uncertain')
      const reason = error instanceof RpcError ? error.reason : null
      const status = reason === 'mobile-project-not-recent' ? 'outside' : reason?.startsWith('project-file-') ? reason.slice('project-file-'.length) : null
      const issue = status ? fileVerificationIssue(status) : failure(error)
      if (creation && !submitting) { say(issue); return }
      update('failed', issue, uncertain)
      if (creation && !uncertain) {
        settleFirstDelivery(id, message.ref, 'undelivered')
        say(issue)
      } else if ((link || first) && !uncertain) {
        say(issue)
        restoreDelivery(id, message.ref)
      }
    }
  }
  const delivery = (prepared ? send() : (outgoing.get(id) ?? Promise.resolve()).then(send))
    .finally(() => { if (outgoing.get(id) === delivery) outgoing.delete(id) })
  outgoing.set(id, delivery)
}

export function restoreDelivery(id: string, ref: string): void {
  const { drafts, deliveries } = useSession.getState()
  const pending = deliveries[id] ?? []
  const message = pending.find((each) => each.ref === ref && each.phase === 'failed' && !each.uncertain)
  if (!message) return
  const first = useSession.getState().pendingNewConversation
  if (first?.id === id && first.ref === ref) {
    settleFirstDelivery(id, ref, 'undelivered')
    return
  }
  const draft = drafts[id] ?? EMPTY_DRAFT
  const images = [...new Map([...draft.images, ...message.images].map((image) => [image.id, image])).values()]
  if (images.length > MAX_CHAT_IMAGES) { say(t('restoreImagesFull')); return }
  const prefix = draft.text && message.text ? draft.text + '\n' : draft.text
  const references = [...(draft.references ?? []), ...(message.references ?? []).map((reference) => ({
    ...reference, start: reference.start + prefix.length, end: reference.end + prefix.length
  }))]
  if (setDraft(id, () => ({ text: prefix + message.text, images, ...(references.length ? { references } : {}) }))) {
    useSession.setState({ deliveries: { ...deliveries, [id]: pending.filter((each) => each.ref !== ref) } })
  }
}

export async function synchronizeDelivery(id: string, ref: string): Promise<void> {
  const link = connection
  if (!link) { say(t('offline')); return }
  try {
    await loadChat(id)
    const pending = useSession.getState().pendingNewConversation
    if (connection === link && pending?.id === id && pending.ref === ref && pending.attempt && pending.phase === 'submitting') {
      if (link.welcome.features.includes('mobile-first-send-recovery') && canOperate()) {
        const { status } = await link.call('conversations.recoverFirstSend', { id, ref, attempt: pending.attempt })
        if (connection !== link || useSession.getState().pendingNewConversation !== pending) return
        if (status !== 'uncertain') {
          settleFirstDelivery(id, ref, status)
          return
        }
        say(t('firstSendStillUnconfirmed'))
      } else if (!link.welcome.features.includes('mobile-first-send-recovery')) say(t('firstSendRecoveryUpgrade'))
    }
    while (connection === link) {
      const { chats, deliveries } = useSession.getState()
      const delivery = deliveries[id]?.find((entry) => entry.ref === ref)
      if (!delivery) return
      const item = chats[id]?.items.find((entry) => entry.kind === 'user' && entry.id === `u:${ref}`)
      if (item?.kind === 'user' && item.delivery === 'undelivered') {
        if (useSession.getState().pendingNewConversation?.ref === ref) return
        useSession.setState((state) => ({ deliveries: { ...state.deliveries, [id]: (state.deliveries[id] ?? []).map((entry) => entry.ref === ref ? { ...entry, uncertain: false, error: null } : entry) } }))
        return
      }
      const before = chats[id]?.before
      if (item || !before) return
      await loadOlder(id)
      if (useSession.getState().chats[id]?.before === before) return
    }
  } catch (error) {
    if (connection === link) say(failure(error))
  }
}

export async function cancelQueued(id: string, ref: string): Promise<void> {
  await call('conversations.cancelQueued', { id, ref })
}

export async function releaseQueued(id: string, ref: string): Promise<void> {
  const link = connection
  if (!link) { say(t('offline')); return }
  try {
    await link.call('conversations.sendQueued', { id, ref })
  } catch (error) {
    if (connection !== link) return
    const reason = error instanceof RpcError ? error.reason : null
    say(reason?.startsWith('project-file-') ? fileVerificationIssue(reason.slice('project-file-'.length)) : failure(error))
  }
}

const queueEdits = new Map<string, { message: ChatQueued; busy: boolean }>()

function queueEditKey(computer: Computer, id: string): string {
  return `${computer.key}:${computer.pairedAt}:${id}`
}

async function recoverQueuedEdit(id: string): Promise<void> {
  const computer = computerOf()
  const link = connection
  if (!computer || !link?.welcome.features.includes('chat-queue-edit-receipt') || link.welcome.access !== 'operate') return
  const key = queueEditKey(computer, id)
  const edit = queueEdits.get(key)
  if (!edit || edit.busy) return
  const { message } = edit
  edit.busy = true
  try {
    await link.call('conversations.cancelQueued', { id, ref: message.ref, requireQueued: true })
    if (!samePairing({ computer: computer.key, pairedAt: computer.pairedAt, conversation: id }, computerOf() ?? undefined)) return
    queueEdits.delete(key)
    if (!useSession.getState().drafts[id]) setDraft(id, () => ({ text: message.text, images: message.images, references: message.references }))
    else {
      const delivery: ChatDelivery = { ...message, phase: 'failed', at: Date.now(), error: null }
      useSession.setState((state) => ({ deliveries: { ...state.deliveries, [id]: [...(state.deliveries[id] ?? []), delivery] } }))
      say(t('queueEditDraftExists'))
    }
  } catch (error) {
    if (error instanceof RpcError && error.reason === 'chat-nothing-queued') queueEdits.delete(key)
    if (connection === link) say(failure(error))
  } finally {
    edit.busy = false
    if (connection && connection !== link && watched.has(id)) void recoverQueuedEdit(id)
  }
}

export async function editQueued(id: string, message: ChatQueued): Promise<void> {
  const computer = computerOf()
  if (!computer || !connection?.welcome.features.includes('chat-queue-edit-receipt')) return
  const key = queueEditKey(computer, id)
  if (!queueEdits.has(key)) {
    if (useSession.getState().drafts[id]) { say(t('queueEditDraftExists')); return }
    queueEdits.set(key, { message, busy: false })
  }
  await recoverQueuedEdit(id)
}

export async function respond(id: string, requestId: string, decision: ChatDecision, extra: { choice?: string; mode?: ChatPermissionMode; answers?: Record<string, string[]> } = {}): Promise<boolean> {
  const done = await call('conversations.respond', { id, requestId, decision, ...extra })
  // Answered elsewhere meanwhile: the chat as it stands now.
  if (done === null && watched.has(id)) void loadChat(id).catch(() => {})
  return done !== null
}

// A turn the connection to its agent dropped, sent again; core stops it first where it still runs.
export async function retryTurn(id: string, stageId: string, itemId: string, syncOnly = false): Promise<void> {
  if (connection) {
    if (useSession.getState().conversations[id]?.taskId && !connection.welcome.features.includes('task-turn-retry')) {
      say(t('taskChatRetryUpgrade'))
      return
    }
    if (syncOnly && !connection.welcome.features.includes('chat-turn-retry-receipt')) {
      say(t('incompatibleResponse'))
      return
    }
  }
  await call('conversations.retryTurn', { id, stageId, itemId, ...(syncOnly ? { syncOnly } : {}) })
}

export async function interrupt(id: string): Promise<void> {
  await call('conversations.interrupt', { id })
}

export async function archiveConversation(id: string): Promise<boolean> {
  return (await call('conversations.setArchived', { id, archived: true })) !== null
}

export async function deleteConversation(id: string): Promise<boolean> {
  return (await call('conversations.delete', { id })) !== null
}

export async function continueChat(id: string): Promise<void> {
  await call('conversations.continue', { id })
}

export async function switchProvider(id: string, modelProvider: string | null): Promise<void> {
  const changed = await call('conversations.setModelProvider', { id, modelProvider })
  if (changed) useSession.setState((state) => ({ conversations: { ...state.conversations, [id]: changed } }))
}

export async function rememberProvider(agent: AgentKind, modelProvider: string | null): Promise<void> {
  const state = useSession.getState()
  const computer = state.current ?? ''
  const defaults = state.settings.defaultProviders ?? {}
  const settings = { ...state.settings, defaultProviders: { ...defaults, [computer]: { ...defaults[computer], [agent]: modelProvider } } }
  useSession.setState({ settings })
  await saveSettings(settings)
}

export async function setOption(id: string, option: ChatOption, value: string): Promise<void> {
  await call('conversations.setOption', { id, option, value })
}

export async function recentProjects(): Promise<string[]> {
  return (await call('projects.recent', {})) ?? []
}

function keepTask(task: Task): void {
  useSession.setState((state) => ({ tasks: { ...state.tasks, [task.id]: task } }))
}

// A task in recent projects, the first its primary, for the computer's agent to plan or carry out once started.
export async function createTask(options: { title: string; details: string; repos: readonly string[]; agent: AgentKind; modelProvider?: string | null; model?: string; effort?: string }): Promise<Task | null> {
  const task = await call('tasks.create', { title: options.title, ...(options.details ? { details: options.details } : {}), repos: [...options.repos], agent: options.agent, launch: { modelProvider: options.modelProvider ?? null, model: options.model ?? null, effort: options.effort ?? null } })
  if (task) keepTask(task)
  return task
}

// allowBypass as from the computer: a task kept in that mode was set so there.
export async function startTask(task: Task, mode: ChatPermissionMode): Promise<Task | null> {
  const started = await call('tasks.start', { id: task.id, allowBypass: true, permissionMode: mode })
  if (started) keepTask(started)
  return started
}

export async function finishTask(id: string): Promise<boolean> {
  const task = await call('tasks.move', { id, status: 'done' })
  if (task) keepTask(task)
  return task !== null
}

export async function cancelTask(id: string): Promise<boolean> {
  const task = await call('tasks.cancel', { id })
  if (task) keepTask(task)
  return task !== null
}

// Whether a project is a git repo, which a worktree needs. Null when the computer cannot say, as one
// from before phones could ask; the choice then stays offered.
export async function isGitProject(path: string): Promise<boolean | null> {
  try {
    return (await connection?.call('projects.branches', { path }))?.git ?? null
  } catch {
    return null
  }
}

export async function readyAgents(): Promise<AgentKind[] | null> {
  const environment = await call('system.environment', {})
  if (!environment) return null
  return AGENT_KINDS.filter((agent) => {
    const readiness = agentReadiness(agent, environment, [], useSession.getState().providers)
    return ['ready', 'unknown-auth', 'authorize-on-use'].includes(readiness.state)
  })
}

// The way the desktop opens one: made without starting, started, then the first message.
// The models an agent offers a new chat; null when the computer cannot say, and the start then
// takes the agent's own.
// With a provider, the models it serves the agent; one that does not serve it leaves the agent on
// its own account, as core routes a handoff.
export async function agentCatalog(agent: AgentKind, modelProvider?: string | null): Promise<ChatCatalog | null> {
  return requestModelCatalog((params) => connection?.call('conversations.chatCatalog', params) ?? Promise.resolve(null), agent, modelProvider)
}

// Whether the computer takes a handoff from a phone.
export function canHandOff(): boolean {
  return canOperate() && (useSession.getState().welcome?.features.includes('mobile-handoff') ?? false)
}

// The chat goes on with another agent, which is handed what was said and the note. A running turn
// is stopped for it only with stopRunning; allowBypass as from the computer. A model or effort left
// out goes back to the agent's default, as shown, not to what it last ran here.
export async function handOff(id: string, options: {
  agent: AgentKind; note: string; stopRunning: boolean; permissionMode: ChatPermissionMode; model?: string; effort?: string; modelProvider?: string | null
}): Promise<boolean> {
  const done = await call('conversations.handoff', {
    id, agent: options.agent, note: options.note, stopRunning: options.stopRunning, allowBypass: true,
    permissionMode: options.permissionMode, model: options.model ?? null, effort: options.effort ?? null, ...(options.modelProvider !== undefined ? { modelProvider: options.modelProvider } : {})
  })
  if (done) useSession.setState((state) => ({ conversations: { ...state.conversations, [done.id]: done } }))
  return done !== null
}

let creatingConversation: { computer: string | null } | null = null

// A model or effort left out is the agent's own default.
function createParams(options: NewConversationOptions, requestId?: string, firstMessageRef?: string): RpcParams<'conversations.create'> {
  return {
    agent: options.agent, projectPaths: [...options.projectPaths], deferStart: true, allowBypass: true, permissionMode: options.permissionMode,
    ...(options.modelProvider ? { modelProvider: options.modelProvider } : {}),
    ...(options.model ? { model: options.model } : {}), ...(options.effort ? { effort: options.effort } : {}),
    ...(options.worktree ? { worktree: true, ...(firstMessageRef ? { firstMessageRef } : {}) } : {}), ...(requestId ? { requestId } : {})
  }
}

export function clearLegacyCreation(): void {
  const { pendingNewConversation: pending, current } = useSession.getState()
  const computer = computerOf()
  if (!computer || !pending || pending.id || pending.requestId || creatingConversation?.computer === current) return
  try {
    clearPendingCreation(computer)
    useSession.setState({ pendingNewConversation: null })
  } catch { say(t('newConversationRecoveryUnavailable')) }
}

export async function startConversation(options: NewConversationOptions): Promise<string | null> {
  const link = connection
  if (!link) { say(t('offline')); return null }
  if (link.welcome.access !== 'operate') { say(t('viewOnly')); return null }
  const { current, drafts, newProjectPaths, pendingNewConversation } = useSession.getState()
  const computer = computerOf()
  if (!computer || creatingConversation?.computer === current) return null
  let pending: PendingNewConversation | null
  try { pending = pendingNewConversation ?? loadPendingCreation(computer) } catch {
    say(t('newConversationRecoveryUnavailable'))
    return null
  }
  if (pending?.phase && pending.id) return pending.id
  const supportsRequest = link.welcome.features.includes('mobile-create-request')
  if (pending && !pending.id && (!pending.requestId || !supportsRequest)) {
    say(t(pending.requestId ? 'newConversationRecoveryUpgrade' : 'newConversationLegacyUnknown'))
    return null
  }
  if (pending && JSON.stringify(createParams(pending.options)) !== JSON.stringify(createParams(options))) {
    say(t('newConversationRetryOriginal'))
    return null
  }
  const draft = drafts[NEW_CONVERSATION_DRAFT]
  if (!draft?.text.trim()) return null
  if (draft.images.length > MAX_CHAT_IMAGES) { say(t('draftImagesFull', { count: MAX_CHAT_IMAGES })); return null }
  const needsVerification = pickedDraftFiles(draft).length > 0
  if (needsVerification && ((newProjectPaths && JSON.stringify(newProjectPaths) !== JSON.stringify(options.projectPaths)) ||
    hasOutOfScopeDraftFiles(draft, options.projectPaths))) { say(t('fileMentionProjectChanged')); return null }
  const creation = { computer: current }
  creatingConversation = creation
  const sameComputer = () => useSession.getState().current === current && computerOf()?.pairedAt === computer.pairedAt && useSession.getState().status !== 'revoked'
  let awaitingCreate = false
  const attempt = watchDraftAttempt(NEW_CONVERSATION_DRAFT, draft, link,
    () => JSON.stringify(useSession.getState().newProjectPaths ?? options.projectPaths), () => t('fileMentionProjectChanged'))
  let checkout: ReturnType<typeof watchDraftAttempt> | undefined
  try {
    if (needsVerification) {
      const issue = await verifyDraftFiles(link, draft, { kind: 'new', projectPaths: [...options.projectPaths] })
      if (!attempt.active()) return null
      if (issue) { say(issue); return null }
    }
    if (!pending) {
      pending = { requestId: supportsRequest ? randomUUID() : null, ref: randomUUID(), options, draft }
      savePendingCreation(computer, pending)
      if (!sameComputer()) return null
      useSession.setState({ pendingNewConversation: pending })
      if (!attempt.active()) {
        clearPendingCreation(computer)
        useSession.setState({ pendingNewConversation: null })
        return null
      }
    }
    if (!attempt.active()) return null
    const createdId = pending.id
    awaitingCreate = !createdId
    const created = createdId
      ? useSession.getState().conversations[createdId] ?? await link.call('conversations.get', { id: createdId })
      : await link.call('conversations.create', createParams(pending.options, pending.requestId ?? undefined, pending.ref ?? undefined))
    awaitingCreate = false
    if (!sameComputer()) return null
    pending = { ...pending, ...useSession.getState().pendingNewConversation, id: created.id }
    savePendingCreation(computer, pending)
    useSession.setState((state) => ({
      pendingNewConversation: pending,
      conversations: { ...state.conversations, [created.id]: state.conversations[created.id] ?? created }
    }))
    if (!attempt.active()) return null
    const transferDraft = (message: Draft): boolean => {
      const currentDrafts = useSession.getState().drafts
      if (currentDrafts[created.id]) { say(t('newConversationDraftExists')); return false }
      if (!pending) return false
      const transferred = { ...pending, ref: pending.ref ?? randomUUID(), phase: 'draft' as const, draft: message }
      savePendingCreation(computer, transferred)
      const { [NEW_CONVERSATION_DRAFT]: _first, ...remaining } = currentDrafts
      useSession.setState({ drafts: { ...remaining, [created.id]: message }, pendingNewConversation: transferred })
      return true
    }
    if (!needsVerification) {
      if (!transferDraft(draft)) return null
      submitDraft(created.id, true)
      return created.id
    }

    const startingWorkspace = workspaceKey(created.id)
    let startError: unknown
    try { await prepareDraftSession(link, created.id) } catch (error) { startError = error }
    if (!attempt.active()) return null
    const ready = useSession.getState().conversations[created.id]
    if (!ready || workspaceKey(created.id) !== startingWorkspace) { say(t('fileMentionWorkspaceChanged')); return null }
    const firstDraft = firstMessageDraft(draft, options.projectPaths, ready.workspacePath, ready.agent, ready.projectPaths)
    if (startError) {
      say(failure(startError))
      return transferDraft(firstDraft) ? created.id : null
    }
    checkout = watchDraftAttempt(NEW_CONVERSATION_DRAFT, draft, link, () => workspaceKey(created.id), () => t('fileMentionWorkspaceChanged'))
    const issue = await verifyDraftFiles(link, firstDraft, { kind: 'conversation', id: created.id }, ready.workspacePath, pending.ref ?? undefined)
    if (!attempt.active() || !checkout.active()) return null
    if (issue) { say(issue); return null }
    if (!transferDraft(firstDraft)) return null
    deliverDraft(created.id, firstDraft, true, true)
    return created.id
  } catch (error) {
    if (!sameComputer()) return null
    const refused = error instanceof RpcError && error.code !== RPC_ERROR.internal && error.reason !== 'mobile-create-result-unknown'
    const deleted = refused && pending?.id && error.reason === 'conversation-not-found'
    if ((awaitingCreate && refused && error.reason !== 'mobile-create-request-conflict') || deleted) {
      try {
        clearPendingCreation(computer)
        useSession.setState({ pendingNewConversation: null })
      } catch { say(t('newConversationRecoveryUnavailable')); return null }
    }
    if (awaitingCreate && !refused) say(t(pending?.requestId ? 'newConversationCreateUnknown' : 'newConversationLegacyUnknown'))
    else if (attempt.active()) say(failure(error))
    return null
  } finally {
    attempt.stop()
    checkout?.stop()
    if (creatingConversation === creation) creatingConversation = null
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

// A picked image into core's attachment store, as the desktop uploads one; its id to send with.
export async function uploadImage(base64: string): Promise<string | null> {
  const bytes = fromBase64(base64)
  const begun = await call('attachments.begin', { size: bytes.length })
  if (!begun) return null
  for (let offset = 0; offset < bytes.length; offset += ATTACHMENT_CHUNK_BYTES) {
    const data = toBase64(bytes.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES))
    if (!(await call('attachments.append', { uploadId: begun.uploadId, offset, data }))) return null
  }
  return (await call('attachments.commit', { uploadId: begun.uploadId }))?.id ?? null
}

const images = new Map<string, Promise<string | null>>()

// A chat image as a data URI, read from core in chunks; kept while the app runs.
export function imageUri(id: string): Promise<string | null> {
  const known = images.get(id)
  if (known) return known
  const loading = (async () => {
    const link = connection
    if (!link) return null
    const info = await link.call('attachments.stat', { id })
    const parts: Uint8Array[] = []
    for (let offset = 0; offset < info.size; offset += ATTACHMENT_CHUNK_BYTES) {
      parts.push(fromBase64((await link.call('attachments.read', { id, offset, length: Math.min(ATTACHMENT_CHUNK_BYTES, info.size - offset) })).data))
    }
    const whole = new Uint8Array(info.size)
    let at = 0
    for (const part of parts) {
      whole.set(part, at)
      at += part.length
    }
    return `data:${info.mime};base64,${toBase64(whole)}`
  })().catch(() => {
    images.delete(id)
    return null
  })
  images.set(id, loading)
  return loading
}

// Pairing: the handshake, then the user's answer on the computer; the code to show meanwhile.
export async function pair(text: string, onCode: (code: string) => void, route: Extract<Route, { name: 'pair' }>, screen?: AbortSignal): Promise<string | null> {
  const code = decodePairingCode(text)
  if (!code) return t('notAPairingCode')
  if (!key) return t('notAPairingCode')
  if (forgetting.has(code.key) || screen?.aborted || useNavigation.getState().stack.at(-1) !== route) return t('pairingCancelled')
  pairing?.cancel()
  const abort = new AbortController()
  const cancel = () => {
    if (pairing === pending) pairing = null
    abort.abort()
  }
  const pending = { computer: code.key, cancel }
  pairing = pending
  const unwatch = useNavigation.subscribe(({ stack }) => { if (stack.at(-1) !== route) cancel() })
  screen?.addEventListener('abort', cancel, { once: true })
  try {
    const link = await connectMobile({
      urls: urls({ hosts: code.hosts, port: code.port, bridges: code.bridges ?? [] }), mode: 'pair', staticKey: key, computerKey: base64Url.decode(code.key),
      pairing: { id: code.pairing, psk: base64Url.decode(code.psk) }, hello: hello(),
      onPairingCode: (value) => { if (pairing === pending) onCode(value) }, unsupportedItemText: t('unsupported'),
      signal: abort.signal, schedule: scheduleLink
    })
    if (pairing !== pending) {
      link.close()
      return t('pairingCancelled')
    }
    pairing = null
    clearConversationNotices()
    closeLink()
    stopBackground()
    const computer: Computer = {
      key: code.key, name: link.welcome.computer, port: code.port, hosts: code.hosts, bridges: code.bridges ?? [], deviceId: link.welcome.deviceId,
      access: link.welcome.access, pairedAt: Date.now(), lastOnlineAt: Date.now()
    }
    void updateComputers((computers) => [computer, ...computers.filter((each) => each.key !== code.key)]).catch(() => say(t('settingsSaveFailed')))
    watched.clear()
    opened.length = 0
    useSession.setState({ current: code.key, status: 'connecting', welcome: null, conversations: {}, tasks: {}, chats: {}, providers: [], usage: null, drafts: {}, savedFollowups: new Set(), newProjectPaths: null, pendingNewConversation: null, deliveries: {} })
    startBackgroundConnection()
    if (mayConnect()) void connected(link, computer)
    else {
      link.close()
      useSession.setState({ status: 'offline' })
    }
    reset({ name: 'conversations' })
    return null
  } catch (error) {
    if (abort.signal.aborted) return t('pairingCancelled')
    const reason = error instanceof MobileConnectError ? error.message : error instanceof Error ? error.message : String(error)
    return t('pairingFailed', { reason })
  } finally {
    unwatch()
    screen?.removeEventListener('abort', cancel)
    if (pairing === pending) pairing = null
  }
}

async function unregisterPush(link: MobileConnection): Promise<void> {
  if (!link.welcome.features.includes('mobile-push')) return
  let cancelDeadline = () => {}
  const deadline = new Promise<void>((resolve) => { cancelDeadline = scheduleLink(resolve, 10_000) })
  try {
    await Promise.race([link.call('mobile.setPush', { subscription: null }).catch(() => {}), deadline])
  } finally {
    cancelDeadline()
  }
}

export async function forget(computerKey: string): Promise<void> {
  if (forgetting.has(computerKey)) return
  forgetting.add(computerKey)
  const current = useSession.getState().current === computerKey
  const forgotten = useSession.getState().computers.find((computer) => computer.key === computerKey)
  if (pairing?.computer === computerKey) pairing.cancel()
  // Keep the old transport only long enough to unregister on the computer.
  const link = current ? detachLink() : null
  const closed = link ? unregisterPush(link).finally(() => link.close()) : undefined
  // Closing can finish before the queued write. Observe failures until the final await.
  void closed?.catch(() => {})
  try {
    clearConversationNotices(computerKey)
    if (current) {
      stopBackground()
      useSession.setState({ current: null, status: 'idle', welcome: null, conversations: {}, tasks: {}, chats: {}, providers: [], usage: null, drafts: {}, savedFollowups: new Set(), newProjectPaths: null, pendingNewConversation: null, deliveries: {} })
    }
    const saved = updateComputers((computers) => computers.filter((each) => each.key !== computerKey))
    try {
      forgetPush(computerKey)
      dropCache(computerKey)
      if (forgotten) {
        clearPendingCreation(forgotten)
        clearFirstFollowups(forgotten)
      }
    } finally {
      await saved
    }
  } finally {
    try {
      await closed
    } finally {
      forgetting.delete(computerKey)
    }
  }
}

export function dismissNotice(): void {
  useSession.setState({ notice: null })
}
