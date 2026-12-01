import { fileTarget, insertMention, mentionText, spliceChatReferences, validChatReferences, type AgentKind, type ChatReference, type MentionRange, type ScopedProjectFileMatch, type ProjectFileTarget, RPC_ERROR, RpcError, type RpcParams } from '@antumi/protocol'
import type { MobileConnection } from '@antumi/protocol/mobile'
import { t } from './i18n'
import type { Draft } from './session'

export type FileMentionScope = RpcParams<'conversations.searchProjectFiles'>['scope']
export type DraftSelection = { start: number; end: number }
export type DraftReference = ChatReference & { fileSelection?: { identity: string; root: string; workspace: string | null; source?: string } }

export function pickedDraftFiles(draft: Draft) {
  const references: DraftReference[] = validChatReferences(draft.text, draft.references)
  return references.flatMap(({ target, fileSelection }) =>
    target.kind === 'file' || target.kind === 'directory' ? [{ target, fileSelection }] : [])
}

const VERIFY_FILE_TIMEOUT = 10_000

export function supportsFileVerification(features: readonly string[]): boolean {
  return features.includes('mobile-file-send-verification') && features.includes('chat-references')
}

export function fileVerificationIssue(status: string | undefined): string {
  switch (status) {
    case 'missing': return t('fileMentionVerifyMissing')
    case 'changed': return t('fileMentionVerifyChanged')
    case 'outside': return t('fileMentionVerifyOutside')
    case 'denied': return t('fileMentionVerifyDenied')
    case 'workspace-changed': return t('fileMentionWorkspaceChanged')
    case 'proof-required': return t('fileMentionVerifyPickAgain')
    default: return t('fileMentionVerifyUnknown')
  }
}

async function verifyFiles(link: MobileConnection, params: RpcParams<'conversations.validateProjectFiles'>): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const response = await Promise.race([
      link.call('conversations.validateProjectFiles', params),
      new Promise<undefined>((resolve) => { timer = setTimeout(resolve, VERIFY_FILE_TIMEOUT) })
    ])
    return response?.status === 'valid' ? null : fileVerificationIssue(response?.status)
  } catch (error) {
    if (error instanceof RpcError) {
      if (error.code === RPC_ERROR.methodNotFound) return t('fileMentionVerifyUpgrade')
      if (error.reason === 'mobile-project-not-recent') return t('fileMentionVerifyOutside')
      if (error.code === RPC_ERROR.rejected) return t('fileMentionVerifyDenied')
    }
    return t('fileMentionVerifyUnknown')
  } finally {
    clearTimeout(timer)
  }
}

export async function verifyDraftFiles(link: MobileConnection, draft: Draft, scope: FileMentionScope, workspace?: string, firstMessageRef?: string): Promise<string | null> {
  if (!supportsFileVerification(link.welcome.features)) return t('fileMentionVerifyUpgrade')
  const targets: ProjectFileTarget[] = []
  const sources = new Map<string, ProjectFileTarget[]>()
  for (const { target, fileSelection } of pickedDraftFiles(draft)) {
    if (!fileSelection) return t('fileMentionVerifyPickAgain')
    if (scope.kind === 'conversation' && fileSelection.workspace !== null &&
      (!workspace || normalized(workspace) !== normalized(fileSelection.workspace))) return t('fileMentionWorkspaceChanged')
    const toVerify = { path: target.path, relative: target.relative, kind: target.kind, identity: fileSelection.identity }
    if (scope.kind === 'conversation' && fileSelection.source && target.relative === null) {
      const selected = sources.get(fileSelection.source) ?? []
      selected.push(toVerify)
      sources.set(fileSelection.source, selected)
    } else {
      targets.push(toVerify)
    }
  }
  const result = await verifyFiles(link, { scope, ...(workspace !== undefined ? { workspace } : {}), targets })
  if (result || !sources.size) return result
  for (const [source, targets] of sources) {
    const issue = await verifyFiles(link, { scope, workspace, firstMessage: { source, ...(firstMessageRef ? { ref: firstMessageRef } : {}) }, targets })
    if (issue) return issue
  }
  return null
}

