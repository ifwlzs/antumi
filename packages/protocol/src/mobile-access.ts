import type { MobileAccess } from './mobile'
import type { RpcMethod, RpcNotificationName } from './rpc'

// What a phone may call, and with which access (docs/MOBILE.md, 手机能调用什么). Core checks every
// request of a phone's connection against it before any handler runs; a method missing here is
// refused, so a new RPC stays off phones until it is added. The list says which features a phone
// gets, not a security boundary: a phone that operates drives the agents as the desktop does.
export const MOBILE_METHODS: Partial<Record<RpcMethod, MobileAccess>> = {
  'conversations.list': 'view',
  'conversations.get': 'view',
  'conversations.watchChat': 'view',
  'conversations.unwatchChat': 'view',
  'conversations.chatItems': 'view',
  'conversations.messages': 'view',
  'conversations.search': 'view',
  'conversations.chatCatalog': 'view',
  'conversations.configuration': 'view',
  'modelProviders.list': 'view',
  'attachments.stat': 'view',
  'attachments.read': 'view',
  'tasks.list': 'view',
  'usage.list': 'view',
  'projects.recent': 'view',
  'system.environment': 'view',
  // A conversation's to-dos, as its inspector shows them on the computer.
  'todos.list': 'view',
  // A phone that only views is told of conversations too.
  'mobile.pushKey': 'view',
  'mobile.setPush': 'view',
  'conversations.respond': 'operate',
  'conversations.send': 'operate',
  'conversations.recoverFirstSend': 'operate',
  'conversations.cancelQueued': 'operate',
  'conversations.sendQueued': 'operate',
  'conversations.retryTurn': 'operate',
  'conversations.interrupt': 'operate',
  // One piece of background work, apart from the turn, as from the computer's working line.
  'conversations.stopBackground': 'operate',
  // Ticking a to-do off, or back on; adding, editing and removing stay on the computer.
  'todos.check': 'operate',
  'conversations.continue': 'operate',
  'conversations.setOption': 'operate',
  'conversations.setModelProvider': 'operate',
  // A free conversation only, as on the computer (core refuses a task's chat).
  'conversations.handoff': 'operate',
  'conversations.setArchived': 'operate',
  'conversations.delete': 'operate',
  // A reply put into the user's language by the conversation's agent: it runs a model, so not
  // on a phone that only views.
  'conversations.translate': 'operate',
  // Only in projects already among the recent ones (core checks the paths), as is the next.
  'conversations.create': 'operate',
  'conversations.searchProjectFiles': 'operate',
  'conversations.validateProjectFiles': 'operate',
  // Whether a project is a git repo, for offering a worktree.
  'projects.branches': 'operate',
  // Also only in recent projects, and without a squad (core checks).
  'tasks.create': 'operate',
  // In the mode the task keeps, as a start from its details on the computer.
  'tasks.start': 'operate',
  'tasks.resumeChat': 'operate',
  // Only ever to done (manualMoves).
  'tasks.move': 'operate',
  'tasks.cancel': 'operate',
  'attachments.begin': 'operate',
  'attachments.append': 'operate',
  'attachments.commit': 'operate'
}

export const MOBILE_NOTIFICATIONS: ReadonlySet<RpcNotificationName> = new Set<RpcNotificationName>([
  'modelProviders.changed',
  'conversations.changed',
  'conversations.workFailed',
  'conversations.deleted',
  'conversations.chatItems',
  'conversations.chatDelta',
  'tasks.changed',
  'tasks.reviewReady',
  'tasks.deleted',
  'usage.changed',
  'todos.changed'
])

// Whether a device with this access may call the method.
export function mobileMayCall(method: RpcMethod, access: MobileAccess): boolean {
  const needs = MOBILE_METHODS[method]
  return needs !== undefined && (needs === 'view' || access === 'operate')
}
