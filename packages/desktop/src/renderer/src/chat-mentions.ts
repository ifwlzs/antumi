import { t } from './i18n'
import { agentDescriptor, chatReferencesFor, insertMention, mentionText, spliceChatReferences as spliceMentions, type MentionRange, type ChatReference, type ChatReferenceTarget, type AgentKind, type Conversation } from '@antumi/protocol'

const MAX_PROJECTS = 8
// What a copy out of the input carries beside its text: the mentions in it.
export const CLIPBOARD_TYPE = 'application/x-antumi-references'

// The stand-in path of a long paste a draft holds until its conversation exists to keep it.
const HELD_PASTE = 'antumi-held-paste:'
export const heldPastePath = (id: string) => `${HELD_PASTE}${id}`
export const isHeldPaste = (target: MentionTarget) => target.kind === 'file' && target.path.startsWith(HELD_PASTE)

export type MentionTarget = ChatReferenceTarget
export { fileTarget, insertMention, mentionQuery, mentionText, type MentionRange } from '@antumi/protocol'

// A file or folder dropped on the input, by its path on disk.
export function pathTarget(path: string, kind: 'file' | 'directory', cwd: string | null): MentionTarget {
  const inside = cwd !== null && (path.startsWith(`${cwd}/`) || path.startsWith(`${cwd}\\`))
  return { kind, path, relative: inside ? path.slice(cwd.length + 1) : null }
}

// A pick as the input holds it: its short name over [start, end) of the text, and what
// it stands for, written out for the agent only as the message goes (see writeMentions).
export type Mention = ChatReference
export type MentionedText = { text: string; mentions: readonly Mention[] }

// The name a pick shows in the input: the file's, folder's or project's own, a folder's with a slash.
export function mentionLabel(target: MentionTarget): string {
  if (target.kind === 'agent' || target.kind === 'squad') return target.name
  if (target.kind === 'conversation') return target.title.replace(/\s+/g, ' ').trim() || target.id
  if (target.kind === 'file' && target.pasted) return t('chatMentions.pastedText', { lines: target.pasted.lines })
  const name = target.path.split(/[\\/]/).filter(Boolean).at(-1) ?? target.path
  return target.kind === 'directory' ? `${name}/` : name
}

