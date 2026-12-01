import { hasLeadingChatReference, parseQuotes, type AgentKind, type ProjectFileTarget, type ChatReference, type ChatQueued, type FileRewind, type ChatDecision, type ChatImage, type ChatItem, type ChatModel, type ChatOption, type ChatPermissionMode, type ChatTurnActivity, type KnowledgeBase } from '@antumi/protocol'
import type { AttachmentFile } from './attachment-store'
import type { ChatItems } from './chat-items'
import type { UsageReport } from './usage-source'
import type { AgentMcpServer, McpServer } from './agent-command'

export function isLiteralSlashPrompt(text: string, references?: readonly ChatReference[]): boolean {
  return hasLeadingChatReference(text, references) || parseQuotes(text).quotes.length > 0
}

export type PhoneFileProof = {
  deviceId: string
  pairedAt: number
  ref?: string
  workspace: string
  agent: AgentKind
  targets: ProjectFileTarget[]
  sources: { project: string; targets: ProjectFileTarget[] }[]
}

export type ChatRecord =
  | { dir: 'receipt'; at: number; ref: string }
  | { dir: 'undelivered'; at: number; ref: string }
  | { dir: 'retry'; at: number; noticeId: string; ref: string }
  | { dir: 'in'; at: number; frame: unknown }
  // ref names the item an outgoing user message becomes, images what it showed the agent.
  // strict: a message for the running turn alone (ChatHost.steerInto): an agent that refuses it
  // drops it, saying so in a notice named `steer-refused:<ref>`, rather than keep it for the next turn.
  | { dir: 'out'; at: number; frame: unknown; ref?: string; images?: ChatImage[]; references?: ChatReference[]; strict?: boolean; dequeue?: boolean; deliveryAttempt?: string; literalSlashPrompt?: boolean; phoneFiles?: PhoneFileProof | null }
  | {
      dir: 'note'
      at: number
      level: 'info' | 'warning' | 'error'
      text: string
      id?: string
      action?: { kind: 'retryTurn'; userItemId: string; stop?: boolean; sync?: boolean } | null
    }
  // The user switched an option; an agent that takes options per turn applies it from here.
  | { dir: 'option'; at: number; option: ChatOption; value: string }
  // A message to wait for the turn to end (ref names its user item); text null with a ref drops
  // that one, or with release lets a held one go; text null alone drops them all.
  // before restores a failed send to its original position without clearing the queue; move
  // reorders without releasing it.
  | { dir: 'queue'; at: number; text: string | null; ref?: string; images?: ChatImage[]; references?: ChatReference[]; release?: boolean; held?: boolean; before?: string; move?: 'up' | 'down'; edit?: boolean; deliveryAttempt?: string; literalSlashPrompt?: boolean; phoneFiles?: PhoneFileProof | null }
  | { dir: 'exit'; at: number; code: number | null; stderr: string }
  // An item as another record showed it: a session run outside Antumi, imported.
  | { dir: 'item'; at: number; item: ChatItem }
  // Antumi asked the user something mid-chat (the site its browser may open), and what they answered.
  | { dir: 'ask'; at: number; requestId: string; ask: { kind: 'browser-host'; host: string; url: string } | { kind: 'terminal-run'; command: string; cwd: string } | { kind: 'pull-request'; title: string; detail: string } }
  | { dir: 'answer'; at: number; requestId: string; resolution: 'allowed' | 'allowedForSession' | 'denied' | 'cancelled'; message?: string; chosen?: string }
  // The user answered a question the agent asked in passing (answers null: put it aside); what
  // they chose goes to the agent as a message of its own.
  | { dir: 'reply'; at: number; requestId: string; answers: Record<string, string[]> | null }

// A user or final assistant message for conversation_messages. The key stays the same however
// often the stage is replayed, so each is stored once.
export type StageMessage = { role: 'user' | 'assistant'; text: string; eventKey: string; complete: boolean }

// The text conversation_messages keeps of a user message: the next agent, and a search, learn
// that images went with it, since neither can see them.
export function messageText(text: string, images: readonly ChatImage[]): string {
  if (images.length === 0) return text
  const note = `（附了 ${images.length} 张图片）`
  return text ? `${text}\n\n${note}` : note
}

