import type { AgentKind } from './agent'
import { agentDescriptor } from './agents'
import type { ChatReferenceTarget } from './chat-reference'
import { conversationReference } from './conversation-reference'
import type { ProjectFileMatch } from './project-files'

// The @word the caret is in: an @ not right after a letter or digit of a word (an address like
// me@host is no mention, but Chinese runs straight into one: 看看@README), what follows it up to the
// caret being the query, and the whole word being what a pick replaces.
export type MentionRange = { start: number; end: number; query: string }

export function mentionQuery(text: string, caret: number): MentionRange | null {
  const match = /(?:^|[^\w.-])@(\S*)$/.exec(text.slice(0, caret))
  if (!match) return null
  const query = match[1] ?? ''
  const rest = /^\S*/.exec(text.slice(caret))?.[0] ?? ''
  return { start: caret - query.length - 1, end: caret + rest.length, query }
}

// What a mention points at. `relative` is set only inside the agent's working folder, where the
// shorter path reads the same to it.
export function fileTarget(match: ProjectFileMatch, cwd: string | null): ChatReferenceTarget {
  return { kind: match.kind, path: match.path, relative: match.root === cwd ? match.relative : null }
}

// Claude Code reads `@path` itself, attaching the file (a folder's listing); Codex has no file
// mentions, so it gets the path to read. A project is only named, for either. A long paste is a
// path for every agent: attached whole, it would be the long message it was taken out of.
export function mentionText(target: ChatReferenceTarget, agent: AgentKind): string {
  if (target.kind === 'conversation') return conversationReference(target.id, target.title)
  if (target.kind === 'agent') return `@${target.name}`
  if (target.kind === 'squad') return conversationReference(target.id, `@${target.name}`).replace('antumi://conversation/', 'antumi://squad/')
  const shown = target.relative ?? target.path
  const written = target.kind === 'directory' ? `${shown}/` : shown
  const spaced = /\s/.test(written)
  if (agentDescriptor(agent).capabilities.pathMentions && target.kind !== 'project' && !(target.kind === 'file' && target.pasted)) return spaced ? `@"${written}"` : `@${written}`
  return spaced ? `\`${written}\`` : written
}

// The text with the mention word replaced, and where the caret goes: past the space after it, so
// the menu does not open again on what was just put in. A folder being opened gets no space after.
// A space goes before it too where it follows other text: Claude takes @ only as a word's start.
export function insertMention(text: string, range: MentionRange, inserted: string, closing: boolean): { text: string; caret: number } {
  const before = text.slice(0, range.start)
  const lead = before === '' || /\s$/.test(before) ? before : `${before} `
  const after = text.slice(range.end)
  if (!closing) return { text: lead + inserted + after, caret: lead.length + inserted.length }
  const spaced = /^\s/.test(after) ? after : ` ${after}`
  return { text: lead + inserted + spaced, caret: lead.length + inserted.length + 1 }
}