// The mentions carried from one text to the next, the change found between their common ends. A
// caret after the change (where typing leaves it) settles which of a run of equal characters was
// the one typed: the change ends at the caret, not further along.
export function shiftMentions(mentions: readonly Mention[], before: string, after: string, caret: number | null): Mention[] {
  if (mentions.length === 0 || before === after) return [...mentions]
  const most = Math.min(before.length, after.length)
  const suffixLimit = caret === null ? most : Math.max(0, Math.min(most, after.length - caret))
  let suffix = 0
  while (suffix < suffixLimit && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++
  let prefix = 0
  while (prefix < most - suffix && before[prefix] === after[prefix]) prefix++
  return spliceMentions(mentions, prefix, before.length - suffix, after.length - suffix - prefix)
}

// The input with the @word replaced by a pick's name, as insertMention places text, and where the
// caret goes.
export function placeMention(value: MentionedText, range: MentionRange, target: MentionTarget): { value: MentionedText; caret: number } {
  const label = mentionLabel(target)
  const placed = insertMention(value.text, range, label, true)
  const start = placed.caret - 1 - label.length
  const kept = spliceMentions(value.mentions, range.start, range.end, placed.text.length - value.text.length + (range.end - range.start))
  const mentions = [...kept, { start, end: start + label.length, target }].sort((a, b) => a.start - b.start)
  return { value: { text: placed.text, mentions }, caret: placed.caret }
}

// The input with picks put over [from, to), one after another as placeMention spaces them, and
// where the caret goes: past the last.
export function placeTargets(value: MentionedText, from: number, to: number, targets: readonly MentionTarget[]): { value: MentionedText; caret: number } {
  let placed = { value, caret: from }
  let range: MentionRange = { start: from, end: to, query: '' }
  for (const target of targets) {
    placed = placeMention(placed.value, range, target)
    range = { start: placed.caret, end: placed.caret, query: '' }
  }
  return placed
}

// The message as the agent reads it: each name written out as mentionText has it, set apart from
// text running into it, since Claude takes an @path to the next space.
export function writeMentionedText(value: MentionedText, agent: AgentKind): { text: string; references: ChatReference[] } {
  let written = ''
  const references: ChatReference[] = []
  let at = 0
  for (const mention of [...value.mentions].sort((a, b) => a.start - b.start)) {
    written += value.text.slice(at, mention.start)
    const next = value.text[mention.end]
    const lead = written === '' || /\s$/.test(written) ? '' : ' '
    const trail = next === undefined || /\s/.test(next) ? '' : ' '
    written += lead
    const start = written.length
    written += mentionText(mention.target, agent)
    references.push({ start, end: written.length, target: mention.target })
    written += trail
    at = mention.end
  }
  return { text: written + value.text.slice(at), references }
}

export function writeMentions(value: MentionedText, agent: AgentKind): string {
  return writeMentionedText(value, agent).text
}

export function messageReferences(written: { text: string; references: readonly ChatReference[] }, message: string): ChatReference[] {
  return chatReferencesFor(written.text, message, written.references)
}

// Restore short names when a queued message or fork is put back into the composer.
export function readMentionedText(text: string, references: readonly ChatReference[] = []): MentionedText {
  let shown = ''
  let at = 0
  const mentions: Mention[] = []
  for (const reference of references) {
    shown += text.slice(at, reference.start)
    const start = shown.length
    shown += mentionLabel(reference.target)
    mentions.push({ start, end: shown.length, target: reference.target })
    at = reference.end
  }
  return { text: shown + text.slice(at), mentions }
}

// Where a caret come to rest inside a mention (a click, a word's step) goes, as a mention is one
// piece: to its nearer end.
export function caretOutside(mentions: readonly Mention[], caret: number): number {
  const inside = mentions.find((mention) => mention.start < caret && caret < mention.end)
  if (!inside) return caret
  return caret - inside.start <= inside.end - caret ? inside.start : inside.end
}

// The mention a step from the caret (forward: to the right) would go into, which an arrow key steps
// over and Backspace or Delete takes whole.
export function mentionBeside(mentions: readonly Mention[], caret: number, forward: boolean): Mention | null {
  return mentions.find((mention) => (forward ? mention.start : mention.end) === caret) ?? null
}

// The text in runs for drawing: each a mention's name, part of what an input method is composing
// (`composing`, which the input marks itself only while its own text shows), or neither.
export type MarkedRun = { text: string; mention: boolean; composing: boolean }

export function markedRuns(text: string, mentions: readonly Mention[], composing: { start: number; end: number } | null): MarkedRun[] {
  const clamp = (at: number) => Math.max(0, Math.min(text.length, at))
  const edges = new Set([0, text.length])
  for (const mention of mentions) edges.add(clamp(mention.start)).add(clamp(mention.end))
  if (composing) edges.add(clamp(composing.start)).add(clamp(composing.end))
  const sorted = [...edges].sort((a, b) => a - b)
  const runs: MarkedRun[] = []
  for (let index = 0; index < sorted.length - 1; index++) {
    const from = sorted[index]!
    const to = sorted[index + 1]!
    if (from === to) continue
    runs.push({
      text: text.slice(from, to),
      mention: mentions.some((mention) => mention.start <= from && to <= mention.end),
      composing: composing !== null && composing.start <= from && to <= composing.end
    })
  }
  return runs
}

// Projects whose folder name starts with the query, then those with it anywhere in their path.
export function matchProjects(paths: readonly string[], query: string): string[] {
  const needle = query.toLowerCase()
  const rank = (projectPath: string) => {
    const name = (projectPath.split(/[\\/]/).filter(Boolean).at(-1) ?? projectPath).toLowerCase()
    if (name.startsWith(needle)) return 0
    return projectPath.toLowerCase().includes(needle) ? 1 : -1
  }
  return paths
    .map((projectPath, index) => ({ projectPath, index, rank: rank(projectPath) }))
    .filter((each) => each.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, MAX_PROJECTS)
    .map((each) => each.projectPath)
}

// Match only conversations history_read can resolve; private member chats belong to their owner.
export function matchConversations(conversations: readonly Conversation[], query: string, self?: string): Conversation[] {
  const needle = query.toLocaleLowerCase()
  return conversations.filter((conversation) => conversation.id !== self && !conversation.taskId && !conversation.discussionId
    && !conversation.squadRunId && !conversation.parentConversationId && !conversation.helperOf
    && `${conversation.title} ${conversation.id} ${agentDescriptor(conversation.agent).label} ${conversation.projectPaths.join(' ')}`.toLocaleLowerCase().includes(needle))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    .slice(0, 50)
}