// What the chat says of a message meant for the running turn alone that the agent refused: it went
// nowhere, so the words are kept here for the user to send again.
// What a driver's rewound answers where the files were asked back but the agent has none to put
// back: the session can still be taken back without them.
export const NO_FILES_TO_REWIND = '这一轮没有可撤回的文件改动'

export function steerRefusedText(text: string, why: string): string {
  const said = text.length > 300 ? `${text.slice(0, 300)}…` : text
  return `没能插进正在进行的这一轮（${why}），这句话没有发送：${said}`
}

// An image going with a message, as the store holds it: an agent takes the path, or the bytes.
export type ChatImageFile = ChatImage & AttachmentFile

// A message as the agent takes it, and as the log keeps it: the same, unless the message carries
// an image's bytes, which the log leaves out for the record's images.
export type ChatOutgoing = { wire: unknown; logged: unknown }

// saved: a plan kept for later rather than carried out. Core's own answer, never a client's.
// choice: one of the approval's choices, which the driver turns into its decision.
export type ChatAnswer = { decision: ChatDecision; choice?: string; mode?: ChatPermissionMode; message?: string; answers?: Record<string, string[]>; saved?: boolean }

// Where and how a chat stage's agent works; the driver speaks for Antumi within these bounds.
// A fork of the whole session, for an agent whose fork takes no point to stop at: core asks for
// one only where the point is the session's latest turn (AgentAdapter.session.nativeFork).
export const WHOLE_SESSION_FORK = 'whole-session'

export type ChatStageOptions = {
  // The runtime backend selected for this stage.
  backend?: string | null
  // An external asker's conversation: only the channel tools, with no local environment access.
  lockdown?: boolean
  instructions?: string
  cwd: string
  mcp?: McpServer
  // The user's MCP servers, for a driver that gives MCP servers over its protocol.
  userMcp?: readonly AgentMcpServer[]
  // The conversation's other projects, which the agent may also write to.
  extraDirs: readonly string[]
  // Folders the agent may only read (Conversation.referencePaths): a driver refuses its requests
  // to edit there.
  references?: readonly string[]
  // The provider session (Claude session, Codex thread) to continue, if any.
  resume: string | null
  // Where to stop taking `resume` over: the providerRef of the last turn to keep, or
  // WHOLE_SESSION_FORK for an agent that forks a session only whole. The agent then works in a
  // session of its own from there, and the one resumed stays as it was.
  fork?: string | null
  // Whether the user lets this conversation run with nothing asked and nothing sandboxed.
  allowBypass?: boolean
  // What the conversation last chose, for a stage that starts with it.
  preferred?: ChatPreferences
  // The stage may only plan: read-only in its folders, and its plan kept rather than carried out,
  // whatever the agent or a client asks.
  planOnly?: boolean
  // The stage works read-only in its folders, in the agent's readOnlyMode: a squad's leader or a
  // read-only member, which does its work rather than plans it.
  readOnly?: boolean
  // Whether the agent, one that can, suggests the user's next message after each turn.
  promptSuggestions?: boolean
  // Stores an image a tool result carries in its bytes (base64), for the chat to show; null when it
  // cannot. Without it, such an image shows as a placeholder.
  keepImage?: (data: string) => ChatImage | null
  // Whether the agent is told to note down the user's to-dos (its tools come with mcp); unset is on.
  todos?: boolean
  // The user's Obsidian vault, for a driver that gives roots over its protocol: writable only
  // where the stage may edit (write is false otherwise).
  knowledgeBase?: KnowledgeBase
  // The stage runs on a third-party model provider: its models, named as this agent takes them,
  // are the ones it offers in place of the agent's own, and what the agent reports it cost (at the
  // official list price) is not kept.
  providerModels?: readonly ChatModel[]
}

export type ChatPreferences = { permissionMode?: string; model?: string; effort?: string }

// What a frame means to the turn Antumi watches: going out, the prompt that starts one, a session
// being opened, or a cancel; coming in, a frame that belongs to it.
export type TurnSignal = 'prompt' | 'session-new' | 'session-load' | 'cancel' | 'turn'

