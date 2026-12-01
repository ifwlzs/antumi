import { appendFileSync, mkdirSync, openSync, readFileSync, closeSync, fstatSync, ftruncateSync, readSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { z } from 'zod'
import { ChatReference, ChatImage, ChatItem, ChatOption, AgentKind, ProjectFileTarget } from '@antumi/protocol'
import type { ChatRecord } from './chat-driver'

const Level = z.enum(['info', 'warning', 'error']).catch('info')
const Images = z.array(ChatImage).optional()
// Keep an unreadable proof marked so replay cannot treat it as a legacy message.
const PhoneFiles = z.object({
  deviceId: z.string(),
  pairedAt: z.number(),
  ref: z.string().optional(),
  workspace: z.string().min(1),
  agent: AgentKind,
  targets: z.array(ProjectFileTarget),
  sources: z.array(z.object({ project: z.string(), targets: z.array(ProjectFileTarget).min(1) }))
}).refine(({ targets, sources }) => targets.length > 0 || sources.length > 0).nullable().catch(null).optional()
const LogLine = z.discriminatedUnion('dir', [
  z.object({ dir: z.literal('receipt'), at: z.number(), ref: z.string() }),
  z.object({ dir: z.literal('undelivered'), at: z.number(), ref: z.string() }),
  z.object({ dir: z.literal('retry'), at: z.number(), noticeId: z.string(), ref: z.string() }),
  // end: the output offset just past this frame's line, so a restart knows where to pick up.
  z.object({ dir: z.literal('in'), at: z.number(), frame: z.unknown(), end: z.number().optional() }),
  z.object({ dir: z.literal('out'), at: z.number(), frame: z.unknown(), ref: z.string().optional(), images: Images, references: z.array(ChatReference).optional(), strict: z.boolean().optional(), dequeue: z.boolean().optional(), phoneFiles: PhoneFiles, deliveryAttempt: z.string().optional(), literalSlashPrompt: z.boolean().optional() }),
  z.object({
    dir: z.literal('note'),
    at: z.number(),
    level: Level,
    text: z.string(),
    id: z.string().optional(),
    // retryCursorTurn is what logs written before the action was renamed carry.
    action: z.object({ kind: z.enum(['retryTurn', 'retryCursorTurn']).transform(() => 'retryTurn' as const), userItemId: z.string(), stop: z.boolean().optional(), sync: z.boolean().optional() }).nullable().optional()
  }),
  z.object({ dir: z.literal('option'), at: z.number(), option: ChatOption, value: z.string() }),
  z.object({ dir: z.literal('queue'), at: z.number(), text: z.string().nullable(), ref: z.string().optional(), images: Images, references: z.array(ChatReference).optional(), release: z.boolean().optional(), held: z.boolean().optional(), before: z.string().optional(), move: z.enum(['up', 'down']).optional(), edit: z.boolean().optional(), phoneFiles: PhoneFiles, deliveryAttempt: z.string().optional(), literalSlashPrompt: z.boolean().optional() }),
  z.object({ dir: z.literal('exit'), at: z.number(), code: z.number().nullable(), stderr: z.string() }),
  z.object({ dir: z.literal('item'), at: z.number(), item: ChatItem }),
  z.object({
    dir: z.literal('ask'),
    at: z.number(),
    requestId: z.string(),
    ask: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('browser-host'), host: z.string(), url: z.string() }),
      z.object({ kind: z.literal('terminal-run'), command: z.string(), cwd: z.string() }),
      z.object({ kind: z.literal('pull-request'), title: z.string(), detail: z.string() })
    ])
  }),
  z.object({
    dir: z.literal('answer'),
    at: z.number(),
    requestId: z.string(),
    resolution: z.enum(['allowed', 'allowedForSession', 'denied', 'cancelled']).catch('cancelled'),
    message: z.string().optional(),
    chosen: z.string().optional()
  })
])

export type LoggedRecord = ChatRecord & { end?: number }

export function parseChatRecord(line: string): LoggedRecord | null {
  try {
    const parsed = LogLine.safeParse(JSON.parse(line))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

// A chat stage's record of what passed between Antumi and the agent, one JSON line each. It is
// the stage's history: the chat view is rebuilt from it, so it is written before anything acts on it.
export class ChatLog {
  private ready = false

  constructor(readonly file: string) {}

  static of(sessionsRoot: string, conversationId: string, stageId: string): ChatLog {
    return new ChatLog(path.join(sessionsRoot, conversationId, 'stages', `${stageId}.jsonl`))
  }

  read(strict = false): { records: LoggedRecord[]; end: number } {
    let text: string
    try {
      text = readFileSync(this.file, 'utf8')
    } catch (error) {
      if (strict && !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      return { records: [], end: 0 }
    }
    const records = text.split('\n').flatMap((line) => {
      if (!line.trim()) return []
      const record = parseChatRecord(line)
      if (strict && !record) throw new Error('Unreadable chat record')
      return record ? [record] : []
    })
    const end = records.reduce((max, record) => (record.dir === 'in' && record.end !== undefined ? Math.max(max, record.end) : max), 0)
    return { records, end }
  }

  append(records: readonly LoggedRecord[]): void {
    if (records.length === 0) return
    if (!this.ready) {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      this.dropTornLine()
      this.ready = true
    }
    appendFileSync(this.file, records.map((record) => `${JSON.stringify(record)}\n`).join(''), { mode: 0o600 })
  }

  // Imported stages have no process or output offset; their ordered snapshot can be replaced.
  replaceImported(records: readonly LoggedRecord[]): void {
    if (records.some((record) => record.dir !== 'item')) throw new Error('an imported snapshot contains only items')
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const temporary = `${this.file}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, records.map((record) => `${JSON.stringify(record)}\n`).join(''), { mode: 0o600, flag: 'wx' })
      renameSync(temporary, this.file)
    } finally { rmSync(temporary, { force: true }) }
  }

  // A crash mid-write leaves half a line; appending after it would glue two records together.
  private dropTornLine(): void {
    let fd: number
    try {
      fd = openSync(this.file, 'r+')
    } catch {
      return
    }
    try {
      const size = fstatSync(fd).size
      if (size === 0) return
      const last = Buffer.alloc(1)
      readSync(fd, last, 0, 1, size - 1)
      if (last[0] === 0x0a) return
      const content = readFileSync(this.file)
      ftruncateSync(fd, content.lastIndexOf(0x0a) + 1)
    } finally {
      closeSync(fd)
    }
  }
}
