import * as SecureStore from 'expo-secure-store'
import { File, Paths } from 'expo-file-system'
import { AgentKind, ChatPermissionMode, ChatReference, base64Url, MobileAccess, type ChatItem, type Conversation } from '@antumi/protocol'
import { generateKeyPair, keyPairFromPrivate, type NoiseKeyPair } from '@antumi/protocol/mobile'
import { z } from 'zod'
import type { Draft } from './session'

// What the phone keeps. Its key and the computers it paired with go in the Keystore / Keychain,
// this device only, never into a backup: a new phone pairs again. Conversations seen lately are
// cached in the app's own files, for reading while offline, and go when a computer is forgotten.

const SECURE: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }

export const Computer = z.object({
  // The computer's public key, base64url: who it is.
  key: z.string(),
  name: z.string(),
  port: z.number().int(),
  hosts: z.array(z.string()),
  // Full ws:// URLs through the computer's bridge; none saved before there were bridges.
  bridges: z.array(z.string()).catch([]),
  deviceId: z.string().nullable(),
  access: MobileAccess.nullable(),
  pairedAt: z.number(),
  lastOnlineAt: z.number().nullable(),
  paused: z.enum(['disconnected', 'revoked']).optional()
})
export type Computer = z.infer<typeof Computer>

const Settings = z.object({
  lock: z.boolean().catch(false),
  backgroundConnection: z.boolean().catch(false),
  conversationAlerts: z.boolean().catch(false),
  defaultProviders: z.record(z.string(), z.record(z.string(), z.string().nullable())).optional()
})
export type Settings = z.infer<typeof Settings>

// When the app last asked GitHub for a newer version, what it found, and the one the user waved away.
const UpdateCheck = z.object({
  checkedAt: z.number().catch(0),
  found: z.object({ version: z.string(), url: z.string() }).nullable().catch(null),
  dismissed: z.string().nullable().catch(null)
})
export type UpdateCheck = z.infer<typeof UpdateCheck>

export async function loadUpdateCheck(): Promise<UpdateCheck> {
  const saved = await SecureStore.getItemAsync('update-check', SECURE)
  try {
    return UpdateCheck.parse(saved ? JSON.parse(saved) : {})
  } catch {
    return { checkedAt: 0, found: null, dismissed: null }
  }
}

export async function saveUpdateCheck(check: UpdateCheck): Promise<void> {
  await SecureStore.setItemAsync('update-check', JSON.stringify(check), SECURE)
}

export async function phoneKey(): Promise<NoiseKeyPair> {
  const saved = await SecureStore.getItemAsync('phone-key', SECURE)
  if (saved) return keyPairFromPrivate(base64Url.decode(saved))
  const key = generateKeyPair()
  await SecureStore.setItemAsync('phone-key', base64Url.encode(key.privateKey), SECURE)
  return key
}

export async function loadComputers(): Promise<Computer[]> {
  const saved = await SecureStore.getItemAsync('computers', SECURE)
  if (!saved) return []
  try {
    const parsed = z.array(Computer).safeParse(JSON.parse(saved))
    return parsed.success ? parsed.data : []
  } catch {
    return []
  }
}

export async function saveComputers(computers: readonly Computer[]): Promise<void> {
  await SecureStore.setItemAsync('computers', JSON.stringify(computers), SECURE)
}

export async function loadSettings(): Promise<Settings> {
  const saved = await SecureStore.getItemAsync('settings', SECURE)
  try {
    return Settings.parse(saved ? JSON.parse(saved) : {})
  } catch {
    return Settings.parse({})
  }
}

export async function saveSettings(settings: Settings): Promise<void> {
  await SecureStore.setItemAsync('settings', JSON.stringify(settings), SECURE)
}

const NewConversationOptions = z.object({
  agent: AgentKind, projectPaths: z.array(z.string()), worktree: z.boolean(), permissionMode: ChatPermissionMode,
  model: z.string().optional(), effort: z.string().optional(), modelProvider: z.string().nullable().optional()
})
export type NewConversationOptions = Omit<z.infer<typeof NewConversationOptions>, 'projectPaths'> & { projectPaths: readonly string[] }

const StoredDraft = z.object({
  text: z.string(),
  images: z.array(z.object({ id: z.string(), width: z.number(), height: z.number() })),
  references: z.array(ChatReference.extend({
    fileSelection: z.object({ identity: z.string(), root: z.string(), workspace: z.string().nullable(), source: z.string().optional() }).optional()
  })).optional()
})

const Creation = z.object({
  requestId: z.string().uuid().nullable(),
  id: z.string().uuid().optional(),
  ref: z.string().uuid().optional(),
  phase: z.enum(['draft', 'submitting', 'undelivered']).optional(),
  attempt: z.string().uuid().optional(),
  options: NewConversationOptions,
  draft: StoredDraft
})
export type PendingNewConversation = {
  requestId: string | null
  id?: string
  ref?: string
  phase?: 'draft' | 'submitting' | 'undelivered'
  attempt?: string
  options: NewConversationOptions
  draft: Draft
}