// Speaks one agent's JSON protocol. Everything it knows comes from apply(), so a live stage and one
// rebuilt from its log end up the same; the frames it asks for are sent (and logged) by the host.
export interface ChatDriver {
  readonly items: ChatItems
  apply(record: ChatRecord): void
  // Frames owed to the agent now: the handshake, answers to requests Antumi does not handle.
  due(): unknown[]
  // The handshake is done and a message may be sent.
  ready(): boolean
  // Why the stage cannot start, once it is clear that it will not.
  failure(): string | null
  // It could not start because the provider session it was to resume is gone.
  sessionLost?(): boolean
  // What went wrong in words the user can act on, read off the agent's error output where this
  // agent knows the failure; null leaves the output's last lines to say it.
  explainFailure?(stderr: string): string | null
  activity(): ChatTurnActivity
  // Running only on a command or subagent left in the background, no turn under way: it takes a
  // message, and a new model or effort, as when idle. Only an agent that runs on between turns.
  betweenTurns?(): boolean
  activeTurnRef?(): string | null
  providerSessionId(): string | null
  // Frames for the user's actions; each throws a Rejection when the stage cannot take it now.
  send(text: string, images?: readonly ChatImageFile[], references?: readonly ChatReference[], literalSlashPrompt?: boolean): ChatOutgoing
  // A message into the running turn, for an agent that takes one (canSteer); a Rejection otherwise.
  steer(text: string, images?: readonly ChatImageFile[], references?: readonly ChatReference[], literalSlashPrompt?: boolean): ChatOutgoing
  canSteer(): boolean
  respond(requestId: string, answer: ChatAnswer): unknown[]
  // A question the agent asked in passing, which nothing waits on: answered by a message rather
  // than through respond(). The text to send (null: put aside, nothing sent), or undefined when
  // the request is not one of those.
  replyByMessage?(requestId: string, answer: ChatAnswer): { text: string | null; answers: Record<string, string[]> | null } | undefined
  // Those questions still open, oldest first.
  asking?(): Array<Extract<ChatItem, { kind: 'question' }>>
  interrupt(): unknown[]
  // Frames that stop one piece of background work (an item it marked stoppable), for an agent
  // that stops one on request; a Rejection when the item is not one it can stop now.
  stopBackground?(itemId: string): unknown[]
  // Plans waiting with no turn running, for an agent whose plan outlasts its turn (Codex).
  waitingPlans?(): string[]
  // Frames that switch an option, after checking the stage offers the value (a Rejection if not).
  setOption(option: ChatOption, value: string): unknown[]
  // Providers whose configuration responses acknowledge a switch, rather than just the write.
  optionResult?(frame: unknown): { pending: boolean; error: string | null }
  // The queued message, once the agent is ready and idle to take it.
  queuedToSend(): Omit<ChatQueued, 'held'> | null
  // What of an incoming frame to keep in the log, or null for nothing: streamed deltas are
  // covered by the frames that complete them.
  logged(frame: unknown): unknown | null
  // Messages seen since the last call.
  takeMessages(): StageMessage[]
  // What the agent reported about its limits since the last call. Only live frames carry it:
  // logged() keeps none, so a replayed stage never reports old numbers.
  takeUsage?(): UsageReport | null
  // What the agent predicts the user will type next, from the turn's end until the next message.
  suggestion?(): string | null
  // Frames that stop (or restart) the suggestions without restarting the agent.
  pauseSuggestions?(paused: boolean): unknown[]
  // For an agent that keeps checkpoints of the files it edits (Claude Code): the one taken as the
  // message with this ref went out, or null; rewindFiles asks to put the files back as they were
  // then (dryRun: only say what would change), fileRewind reads its answer.
  checkpointOf?(ref: string): string | null
  rewindFiles?(checkpoint: string, dryRun: boolean): unknown
  fileRewind?(frame: unknown): FileRewind | 'pending'
  // For an agent that takes its own session back in place (AgentAdapter.session.rewind): what names
  // the user's message with this ref to it, or null; rewindTo is the request that takes the session
  // back to just before it (sends: the request goes on with the text, as a turn of its own),
  // rewound reads the answer: null once done, or why not.
  rewindTarget?(ref: string): unknown
  rewindTo?(target: unknown, text: string, files: boolean): { frame: unknown; sends: boolean }
  rewound?(frame: unknown): string | null | 'pending'
  // For an agent whose turns Antumi watches for a stall (AgentAdapter.turns.firstFrameTimeoutMs).
  turnSignal?(frame: unknown, dir: 'in' | 'out'): TurnSignal | null
}