export function editDraftText(draft: Draft, text: string, before?: DraftSelection, after?: DraftSelection): Draft {
  const old = draft.text
  if (old === text) return draft
  const references = draft.references
  if (!references?.length) return { ...draft, text }

  const delta = text.length - old.length
  const max = Math.min(old.length, text.length)
  let prefix = 0
  while (prefix < max && old[prefix] === text[prefix]) prefix++
  let suffix = 0
  while (suffix < max && old[old.length - suffix - 1] === text[text.length - suffix - 1]) suffix++

  const retained = Math.min(prefix + suffix, max)
  const first = Math.max(0, retained - suffix)
  const last = Math.min(prefix, retained)
  const removed = old.length - retained
  const inserted = text.length - retained
  const start = after && after.start === after.end ? after.start - inserted : -1

  // A selected replacement can contain unchanged characters. Android can report its old
  // selection if the text watcher runs before the IME moves the caret.
  if (before && before.start < before.end) {
    const length = before.end - before.start + delta
    const caret = before.start + length
    const fitsSelection = length >= 0 && before.start >= 0 && before.end <= old.length &&
      before.start <= prefix && old.length - before.end <= suffix
    const fitsSnapshot = !after || after.start < 0 ||
      (after.start === caret && after.end === caret) ||
      (after.start === before.start && after.end === before.end)
    if (fitsSelection && fitsSnapshot) {
      // The same callbacks can describe a replacement or a collapse followed by a deletion.
      // Keep a partly selected name only at an unambiguous position anchored outside the edit.
      const mapped = references.flatMap((reference): ChatReference[] => {
        if (reference.end <= before.start) return [reference]
        if (reference.start >= before.end) return [{ ...reference, start: reference.start + delta, end: reference.end + delta }]
        if (reference.target.kind !== 'file' && reference.target.kind !== 'directory') return []
        const anchorsLeft = reference.start < before.start
        const anchorsRight = reference.end > before.end
        if (anchorsLeft === anchorsRight) return []
        const label = old.slice(reference.start, reference.end)
        const start = reference.start + (anchorsLeft ? 0 : delta)
        if (start < 0 || !text.startsWith(label, start)) return []
        const edge = anchorsLeft ? start + label.length : start - 1
        const addedAtEdge = anchorsLeft ? edge < text.length - suffix : edge >= prefix
        // Typed text joined to a selected edge can extend the name.
        if (inserted > 0 && addedAtEdge && /\S/.test(text[edge] ?? '')) return []
        if (text.indexOf(label, Math.max(0, start - label.length + 1)) !== start) return []
        const next = text.indexOf(label, start + 1)
        if (next !== -1 && next < start + label.length) return []
        return [{ ...reference, start, end: start + label.length }]
      })
      return { ...draft, text, references: mapped.filter((reference, index) =>
        (mapped[index - 1]?.end ?? 0) <= reference.start &&
        (mapped[index + 1]?.start ?? text.length) >= reference.end) }
    }
  }

  if (start >= first && start <= last) {
    return { ...draft, text, references: spliceChatReferences(references, start, start + removed, inserted) }
  }

  // A repeated run can put the same splice at several offsets. Keep references whose positions
  // and contents agree at both ends of that range.
  const unchanged = references.filter((reference) => reference.end <= first || reference.start >= last + removed)
  return { ...draft, text, references: spliceChatReferences(unchanged, first, first + removed, inserted) }
}

export function placeDraftFile(draft: Draft, range: MentionRange, match: ScopedProjectFileMatch, agent: AgentKind, cwd: string | null) {
  const target = fileTarget(match, cwd)
  const inserted = mentionText(target, agent)
  const placed = insertMention(draft.text, range, inserted, true)
  const start = placed.caret - 1 - inserted.length
  const references = spliceChatReferences(draft.references ?? [], range.start, range.end, placed.text.length - draft.text.length + range.end - range.start)
  return {
    draft: {
      ...draft, text: placed.text,
      references: validChatReferences(placed.text, [...references, {
        start, end: start + inserted.length, target,
        ...(match.identity ? { fileSelection: { identity: match.identity, root: match.root, workspace: cwd } } : {})
      }])
    },
    caret: placed.caret
  }
}

// The host supplies absolute paths, so it also determines whether a backslash is a separator.
const normalized = (path: string) => (path.startsWith('/') ? path : path.replace(/\\/g, '/')).replace(/\/$/, '')

export function hasOutOfScopeDraftFiles(draft: Pick<Draft, 'text' | 'references'>, selected: readonly string[]): boolean {
  const roots = selected.map(normalized)
  return validChatReferences(draft.text, draft.references).some(({ target }) =>
    (target.kind === 'file' || target.kind === 'directory') && !roots.some((root) => normalized(target.path).startsWith(root + '/')))
}

export function hasMovedDraftFiles(draft: Pick<Draft, 'text' | 'references'>, cwd: string): boolean {
  // Absolute references may intentionally point to the source project of a new worktree.
  return validChatReferences(draft.text, draft.references).some(({ target }) =>
    (target.kind === 'file' || target.kind === 'directory') &&
    target.relative !== null && normalized(cwd).concat('/', cwd.startsWith('/') ? target.relative : target.relative.replace(/\\/g, '/')) !== normalized(target.path))
}

// A file picked before creation belongs to the selected source project, even when the agent
// starts in a separate checkout. Use a short path only when that project is its working directory.
export function firstMessageDraft(draft: Draft, selected: readonly string[], cwd: string, agent: AgentKind, projects: readonly string[]): Draft {
  if (!draft.references?.length) return draft
  const roots = selected.map(normalized)
  const workspace = normalized(cwd)
  let text = ''
  let cursor = 0
  const picked: DraftReference[] = validChatReferences(draft.text, draft.references)
  const references = picked.map((reference): DraftReference => {
    text += draft.text.slice(cursor, reference.start)
    cursor = reference.end
    const start = text.length
    const target = reference.target
    const original = draft.text.slice(reference.start, reference.end)
    if (target.kind !== 'file' && target.kind !== 'directory') {
      text += original
      return { ...reference, start, end: text.length }
    }
    const selection = reference.fileSelection
    const relative = target.relative !== null && workspace === roots[0] && selection?.root === roots[0]
      ? target.relative : null
    const file = { ...target, relative }
    text += mentionText(file, agent)
    // Core verifies the original project of a new worktree or an alias of the chat's project.
    const source = selection && relative === null && ![cwd, ...projects].some((root) => normalized(root) === normalized(selection.root))
      ? selection.root : undefined
    return {
      ...reference, start, end: text.length, target: file,
      ...(selection ? { fileSelection: { ...selection, workspace: cwd, source } } : {})
    }
  })
  return { ...draft, text: text + draft.text.slice(cursor), references }
}