const CreationSnapshot = Creation.extend({ revision: z.number().int().nonnegative().default(0) })

const FollowupSnapshot = z.object({ drafts: z.record(z.string().uuid(), StoredDraft), revision: z.number().int().nonnegative() })

function draftFiles(computer: Computer, prefix: 'create' | 'followups'): [File, File] {
  const name = `${prefix}-${computer.key.slice(0, 43)}-${computer.pairedAt}`
  return [new File(Paths.document, `${name}.json`), new File(Paths.document, `${name}.alternate.json`)]
}

function latestSnapshot<T extends { revision: number }>(files: readonly File[], schema: z.ZodType<T>) {
  let latest: { file: File; value: T } | null = null
  let unreadable: unknown
  for (const file of files) {
    if (!file.exists) continue
    try {
      const value = schema.parse(JSON.parse(file.textSync()))
      if (!latest || value.revision > latest.value.revision) latest = { file, value }
    } catch (error) { unreadable = error }
  }
  if (!latest && unreadable) throw unreadable
  return latest
}

export function loadPendingCreation(computer: Computer): PendingNewConversation | null {
  const latest = latestSnapshot(draftFiles(computer, 'create'), CreationSnapshot)
  if (!latest) return null
  const { revision: _revision, ...creation } = latest.value
  return creation
}

export function savePendingCreation(computer: Computer, creation: PendingNewConversation): void {
  writeSnapshot(draftFiles(computer, 'create'), CreationSnapshot, {
    ...creation, options: { ...creation.options, projectPaths: [...creation.options.projectPaths] }
  })
}

function writeSnapshot<T extends { revision: number }>(files: [File, File], schema: z.ZodType<T>, snapshot: Omit<T, 'revision'>): void {
  const latest = latestSnapshot(files, schema)
  // Keep the previous complete snapshot if Android kills the process during a write.
  const destination = latest?.file === files[0] ? files[1] : files[0]
  destination.writeSync(JSON.stringify({ ...snapshot, revision: (latest?.value.revision ?? 0) + 1 }))
}

export function clearPendingCreation(computer: Computer): void {
  const files = draftFiles(computer, 'create')
  let latest: File | undefined
  try { latest = latestSnapshot(files, CreationSnapshot)?.file } catch { /* explicitly discarding the record */ }
  for (const file of files) if (file !== latest && file.exists) file.delete()
  if (latest?.exists) latest.delete()
}

export function loadFirstFollowups(computer: Computer): Record<string, Draft> {
  return latestSnapshot(draftFiles(computer, 'followups'), FollowupSnapshot)?.value.drafts ?? {}
}

export function saveFirstFollowup(computer: Computer, id: string, draft: Draft): void {
  const drafts = loadFirstFollowups(computer)
  if (draft.text || draft.images.length) drafts[id] = draft
  else delete drafts[id]
  writeSnapshot(draftFiles(computer, 'followups'), FollowupSnapshot, { drafts })
}

export function clearFirstFollowups(computer: Computer): void {
  for (const file of draftFiles(computer, 'followups')) if (file.exists) file.delete()
}

// The last few conversations opened, with their latest items, per computer.
const Cache = z.object({
  conversations: z.array(z.unknown()),
  chats: z.record(z.string(), z.object({ items: z.array(z.unknown()) }))
})
export type CachedChats = { conversations: Conversation[]; chats: Record<string, ChatItem[]> }

const CACHED_CHATS = 5
const CACHED_ITEMS = 100

function cacheFile(computerKey: string): File {
  // The key's own characters are base64url, safe in a file name.
  return new File(Paths.document, `cache-${computerKey.slice(0, 43)}.json`)
}

export async function readCache(computerKey: string, parse: { conversation(raw: unknown): Conversation | null; item(raw: unknown): ChatItem | null }): Promise<CachedChats> {
  const file = cacheFile(computerKey)
  if (!file.exists) return { conversations: [], chats: {} }
  try {
    const cache = Cache.parse(JSON.parse(await file.text()))
    return {
      conversations: cache.conversations.flatMap((raw) => parse.conversation(raw) ?? []),
      chats: Object.fromEntries(Object.entries(cache.chats).map(([id, chat]) => [id, chat.items.flatMap((raw) => parse.item(raw) ?? [])]))
    }
  } catch {
    return { conversations: [], chats: {} }
  }
}

export async function writeCache(computerKey: string, conversations: readonly Conversation[], chats: Readonly<Record<string, readonly ChatItem[]>>, opened: readonly string[]): Promise<void> {
  const kept = opened.slice(-CACHED_CHATS).filter((id) => chats[id])
  const body = {
    conversations,
    chats: Object.fromEntries(kept.map((id) => [id, { items: chats[id]!.slice(-CACHED_ITEMS) }]))
  }
  await cacheFile(computerKey).write(JSON.stringify(body))
}

export function dropCache(computerKey: string): void {
  const file = cacheFile(computerKey)
  if (file.exists) file.delete()
}
