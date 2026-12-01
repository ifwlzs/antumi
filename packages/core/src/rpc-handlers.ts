import { realpath } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import type { AgentProxyService } from './agent-proxy'
import { CcSwitchImport } from './cc-switch-import'
import type { SquadCallService } from './squad-call-service'
import { homedir } from 'node:os'
import type { AgentProfileService } from './agent-profile-service'
import type { AgentMemoryService } from './agent-memory-service'
import { AgentMemoryReviews } from './agent-memory-review'
import type { AgentCliMaintenance } from './agent-cli-maintenance'
import { suggestForProject } from './project-config-suggest'
import { describeProjects } from './project-choices'
import { EMPTY_BASELINE, type SmallModelStore } from './small-model-store'
import { GitService } from './git-service'
import type { GitFavoriteStore } from './git-favorite-store'
import { SourceDeliveryInfo, agentDescriptor, CORE_FEATURES, PROTOCOL_VERSION, mentionText, validChatReferences, type ChatItem, type ProjectFileTarget, type PullRequestLink, type RpcParsedParams } from '@antumi/protocol'
import packageJson from '../package.json' with { type: 'json' }
import type { AgentRunStore } from './agent-run-store'
import type { PhoneFileProof } from './chat-driver'
import { phoneFileSourceRoot } from './phone-file-scope'
import type { ChatTurnStore } from './chat-turn-store'
import type { AttachmentStore } from './attachment-store'
import type { AttachmentUploads } from './attachment-uploads'
import type { BrowserService } from './browser-service'
import type { SessionHost } from './daemon-client'
import { findFiles, searchFiles, searchScopedFiles, validateScopedFiles } from './file-search'
import { ConversationFiles, fileScope } from './conversation-files'
import { codexPreviewRoot, readCodexVisualization } from './agents/codex/codex-visualizations'
import { ConversationPreviews } from './conversation-previews'
import type { ProjectRegistry } from './project-registry'
import { Rejection } from './rejection'
import { localSkillFolders } from './local-skills'
import type { PluginService } from './plugin-service'
import type { PetLibrary } from './pet-library'
import type { SourceWriteback } from './source-writeback'
import { condensedReport, condensePrompt } from './source-report-prompt'
import type { SourceUpdates } from './source-updates'
import type { SourceService } from './source-service'
import type { Connection, RpcHandlers } from './rpc-server'
import { holdToChannelTools, ownsChannelTools } from './rpc-server'
import { conversationOwnsProcess } from './agent-process-check'
import type { TaskService } from './task-service'
import type { UsageLimitResumes } from './usage-limit-resume'
import { readableUsage, type UsageService } from './usage-service'
import type { ConversationService } from './conversation-service'
import type { TerminalCommandStore } from './terminal-commands'
import type { BookmarkStore } from './bookmarks'
import type { BrowserHistoryStore } from './browser-history'
import type { BrowserSiteStore } from './browser-sites'
import type { ChatAnswer } from './chat-driver'
import type { WechatRemoteService } from './wechat-remote'
import type { MobileService } from './mobile-service'
import type { ChannelService } from './channel-service'
import type { ChatCommandStore } from './chat-commands'
import type { TerminalService } from './terminal-service'
import type { ProjectConfigStore } from './project-config'
import type { WorktreeService } from './worktree-service'
import type { ComputerAwakeService } from './computer-awake-service'
import type { ChatSettingsStore } from './chat-settings'
import type { EnvironmentService } from './environment-check'
import type { ScheduleService } from './schedule-service'
import type { RoutineService } from './routine-service'
import type { SquadService } from './squad-service'
import type { TodoStore } from './todo-store'
import type { DiscussionService } from './discussion-service'
import { AgentTerminals } from './agent-terminals'
import { AgentCliInstaller } from './agent-cli-installation'
import { dashboardSince, summarizeDashboard } from './dashboard-stats'
import { PortService } from './port-service'
import type { WireLog } from './wire-log'
import { cleanSlug, slugPrompt } from './branch-slug'
import { cleanCommitMessage, commitContext, commitMessagePrompt } from './commit-message'
import { QuickRequests } from './quick-request'
import { TranslationService } from './translation-service'
import { FormatSuggestions } from './discussion-format-suggestion'
import { inspectKnowledgeFolder, readObsidianVaults } from './obsidian-vaults'
import type { SkillsLibrary } from './skills-library'
import { searchSkills } from './skills-search'
import type { McpServerStore } from './mcp-servers'
import type { ModelProviderStore } from './model-providers'
import type { AgentAccountStore } from './agent-accounts'
import type { SessionImports } from './session-imports'
import type { UsageAnalytics } from './usage-analytics'
import type { UsageAutomation } from './usage-automation'
import type { ProjectStar } from './project-star'
import { GitHubClient } from './github-client'
import { AgentPullRequests } from './agent-pull-requests'
import { parsePullRequestDraft, pullRequestPrompt } from './pull-request-draft'
import { PullRequestService } from './pull-request-service'
import type { PullRequestStore } from './pull-request-store'
import { SWEEP_GRACE_MS, type AttachmentSweeper } from './attachment-sweep'

const OK = { ok: true } as const

export function createRpcHandlers(
  service: TaskService,
  conversations: ConversationService,
  projects: ProjectRegistry,
  gitFavorites: GitFavoriteStore,
  sessions: SessionHost,
  usage: UsageService,
  sources: SourceService,
  attachments: { store: AttachmentStore; uploads: AttachmentUploads; sweeper?: AttachmentSweeper },
  terminals: TerminalService,
  worktrees: WorktreeService,
  browser: BrowserService,
  awake: ComputerAwakeService,
  terminalCommands: TerminalCommandStore,
  limits: UsageLimitResumes,
  runs: AgentRunStore,
  turns: ChatTurnStore,
  chatSettings: ChatSettingsStore,
  environment: EnvironmentService,
  schedules: ScheduleService,
  chatCommands: ChatCommandStore,
  routines: RoutineService,
  discussions: DiscussionService,
  wire: WireLog,
  gitChanged: () => void = () => {},
  squads?: SquadService,
  todos?: TodoStore,
  plugins?: PluginService,
  skills?: SkillsLibrary,
  mcpServers?: McpServerStore,
  smallModels?: SmallModelStore,
  projectConfigs?: ProjectConfigStore,
  modelProviders?: ModelProviderStore,
  sessionImports?: SessionImports,
  accounts?: AgentAccountStore,
  cliMaintenance?: AgentCliMaintenance,
  analytics?: UsageAnalytics,
  automation?: UsageAutomation,
  pets?: PetLibrary,
  projectStar?: ProjectStar,
  profiles?: AgentProfileService,
  bookmarks?: BookmarkStore,
  browserHistory?: BrowserHistoryStore,
  sourceUpdates?: SourceUpdates,
  pullRequestStore?: { store: PullRequestStore; changed: (taskId: string, links: PullRequestLink[]) => void; ready?: (service: PullRequestService) => void },
  browserSites?: BrowserSiteStore,
  mobile?: MobileService,
  channels?: ChannelService,
  squadCalls?: SquadCallService,
  writeback?: SourceWriteback,
  agentProxy?: AgentProxyService,
  wechat?: WechatRemoteService,
  memories?: AgentMemoryService
): RpcHandlers {
  const writer = (): SourceWriteback => {
    if (!writeback) throw new Rejection('source-writeback-unavailable')
    return writeback
  }
  const mobileService = (): MobileService => {
    if (!mobile) throw new Rejection('mobile-unavailable')
    return mobile
  }
  const wechatService = (): WechatRemoteService => {
    if (!wechat) throw new Rejection('wechat-unavailable')
    return wechat
  }
  const hello = () => ({ protocolVersion: PROTOCOL_VERSION, serverVersion: packageJson.version, home: { path: homedir(), windows: process.platform === 'win32' }, worktreesDefault: worktrees.defaultRoot(), features: CORE_FEATURES.filter((feature) => (feature !== 'agent-proxy' || Boolean(agentProxy)) && (feature !== 'agent-profiles' || Boolean(profiles)) && (!['agent-memory', 'agent-memory-review'].includes(feature) || Boolean(memories)) && (feature !== 'project-star' || Boolean(projectStar)) && (feature !== 'bookmarks' || Boolean(bookmarks)) && (feature !== 'browser-history' || Boolean(browserHistory)) && (feature !== 'browser-sites' || Boolean(browserSites)) && (feature !== 'pets' || Boolean(pets)) && (!['squads', 'squad-permission-mode'].includes(feature) || Boolean(squads)) && (feature !== 'squad-calls' || Boolean(squadCalls)) && (!['plugins', 'plugin-recommendations', 'plugin-packages', 'plugin-pages'].includes(feature) || Boolean(plugins)) && (!['skills-library', 'skills-search', 'skills-activation'].includes(feature) || Boolean(skills)) && (feature !== 'mcp-servers' || Boolean(mcpServers)) && (feature !== 'small-model-stats' || Boolean(smallModels)) && (!['model-providers', 'model-provider-models', 'cc-switch-import'].includes(feature) || Boolean(modelProviders)) && (feature !== 'agent-accounts' || Boolean(accounts)) && (feature !== 'pull-requests' || Boolean(pullRequests)) && (feature !== 'mobile' || Boolean(mobile)) && (feature !== 'mobile-push-harmony' || Boolean(mobile?.pushesToHarmony())) && (feature !== 'wechat-remote' || Boolean(wechat)) && (!['channels', 'channel-readiness', 'channel-tasks', 'channel-task-reports', 'channel-task-cards', 'channel-platform-tools'].includes(feature) || Boolean(channels)) && (feature !== 'attachment-sweep' || Boolean(attachments.sweeper)) && (!['source-writeback', 'source-writeback-lanes', 'source-writeback-per-type'].includes(feature) || Boolean(writeback))) })
  const channelService = (): ChannelService => {
    if (!channels) throw new Rejection('channels-unavailable')
    return channels
  }
  // A conversation opened for a chat platform's asker is core's to speak in: the user reads it,
  // may stop or delete it, and changes nothing else of it from here.
  const notChannel = (id: string): void => {
    if (conversations.get(id).channel) throw new Rejection('channel-managed', 'this conversation answers a chat platform; change it from its agent')
  }
  // A phone reaches only projects the user already worked in from the computer.
  const requireRecentProjects = (paths: readonly string[]): void => {
    const recent = new Set(projects.recent())
    if (!paths.every((each) => recent.has(each))) throw new Rejection('mobile-project-not-recent', 'pick a recent project')
  }
  const requireRecentForPhone = (connection: Connection, paths: readonly string[]): void => {
    if (connection.mobile) requireRecentProjects(paths)
  }
  const teamCalls = () => { if (!squadCalls) throw new Rejection('squad-calls-unavailable'); return squadCalls }
  const profileService = () => {
    if (!profiles) throw new Rejection('profile-unavailable')
    return profiles
  }
  const memoryService = () => {
    if (!memories) throw new Rejection('agent-memory-unavailable')
    return memories
  }
  const bookmarkStore = (): BookmarkStore => {
    if (!bookmarks) throw new Rejection('bookmarks-unavailable')
    return bookmarks
  }
  const siteStore = (): BrowserSiteStore => {
    if (!browserSites) throw new Rejection('browser-sites-unavailable')
    return browserSites
  }
  const historyStore = (): BrowserHistoryStore => {
    if (!browserHistory) throw new Rejection('browser-history-unavailable')
    return browserHistory
  }
  const petLibrary = (): PetLibrary => {
    if (!pets) throw new Rejection('pets-unavailable')
    return pets
  }
  const maintenance = (): AgentCliMaintenance => {
    if (!cliMaintenance) throw new Rejection('agent-cli-maintenance-unavailable')
    return cliMaintenance
  }
  const git = new GitService(service, conversations, gitFavorites, gitChanged)
  const pullRequests = pullRequestStore ? new PullRequestService(service, git, pullRequestStore.store, new GitHubClient(sources), {
    changed: pullRequestStore.changed,
    chat: {
      turnOver: (id) => conversations.turnOver(id),
      resumeChat: (taskId) => service.resumeChat(taskId).then(() => {}),
      send: (id, text) => conversations.send(id, text),
      putText: (id, text) => attachments.store.putText(id, Buffer.from(text, 'utf8'))
    },
    accepting: { enabled: () => chatSettings.current().pullRequestAutoAccept ?? false, accept: (taskId) => { service.move(taskId, 'done') } }
  }) : undefined
  if (pullRequests) pullRequestStore?.ready?.(pullRequests)
  const requirePullRequests = (): PullRequestService => {
    if (!pullRequests) throw new Rejection('pull-requests-unavailable')
    return pullRequests
  }
  // An agent's own pull requests, asked about in the chat where the agent asks nothing for MCP tools.
  const agentPullRequests = pullRequests ? new AgentPullRequests(
    (id) => { const conversation = conversations.get(id); return { agent: conversation.agent, taskId: conversation.taskId ?? null, readOnly: conversation.workspaceReadOnly ?? false } },
    pullRequests,
    (id, title, detail) => conversations.askPullRequest(id, title, detail)
  ) : undefined
  const requireAgentPullRequests = (): AgentPullRequests => {
    if (!agentPullRequests) throw new Rejection('pull-requests-unavailable')
    return agentPullRequests
  }
  const requireProjectConfigs = (): ProjectConfigStore => {
    if (!projectConfigs) throw new Rejection('project-config-unavailable')
    return projectConfigs
  }
  conversations.setGitGuard((dirs) => git.guardAgent(dirs))
  service.setGitGuard((dirs) => git.guardAgent(dirs))
  conversations.setGitPreparation((dirs, run, options) => options.requireIdle ? git.withRepositories(dirs, run, options) : git.withRepositoryLock(dirs, run))
  worktrees.setGitRemoval((dirs, run) => git.withRepositoryLock(dirs, run))
  profiles?.setGitLock((dirs, run) => git.withRepositoryLock(dirs, run))
  const files = new ConversationFiles((id) => conversations.get(id))
  const previewProjects = (id: string) => {
    const conversation = conversations.get(id)
    return [...new Set([conversation.workspacePath, ...conversation.projectPaths, ...(conversation.referencePaths ?? [])])]
  }
  const codexScope = (stage: ReturnType<ConversationService['stages']>[number], roots: readonly string[]) => ({
    roots, threadId: stage.providerSessionId, startedAt: stage.startedAt,
    home: stage.account ? accounts?.home(stage.agent, stage.account) : undefined
  })
  const previews = new ConversationPreviews((id) => [
    ...previewProjects(id).map((path) => ({ path })), conversations.previewRoot(id),
    ...conversations.stages(id).flatMap((stage) => agentDescriptor(stage.agent).inlineVisualizations === 'codex'
      ? codexPreviewRoot(codexScope(stage, [])) : [])
  ])
  const quick = new QuickRequests({
    catalog: (agent) => conversations.chatCatalog(agent),
    accounting: smallModels,
    account: async (agent) => {
      const launch = await accounts?.launch(agent)
      return launch ? { ...launch, identity: accounts?.list().accounts.find((entry) => entry.agent === agent && entry.id === launch.id)?.email ?? null } : null
    },
    observe: (facts) => analytics?.quick(facts)
  })
  const translations = new TranslationService(quick)
  // Asked as the conversation's own small jobs are: its agent, its pick, its provider.
  const reviews = memories && profiles ? new AgentMemoryReviews({
    memories,
    chats: conversations,
    calls: (id) => profiles.calls(id),
    ask: async (id, prompt) => {
      const { agent } = conversations.get(id)
      return (await quick.ask(agent, prompt, chatSettings.current().titleModels[agent], {
        kind: 'memory', conversationId: id, baseline: () => conversations.costBaseline(id)
      }, conversations.quickProvider(id))).text
    },
    failed: (error) => console.error('[antumi-core] memory review failed', error)
  }) : null
  const formatSuggestions = new FormatSuggestions(quick)
  conversations.setTitleGenerator(async (conversation, prompt) => (await quick.ask(conversation.agent, prompt,
    chatSettings.current().titleModels[conversation.agent], {
      kind: 'title', conversationId: conversation.id, baseline: () => conversations.costBaseline(conversation.id)
    }, conversations.quickProvider(conversation.id))).text)
  // The small model rewrites an agent's last reply as an issue's summary when it drafted none.
  writeback?.setCondenser(async (conversationId, platform, reply, guidance, audience) => {
    const conversation = conversations.get(conversationId)
    const { text } = await quick.ask(conversation.agent, condensePrompt(platform, reply, guidance, audience), chatSettings.current().titleModels[conversation.agent], undefined, conversations.quickProvider(conversationId))
    return condensedReport(text)
  })
  service.setBranchNamer(async (agent, title, modelProvider) => cleanSlug((await quick.ask(agent, slugPrompt(title), undefined, undefined,
    modelProvider ? conversations.quickProviderFor(modelProvider, agent) : undefined)).text))
  const cliInstaller = new AgentCliInstaller(environment, terminals)
  const ports = new PortService(sessions, () => ({ terminals: terminals.list(), conversations: conversations.listAll(), tasks: service.list() }))
  // An agent's own terminals: run in the conversation's folder unless it names another, and
  // asked about in the chat where the agent asks nothing for Antumi's MCP tools.
  const agentTerminals = new AgentTerminals(
    (id) => {
      const conversation = conversations.get(id)
      return { agent: conversation.agent, cwd: conversation.workspacePath }
    },
    (id, cwd, command) => terminals.run(id, cwd, command),
    (id, command, cwd) => conversations.askTerminal(id, command, cwd)
  )
  // A page of chat items as clients see them: a usage limit with what core means to do about it.
  const page = (result: { items: ChatItem[]; before: string | null; truncated?: boolean }) => ({ ...result, items: limits.decorate(smallModels?.decorate(result.items) ?? result.items) })
  // The user going on with a conversation themselves: core no longer continues it after a limit.
  const userTask = <T>(id: string, act: () => T): T => {
    sources.automatic?.takeover(id)
    const task = service.get(id)
    const conversationId = task.conversationId ?? task.sourceInvestigationConversationId
    if (conversationId) sources.automatic?.takeover(conversationId)
    return act()
  }
  const userActed = async <T>(id: string, act: () => Promise<T>): Promise<T> => {
    conversations.attend(id)
    const since = limits.mark()
    const result = await act()
    limits.cancelFor(id, since)
    return result
  }
  // A message of the user's own takes an automatic run over; answering what its agent asked does not.
  const userSent = async <T>(id: string, act: () => Promise<T>): Promise<T> => {
    const result = await userActed(id, act)
    sources.automatic?.takeover(id)
    return result
  }
  const taskChatReadyForPhone = (id: string): void => {
    const conversation = conversations.get(id)
    if (conversation.taskId) service.checkChatSend(conversation.taskId, conversation)
  }
  const guardChatChanges = (id: string): void => {
    const conversation = conversations.get(id)
    notChannel(id)
    profiles?.guardUser(id, true)
    squads?.guardUser(id, true)
    if (conversation.archivedAt != null) throw new Rejection('conversation-archived')
  }
  const scopedProjects = (scope: RpcParsedParams<'conversations.searchProjectFiles'>['scope'], connection: Connection) => {
    if (scope.kind === 'new') {
      requireRecentForPhone(connection, scope.projectPaths)
      return { roots: scope.projectPaths, workspace: scope.projectPaths[0] }
    }
    guardChatChanges(scope.id)
    const { workspacePath, projectPaths, referencePaths } = conversations.get(scope.id)
    return { roots: [...new Set([workspacePath, ...projectPaths, ...referencePaths ?? []])], workspace: workspacePath }
  }
  const phoneFileProof = (params: RpcParsedParams<'conversations.send'>, deviceId: string): PhoneFileProof => {
    const { id, ref, text, references, projectFileVerification: proof } = params
    const files = (references ?? []).flatMap((reference) => {
      const { target } = reference
      return target.kind === 'file' || target.kind === 'directory' ? [{ reference, target }] : []
    })
    if (!proof || files.length !== proof.selections.length) {
      throw new Rejection('project-file-proof-required', 'Update the phone app or remove and pick the file references again.')
    }
    const { agent } = conversations.get(id)
    const targets: ProjectFileTarget[] = []
    const sources = new Map<string, ProjectFileTarget[]>()
    const valid = new Set(validChatReferences(text, references))
    // Keep each proof bound to the file mention that goes into the agent's prompt.
    for (const [index, { reference, target }] of files.entries()) {
      const { start, end } = reference
      const selection = proof.selections[index]
      if (!selection || !valid.has(reference) || text.slice(start, end) !== mentionText(target, agent) ||
        (selection.source && target.relative !== null)) throw new Rejection('project-file-changed')
      const file = { kind: target.kind, path: target.path, relative: target.relative, identity: selection.identity }
      if (selection.source) {
        const group = sources.get(selection.source) ?? []
        group.push(file)
        sources.set(selection.source, group)
      } else {
        targets.push(file)
      }
    }
    return { deviceId, pairedAt: mobileService().operatingPairing(deviceId), ref, workspace: proof.workspace, agent, targets,
      sources: [...sources].map(([project, targets]) => ({ project, targets })) }
  }
  const verifyPhoneFileProof = async (id: string, proof: PhoneFileProof): Promise<void> => {
    const scope = () => {
      if (mobileService().operatingPairing(proof.deviceId) !== proof.pairedAt) throw new Rejection('mobile-not-allowed')
      guardChatChanges(id)
      taskChatReadyForPhone(id)
      const { workspacePath, projectPaths, referencePaths, agent } = conversations.get(id)
      if (proof.workspace !== workspacePath || proof.agent !== agent) throw new Rejection('project-file-workspace-changed')
      return [...new Set([workspacePath, ...projectPaths, ...referencePaths ?? []])]
    }
    const roots = scope()
    const check = async (roots: readonly string[], targets: readonly ProjectFileTarget[], alias?: string) => {
      const status = await validateScopedFiles(roots, proof.workspace, targets, alias)
      if (status !== 'valid') throw new Rejection(`project-file-${status}`, 'A selected file or folder could not be verified. Pick it again or remove the reference.')
    }
    const origin = proof.sources.length ? conversations.phoneFileOrigin(id) : null
    await check(roots, proof.targets)
    for (const { project, targets } of proof.sources) {
      const root = phoneFileSourceRoot(project, proof.workspace, roots, proof, origin)
      await check(root ? [root] : roots, targets, root ? undefined : project)
    }
    const after = scope()
    if (roots.length !== after.length || roots.some((root, index) => root !== after[index])) throw new Rejection('project-file-workspace-changed')
  }
  conversations.setPhoneFileVerifier(verifyPhoneFileProof)
  const confirmPhoneBypass = (id: string | null): void => {
    if (!id || !conversations.allowsBypass(id)) throw new Rejection('mobile-bypass-confirmation', 'confirm full access on the computer first')
  }
  const guardTaskChat = (taskId: string, conversationId: string): void => {
    if (conversations.get(conversationId).taskId !== taskId) throw new Rejection('task-conversation')
    guardChatChanges(conversationId)
  }
  const resumeTaskChat = (id: string, allowBypass?: boolean, fromPhone = false) => {
    const { conversationId } = service.get(id)
    if (fromPhone) {
      if (!conversationId) throw new Rejection('no-chat')
      guardTaskChat(id, conversationId)
    }
    return conversationId ? userActed(conversationId, () => service.resumeChat(id, allowBypass, true)) : service.resumeChat(id, allowBypass, true)
  }
  const mobileSendsInFlight = new Set<string>()
  const sendUserMessage = ({ id, text, images, queue, steer, ref, references, deliveryAttempt }: RpcParsedParams<'conversations.send'>, beforeSend?: () => void | Promise<void>, phoneFiles?: PhoneFileProof) => {
    notChannel(id)
    let repair: ReturnType<NonNullable<typeof sources.automatic>['beforeUserReply']>
    return userSent(id, async () => {
      // A delegation's or a squad's member only takes a message into the turn it is running.
      const { parentConversationId, squadRunId } = conversations.get(id)
      if (steer && !queue && (parentConversationId || squadRunId)) {
        profiles?.guardUser(id)
        squads?.guardUser(id)
        await conversations.steer(id, text, images, ref, references, deliveryAttempt, phoneFiles ? () => verifyPhoneFileProof(id, phoneFiles) : beforeSend)
      } else {
        profiles?.guardUser(id, true)
        squads?.guardUser(id, true)
        const messageRef = ref ?? randomUUID()
        repair = sources.automatic?.beforeUserReply(id, text, messageRef, !queue && !steer)
        try {
          await conversations.send(id, text, images, queue, steer, messageRef, references, true, beforeSend, deliveryAttempt, phoneFiles)
        } catch (error) {
          repair?.(false)
          throw error
        }
      }
      reviews?.userSaid(id, text)
      return OK
    }).then((result) => {
      repair?.(true)
      return result
    })
  }
  const interruptUserTurn = async (id: string, check?: () => void, settle = false) => {
    check?.()
    sources.automatic?.cancelRepairReply(id)
    const child = conversations.get(id)
    if (child.agentCallId && child.parentConversationId) { await profiles?.cancel(child.parentConversationId, child.agentCallId); return OK }
    await profiles?.cancelForParent(id)
    check?.()
    const run = squads?.roster(id)
    if (run?.leaderConversationId === id && run.state === 'running') await squads?.control(run.id, 'stop')
    else await conversations.interrupt(id)
    if (settle) await conversations.settled(id)
    return OK
  }
  const respondAsUser = async (id: string, requestId: string, answer: ChatAnswer) => {
    notChannel(id)
    squads?.guardUser(id)
    conversations.userAnswers(id, requestId)
    await conversations.respond(id, requestId, answer)
    sources.automatic?.answered(id)
    return OK
  }
  const continueAsUser = (id: string, allowBypass?: boolean, skipProjectSetup?: boolean, beforeStart?: () => void) => {
    notChannel(id)
    return userActed(id, () => {
      profiles?.guardUser(id, true)
      squads?.guardUser(id, true)
      return conversations.continue(id, allowBypass, undefined, skipProjectSetup, true, beforeStart)
    })
  }
  wechat?.setActions({
    send: (id, text, ref, check) => sendUserMessage({ id, text, ref, queue: false, steer: false }, check),
    interrupt: interruptUserTurn,
    resume: (id, check) => {
      const beforeStart = () => {
        check()
        if (conversations.allowsBypass(id) || conversations.get(id).chatOptions?.permissionMode === 'bypass' ||
            !conversations.stages(id).length) throw new Rejection('wechat-resume-permission')
      }
      beforeStart()
      return continueAsUser(id, undefined, true, beforeStart)
    },
    respond: respondAsUser
  })
  const squadService = () => {
    if (!squads) throw new Rejection('squad-unavailable')
    return squads
  }
  const skillsLibrary = () => {
    if (!skills) throw new Rejection('skills-unavailable')
    return skills
  }
  const mcpServerStore = () => {
    if (!mcpServers) throw new Rejection('mcp-unavailable')
    return mcpServers
  }
  const accountStore = () => {
    if (!accounts) throw new Rejection('accounts-unavailable')
    return accounts
  }
  const imports = () => {
    if (!sessionImports) throw new Rejection('session-import-unavailable')
    return sessionImports
  }
  const ccSwitchImport = modelProviders ? new CcSwitchImport(modelProviders) : null
  const ccSwitchImporter = () => {
    if (!ccSwitchImport) throw new Rejection('model-providers-unavailable')
    return ccSwitchImport
  }
  const modelProviderStore = () => {
    if (!modelProviders) throw new Rejection('model-providers-unavailable')
    return modelProviders
  }
  const pluginService = () => {
    if (!plugins) throw new Rejection('plugins-unavailable', '当前 core 不支持插件')
    return plugins
  }
  // A conversation's to-dos, once it is known to be one.
  const todosOf = (id: string) => {
    if (!todos) throw new Rejection('todos-unavailable')
    conversations.get(id)
    return todos
  }
  const createFromSourceDraft = async (id: string, draftId: string, task: RpcParsedParams<'tasks.create'>) => {
    const automatic = sources.automatic
    const run = automatic?.pending(id)
    const draft = automatic?.taskDraft(id)
    if (!automatic || !run || draft?.id !== draftId) throw new Rejection('source-draft-changed', '任务草稿已更新，请重新打开')
    const conversation = conversations.get(id)
    if (!conversation.source || conversation.archivedAt != null) throw new Rejection('not-found', '排查事项来源不存在')
    const reserved = service.taskForInvestigation(id)
    const context = await sources.taskDraftContext(run, conversation.source, reserved?.sourceInvestigationOnly ? reserved.id : undefined)
    const created = await service.createTask(task, { ...context, repos: draft.task.repos, link: automatic.draftLink(id, draftId) })
    sources.fixLinked(created)
    automatic.draftConsumed(id)
    return created
  }

  const startRepair = async (id: string, draftId: string) => {
    const reserved = service.taskForInvestigation(id)
    const existing = reserved?.sourceInvestigationOnly ? null : reserved
    const isSameRepair = (task: NonNullable<typeof existing>) => task.id === draftId || service.sourceRepairDraftId(task.id) === draftId
    if (existing && !isSameRepair(existing)) throw new Rejection('source-draft-changed', '这个事项已有其他任务')
    const draft = sources.automatic?.taskDraft(id)
    const proposal = draft?.id === draftId ? draft.task : null
    const agent = existing?.agent ?? proposal?.agent
    if (!agent) throw new Rejection('source-draft-changed', '任务草稿已更新，请重新打开')
    if (existing && existing.status !== 'pending' && existing.status !== 'running') return existing
    if (existing?.conversationId && conversations.sourceDeliveryReceipt(id, `source-draft-start:${existing.id}`, 'uncertain')?.state === 'submitted') return existing
    const permissionMode = await conversations.interactiveRepairMode(agent)
    if (!existing && proposal) {
      const origin = conversations.get(id)
      const configured = sources.automatic?.pending(id)?.config?.projectPaths ?? []
      const registered = new Set(await Promise.all([...projects.recent(), ...configured, ...origin.projectPaths].map((dir) => realpath(dir).catch(() => null))))
      for (const { path } of proposal.repos) {
        const project = await realpath(path).catch(() => null)
        if (!project || !registered.has(project)) throw new Rejection('source-project-unknown', '请在修复方案里选择已登记的项目')
      }
      await conversations.validateStartOptions(agent, { permissionMode, model: proposal.model, effort: proposal.effort }, proposal.modelProvider ?? undefined)
    }
    const current = service.taskForInvestigation(id)
    const linked = current?.sourceInvestigationOnly ? null : current
    if (linked && !isSameRepair(linked)) throw new Rejection('source-draft-changed', '这个事项已有其他任务')
    const task = linked ?? (proposal && await createFromSourceDraft(id, draftId, {
      title: proposal.title, details: proposal.details, repos: proposal.repos.map(({ path }) => path), agent,
      dependsOn: proposal.dependsOn, launch: { modelProvider: proposal.modelProvider, model: proposal.model, effort: proposal.effort, permissionMode }
    }))
    if (!task) throw new Rejection('source-draft-changed', '任务草稿已更新，请重新打开')
    sources.automatic?.takeover(id)
    return service.start(task.id, false, undefined, { permissionMode })
  }
  sources.automatic?.setRepairStarter(startRepair)

  return {
    'support.starStatus': () => projectStar?.check() ?? { state: 'unavailable' },
    'support.star': ({ identity }) => projectStar?.star(identity) ?? { ok: false, problem: 'unavailable' },
    'pullRequests.check': ({ taskId, repoPath }) => requirePullRequests().check(taskId, repoPath),
    'pullRequests.baseBranches': ({ taskId, repoPath }) => requirePullRequests().baseBranches(taskId, repoPath),
    'pullRequests.draft': async ({ taskId, repoPath, base }) => {
      const task = service.get(taskId)
      if (!task.agent) throw new Rejection('missing-agent')
      const context = await requirePullRequests().draftContext(taskId, repoPath, base)
      const { conversationId } = task
      const answer = await quick.ask(task.agent, pullRequestPrompt(context), undefined, {
        kind: 'pullRequest', conversationId, baseline: () => conversationId ? conversations.costBaseline(conversationId) : EMPTY_BASELINE
      }, conversationId ? conversations.quickProvider(conversationId) : undefined)
      return { ...parsePullRequestDraft(answer.text, context), model: answer.model }
    },
    'pullRequests.create': (fields) => requirePullRequests().create(fields),
    'pullRequests.list': ({ taskId }) => requirePullRequests().list(taskId),
    'pullRequests.listAll': () => requirePullRequests().listAll(),
    'pullRequests.refresh': ({ taskId, repoPath }) => requirePullRequests().refresh(taskId, repoPath, true),
    'pullRequests.unlink': ({ taskId, repoPath }) => { requirePullRequests().unlink(taskId, repoPath); return OK },
    'pullRequests.watch': ({ taskId, open }, connection) => { requirePullRequests().watch(taskId, open, connection); return OK },
    'pullRequests.merge': ({ taskId, repoPath, method, expectedHeadSha }) => requirePullRequests().merge(taskId, repoPath, method, expectedHeadSha),
    'pullRequests.agentCreate': ({ conversationId, ...fields }) => requireAgentPullRequests().run(conversationId, fields),
    'pullRequests.handoff': ({ taskId, repoPath, kind, ids }) => {
      const { conversationId } = service.get(taskId)
      const run = () => requirePullRequests().handoff(taskId, repoPath, kind, ids)
      return conversationId ? userSent(conversationId, run) : run()
    },
    'plugins.recommended': () => pluginService().recommended(),
    'plugins.installRecommended': ({ id }) => pluginService().installRecommended(id),
    'plugins.list': () => pluginService().list(),
    'plugins.checkUpdates': ({ refresh }) => pluginService().checkUpdates(refresh),
    'plugins.install': ({ source }) => pluginService().install(source),
    'plugins.githubPackages': ({ repository }) => pluginService().githubPackages(repository),
    'plugins.update': ({ id }) => pluginService().update(id),
    'plugins.setEnabled': ({ id, enabled }) => pluginService().setEnabled(id, enabled),
    'plugins.rollback': ({ id, version }) => pluginService().rollback(id, version),
    'plugins.uninstall': async ({ id }) => { await pluginService().uninstall(id); return OK },
    'plugins.pageFiles': ({ id, page }) => pluginService().pageFiles(id, page),
    'plugins.pageCall': ({ id, page, method, params }, connection) => pluginService().pageCall(id, page, method, params, (tabId) => connection.notify('browser.showTab', { tabId })),
    'agentProfiles.list': () => profileService().list(),
    'agentProfiles.save': ({ id, ...fields }) => profileService().save(fields, id),
    'agentProfiles.archive': ({ id, archived }) => profileService().archive(id, archived),
    'agentProfiles.available': ({ id }) => profileService().available(id),
    'agentMemories.list': ({ profileId }) => memoryService().list(profileId),
    'agentMemories.save': ({ profileId, id, text, project }) => memoryService().save(profileId, text, project, id),
    'agentMemories.remove': ({ id }) => { memoryService().remove(id); return OK },
    'agentMemories.accept': ({ id }) => memoryService().accept(id),
    'agentMemories.clear': ({ profileId }) => { memoryService().clear(profileId); return OK },
    'agentMemories.configure': ({ profileId, ...settings }) => { memoryService().configure(profileId, settings); return OK },
    'agentMemories.scope': ({ conversationId }) => memoryService().of(conversationId),
    'agentMemories.remember': ({ conversationId, ...input }) => memoryService().remember(conversationId, input),
    'agentMemories.forget': ({ conversationId, id }) => ({ ...OK, text: memoryService().forget(conversationId, id).text }),
    'agentMemories.note': ({ conversationId, profileId, ...input }) => memoryService().note(conversationId, profileId, input),
    'agentMemories.readHistory': ({ conversationId, ...read }) => { memoryService().readHistory(conversationId, read); return OK },
    'agentCalls.list': ({ id, read }) => read ? profileService().read(id) : profileService().calls(id),
    'agentCalls.targets': ({ id }) => profileService().targets(id),
    'conversations.mentionTargets': (options) => ({ agents: profileService().draftTargets(options.profileId), squads: teamCalls().draftTargets(options) }),
    'agentCalls.dispatch': ({ id, profileId, agent, modelProvider, model, effort, capability, instruction, ref, workspace, scope }) => {
      const target = profileId && !agent ? profileId : agent && !profileId ? { agent, modelProvider, model, effort, capability } : null
      if (!target) throw new Rejection('invalid-params', '请指定 profileId 或 agent 之一')
      return profileService().dispatch(id, target, instruction, ref, workspace, scope)
    },
    'agentCalls.cancel': ({ id, callId }) => profileService().cancel(id, callId),
    'agentCalls.resumeCheck': ({ id, callId }) => profileService().resumeCheck(id, callId),
    'agentCalls.resume': ({ id, callId, note }) => profileService().resume(id, callId, note),
    'agentCalls.redirect': ({ id, callId, note }) => profileService().redirect(id, callId, note),
    'agentCalls.steer': async ({ id, callId, text }) => { await profileService().steer(id, callId, text); return OK },
    'squadCalls.targets': ({ id }) => teamCalls().targets(id),
    'squadCalls.dispatch': ({ id, squadId, instruction, ref, images }) => teamCalls().dispatch(id, squadId, instruction, ref, images),
    'squadCalls.list': ({ id, read }) => teamCalls().list(id, read),
    'squadCalls.cancel': ({ id, callId }) => teamCalls().cancel(id, callId),
    'squads.list': () => squadService().list(),
    'squads.create': (fields) => squadService().create(fields),
    'squads.update': ({ id, ...fields }) => squadService().update(id, fields),
    'squads.archive': ({ id, archived }) => squadService().archive(id, archived),
    'squads.activeRuns': () => squadService().activeRuns(),
    'squads.runs': ({ id }) => squadService().runs(id),
    'squads.start': ({ id, squadId, plan, planFirst, permissionMode, allowBypass }) => squadService().start(id, allowBypass, { permissionMode }, squadId, plan, planFirst),
    'squads.control': ({ id, action }) => squadService().control(id, action),
    'squads.setPermissionMode': ({ id, permissionMode }) => squadService().setPermissionMode(id, permissionMode),
    'squads.retry': ({ id, workId }) => squadService().retry(id, workId),
    'squads.roster': ({ id }) => squadService().roster(id),
    'squads.dispatch': ({ id, memberId, instruction, capability, retryOf }) => squadService().dispatch(id, memberId, instruction, capability, retryOf),
    'squads.finish': async ({ id, summary }) => { await squadService().finish(id, summary); return OK },
    'git.openProject': async ({ path }) => {
      const project = await git.openProject(path)
      projects.remember([project.project])
      return project
    },
    'git.status': (target) => git.status(target),
    'git.favorite': async ({ ref, favorite, ...target }) => { await git.favorite(target, ref, favorite); return OK },
    'git.history': ({ ref, offset, query, tips, ...target }) => git.history(target, ref, offset, query, tips),
    'git.detail': ({ sha, parent, ...target }) => git.detail(target, sha, parent),
    'git.containing': ({ sha, ...target }) => git.containing(target, sha),
    'git.diff': ({ base, sha, file, ...target }) => git.diff(target, base, sha, file),
    'git.compare': ({ ref, direct, ...target }) => git.compare(target, ref, direct),
    'git.execute': ({ action, ...target }) => git.execute(target, action),
    'git.outgoing': ({ remote, name, ...target }) => git.outgoing(target, remote, name),
    'git.commitMessage': async ({ model, ...target }) => {
      const { agent, dir } = git.writer(target)
      const context = await commitContext(dir)
      const conversationId = target.kind === 'conversation' ? target.id : target.kind === 'task' ? service.get(target.id).conversationId : null
      const answer = await quick.ask(agent, commitMessagePrompt(context), model, {
        kind: 'commitMessage', conversationId,
        baseline: () => conversationId ? conversations.costBaseline(conversationId) : EMPTY_BASELINE
      }, conversationId ? conversations.quickProvider(conversationId) : undefined)
      return { message: cleanCommitMessage(answer.text), model: answer.model }
    },
    'pets.list': ({ refresh }) => petLibrary().list(refresh),
    'pets.install': ({ id }) => petLibrary().install(id),
    'pets.cancel': ({ id }) => { petLibrary().cancel(id); return OK },
    'pets.remove': ({ id }) => petLibrary().remove(id),
    'pets.read': ({ id }) => petLibrary().read(id),
    'system.hello': ({ client }, connection) => {
      if (client?.kind === 'mobile') mobileService().authorize(connection, client.deviceId)
      // From here on the connection may only run that conversation's tools.
      if (client?.kind === 'channel-tools') {
        if (!conversations.get(client.conversationId).channel) throw new Rejection('channel-not-found', 'this conversation answers no channel')
        holdToChannelTools(connection, client.conversationId)
      }
      return hello()
    },
    'channels.list': ({ profileId }) => channelService().list(profileId),
    'channels.save': (input) => channelService().save(input),
    'channels.remove': ({ id }) => channelService().remove(id),
    'channels.requests': ({ channelId, before, limit }) => channelService().requests(channelId, before ?? null, limit),
    'channels.readiness': () => channelService().readiness(),
    'channels.toolCalls': ({ requestId }) => channelService().toolCalls(requestId),
    'channels.taskReports': ({ taskId }) => channelService().taskReports(taskId),
    'channels.taskFeedback': ({ taskId }) => channelService().taskFeedback(taskId),
    'channels.continueTask': ({ taskId }) => userTask(taskId, () => channelService().continueTask(taskId)),
    'channelTools.call': ({ conversationId, tool, arguments: args }, connection) => {
      // Only Antumi's MCP server for that conversation asks, never a client for another's.
      if (!ownsChannelTools(connection, conversationId)) throw new Rejection('channel-tools-only', 'only a channel conversation\'s own tools may call this')
      return channelService().callTool(conversationId, tool, args)
    },
    'channelTools.list': ({ conversationId }, connection) => {
      if (!ownsChannelTools(connection, conversationId)) throw new Rejection('channel-tools-only', 'only a channel conversation\'s own tools may list these')
      return channelService().toolSpecs(conversationId)
    },
    'wechatRemote.status': (_, connection) => {
      const status = wechatService().status()
      connection.watchingWechat = true
      return status
    },
    'wechatRemote.beginPairing': () => wechatService().beginPairing(),
    'wechatRemote.cancelPairing': ({ id }) => wechatService().cancelPairing(id),
    'wechatRemote.submitPin': ({ id, pin }) => wechatService().submitPin(id, pin),
    'wechatRemote.confirmPairing': ({ id, conversationId }) => wechatService().confirmPairing(id, conversationId),
    'wechatRemote.bindConversation': ({ conversationId, retainAllowed }) => wechatService().bindConversation(conversationId, retainAllowed),
    'wechatRemote.setConversationAccess': ({ conversationId, allowed }) => wechatService().setConversationAccess(conversationId, allowed),
    'wechatRemote.setNotification': ({ kind, enabled }) => wechatService().setNotification(kind, enabled),
    'wechatRemote.setEnabled': ({ enabled }) => wechatService().setEnabled(enabled),
    'wechatRemote.remove': () => wechatService().remove(),
    'mobile.status': () => mobileService().status(),
    'mobile.setEnabled': ({ enabled }) => mobileService().setEnabled(enabled),
    'mobile.setPort': ({ port }) => mobileService().setPort(port),
    'mobile.setPushUrl': ({ url }) => mobileService().setPushUrl(url),
    'mobile.setExtraHosts': ({ hosts }) => mobileService().setExtraHosts(hosts),
    'mobile.setRelay': ({ server, port, bandwidth }) => mobileService().setRelay(server, port, bandwidth ?? null),
    'mobile.removeRelay': () => mobileService().removeRelay(),
    'mobile.relaySetup': () => mobileService().relaySetup(),
    'mobile.setBridge': ({ address }) => mobileService().setBridge(address),
    'mobile.removeBridge': () => mobileService().removeBridge(),
    'mobile.bridgeInstallScript': () => mobileService().bridgeInstallScript(),
    'mobile.beginPairing': () => mobileService().beginPairing(),
    'mobile.cancelPairing': () => mobileService().cancelPairing(),
    'mobile.confirmPairing': ({ pairingId, access }) => mobileService().confirmPairing(pairingId, access),
    'mobile.setAccess': ({ deviceId, access }) => mobileService().setAccess(deviceId, access),
    'mobile.revoke': ({ deviceId }) => mobileService().revoke(deviceId),
    'mobile.pushKey': (_params, connection) => mobileService().pushKey(connection),
    'mobile.setPush': ({ subscription }, connection) => { mobileService().setPush(connection, subscription); return OK },
    'files.resolve': ({ conversationId, roots, path }) => files.resolve(fileScope(conversationId, roots), path),
    'files.read': ({ conversationId, roots, path }) => files.read(fileScope(conversationId, roots), path),
    'visualizations.read': ({ conversationId, stageId, path }) => {
      const roots = previewProjects(conversationId)
      const stage = conversations.stages(conversationId).find((each) => each.id === stageId)
      if (!stage || agentDescriptor(stage.agent).inlineVisualizations !== 'codex') throw new Rejection('visualization-unsupported')
      return readCodexVisualization(codexScope(stage, roots), path, [conversations.previewRoot(conversationId)], previews.granted(conversationId, path))
    },
    'previews.directory': async ({ conversationId }) => ({ path: await conversations.previewDirectory(conversationId) }),
    'previews.check': ({ conversationId, path }) => previews.check(conversationId, path),
    'previews.grant': async ({ conversationId, path }) => { await previews.grant(conversationId, path); return OK },
    'previews.read': async ({ conversationId, path, resource }) => {
      const bytes = await previews.read(conversationId, path, resource)
      return bytes ? { data: bytes.toString('base64') } : null
    },
    'files.list': ({ conversationId, roots, path }) => files.list(fileScope(conversationId, roots), path),
    'files.write': ({ conversationId, roots, path, text, expectedMtimeMs }) => files.write(fileScope(conversationId, roots), path, text, expectedMtimeMs),
    'system.awakeStatus': () => awake.status(),
    'system.setAwakeMode': ({ mode }) => awake.setMode(mode),
    'system.agentProxyStatus': ({ refresh }) => { if (!agentProxy) throw new Rejection('agent-proxy-unavailable'); return agentProxy.status(refresh) },
    'system.testAgentProxy': (params) => { if (!agentProxy) throw new Rejection('agent-proxy-unavailable'); return agentProxy.test(params) },
    'system.chatSettings': () => chatSettings.current(),
    'system.setChatSettings': (patch) => chatSettings.update(patch),
    'knowledge.vaults': () => readObsidianVaults(),
    'knowledge.inspect': ({ path }) => inspectKnowledgeFolder(path),
    'skills.list': () => [...skillsLibrary().list()],
    'skills.recommended': () => [...skillsLibrary().recommended()],
    'skills.local': () => localSkillFolders(),
    'skills.search': ({ query }) => { skillsLibrary(); return searchSkills(query) },
    'skills.install': ({ url }) => skillsLibrary().install(url),
    'skills.setActivation': ({ id, activation }) => skillsLibrary().setActivation(id, activation),
    'skills.readme': async ({ id }) => ({ text: await skillsLibrary().readme(id) }),
    'skills.checkUpdate': ({ id }) => skillsLibrary().checkUpdate(id),
    'skills.update': ({ id, commit, allowUnavailable }) => skillsLibrary().update(id, commit, allowUnavailable),
    'skills.rollback': ({ id }) => skillsLibrary().rollback(id),
    'skills.remove': async ({ id }) => { await skillsLibrary().remove(id); return OK },
    'mcpServers.list': () => [...mcpServerStore().list()],
    'mcpServers.save': (input) => mcpServerStore().save(input),
    'mcpServers.setEnabled': ({ name, enabled }) => mcpServerStore().setEnabled(name, enabled),
    'mcpServers.remove': async ({ name }) => { await mcpServerStore().remove(name); return OK },
    'mcpServers.probe': ({ name }) => mcpServerStore().probe(name),
    'mcpServers.importable': () => mcpServerStore().importable(),
    'mcpServers.import': ({ items, agents }) => mcpServerStore().import(items, agents),
    'sessionImports.list': async () => ({ sessions: await imports().list(), warnings: imports().diagnostics() }),
    'sessionImports.import': async ({ sessions }) => ({ conversations: await imports().import(sessions) }),
    'modelProviders.previewCcSwitch': ({ directory }) => ccSwitchImporter().preview(directory),
    'modelProviders.importCcSwitch': ({ token, ids }) => ccSwitchImporter().import(token, ids),
    'modelProviders.list': () => modelProviderStore().list(),
    'modelProviders.save': (input) => modelProviderStore().save(input),
    'modelProviders.remove': async ({ id }) => { await modelProviderStore().remove(id); return OK },
    'modelProviders.probe': ({ id }) => modelProviderStore().probe(id),
    'modelProviders.fetchModels': (query) => modelProviderStore().fetchModels(query),
    'accounts.list': () => accountStore().list(),
    'accounts.add': ({ agent, label, key }) => accountStore().add(agent, label, key),
    'accounts.setKey': ({ agent, id, key }) => accountStore().setKey(agent, id, key),
    'accounts.login': ({ agent, id }) => accountStore().login(agent, id),
    'accounts.rename': ({ agent, id, label }) => accountStore().rename(agent, id, label),
    'accounts.remove': async ({ agent, id }) => { await accountStore().remove(agent, id); return OK },
    'accounts.activate': async ({ agent, id }) => {
      const accounts = await accountStore().activate(agent, id)
      conversations.invalidateCli(agent)
      return accounts
    },
    'accounts.setAutoSwitch': ({ autoSwitch }) => accountStore().setAutoSwitch(autoSwitch),
    'debug.wire': ({ id, stageId, before }) => {
      const known = new Map(conversations.stages(id).map((stage) => [stage.id, stage]))
      const stages = wire.stages(id)
        .map((found) => {
          const stage = known.get(found.stageId)
          return {
            stageId: found.stageId,
            agent: stage?.agent ?? null,
            startedAt: stage?.startedAt ?? found.createdAt,
            endedAt: stage ? stage.endedAt : null,
            bytes: found.bytes,
            file: wire.file(id, found.stageId)
          }
        })
        .sort((a, b) => b.startedAt - a.startedAt)
      const shown = stages.find((stage) => stage.stageId === stageId) ?? stages[0]
      if (!shown) return { stages, stageId: null, entries: [], before: null }
      return { stages, stageId: shown.stageId, ...wire.page(id, shown.stageId, before) }
    },
    'debug.watchWire': ({ id }, connection) => {
      conversations.get(id)
      connection.wiring.add(id)
      return OK
    },
    'debug.unwatchWire': ({ id }, connection) => { connection.wiring.delete(id); return OK },
    'debug.wireUsage': () => wire.usage(),
    'debug.clearWire': () => wire.clear(),
    'system.agentCliStatus': ({ agent, refresh }) => maintenance().list(agent, refresh),
    'system.upgradeAgentCli': ({ agent }) => maintenance().upgrade(agent),
    'system.cancelAgentCliUpgrade': ({ agent }) => maintenance().cancel(agent),
    'system.environment': ({ refresh }) => environment.check(refresh ?? false),
    'system.installAgentCli': ({ agent }) => cliInstaller.install(agent),
    'tasks.list': ({ status }) => service.list(status),
    'tasks.get': ({ id }) => service.get(id),
    'tasks.create': (params, connection) => {
      // A squad is set up on the computer, with the agent profiles it runs.
      if (connection.mobile && params.squadId) throw new Rejection('mobile-not-allowed', 'squads are set up on the computer')
      requireRecentForPhone(connection, params.repos ?? [])
      return service.createTask(params)
    },
    'tasks.update': (params) => userTask(params.id, () => service.update(params)),
    'tasks.startOptions': ({ id }) => service.startOptions(id),
    'tasks.move': async ({ id, status }) => {
      if (service.isLaunching(id)) throw new Rejection('run-in-progress')
      if (service.get(id).squadId && status === 'done') await squads?.cancel(id)
      return userTask(id, () => service.move(id, status))
    },
    'tasks.redo': ({ id, reason }) => userTask(id, () => service.redo(id, reason)),
    'tasks.cancel': ({ id, reason }) => userTask(id, () => service.cancel(id, reason)),
    'tasks.reopen': ({ id }) => userTask(id, () => service.reopen(id)),
    'tasks.start': ({ id, allowBypass, ...options }) => userTask(id, () => service.start(id, allowBypass, undefined, options)),
    // Going on by hand in a task's chat is the user acting there, as in a free conversation.
    'tasks.resumeChat': ({ id, allowBypass }, connection) => resumeTaskChat(id, allowBypass, Boolean(connection.mobile)),
    'tasks.submit': ({ id }) => userTask(id, () => service.submitChecked(id)),
    'tasks.handoff': ({ id, agent, note, allowBypass, permissionMode, model, effort, references, images, modelProvider }) => service.handoff(id, agent, note, allowBypass, { permissionMode, model, effort, references, images, modelProvider }),
    'tasks.savePlan': ({ id, stageId, requestId }) => service.savePlan(id, stageId, requestId),
    'tasks.delete': async ({ id }) => {
      await service.delete(id)
      return OK
    },
    'tasks.addImages': ({ id, images }) => service.addImages(id, images),
    'tasks.updateImage': ({ id, attachmentId, name }) => service.updateImage(id, attachmentId, name),
    'tasks.removeImage': ({ id, attachmentId }) => service.removeImage(id, attachmentId),
    'tasks.branches': ({ id }) => service.branches(id),
    'tasks.changes': ({ id }) => service.changes(id),
    'tasks.diff': ({ id, repo, file }) => service.diff(id, repo, file),
    'conversations.list': ({ includeTasks, includeSquads, includeDelegates }) => conversations.list(includeTasks, includeSquads, includeDelegates),
    'conversations.get': ({ id }) => conversations.get(id),
    'conversations.configuration': ({ id }) => conversations.configuration(id),
    'conversations.ownsProcess': async ({ id, pid }, connection) => {
      if (connection.channelTools && !ownsChannelTools(connection, id)) throw new Rejection('channel-tools-only', 'only a channel conversation\'s own tools may ask this')
      const stageId = conversations.stages(id).findLast((stage) => stage.endedAt === null)?.id
      return { owns: await conversationOwnsProcess((params) => sessions.request('processUnder', params), id, pid, stageId) }
    },
    'conversations.helper': ({ id }) => conversations.helper(id),
    'conversations.create': ({ requestId, ...options }, connection) => {
      const { agent, projectPaths, worktree, branch, allowBypass, permissionMode, model, effort, deferStart, deferWorkspace, helperOf, modelProvider, profileId, account, firstMessageRef } = options
      if (connection.mobile && (helperOf || profileId)) throw new Rejection('mobile-project-not-recent', 'pick a recent project')
      const create = (id?: string, request?: { deviceId: string; requestId: string }) => {
        if (firstMessageRef && (!connection.mobile || !worktree || !deferStart || deferWorkspace || branch)) {
          throw new Rejection('invalid-params', 'Original project files require a deferred phone chat in a new worktree.')
        }
        requireRecentForPhone(connection, projectPaths)
        const profile = profileId ? profileService().get(profileId) : undefined
        if (profile && (profile.agent !== agent || helperOf)) throw new Rejection('invalid-params', '智能体配置与会话不匹配')
        const firstFile = firstMessageRef && connection.mobile ? {
          ref: firstMessageRef, deviceId: connection.mobile.deviceId, pairedAt: mobileService().operatingPairing(connection.mobile.deviceId)
        } : undefined
        return conversations.create(agent, projectPaths, allowBypass, { permissionMode: profile?.capability === 'readOnly' ? agentDescriptor(agent).readOnlyMode : permissionMode,
          model: model ?? profile?.model ?? undefined, effort: effort ?? profile?.effort ?? undefined, worktree, branch, deferStart, deferWorkspace, helperOf,
          modelProvider: profile?.modelProvider ?? modelProvider, profile, ...(account ? { account } : {}) }, null, id, null, null, request, firstFile)
      }
      if (!requestId) return create()
      if (!connection.mobile || !deferStart || branch) throw new Rejection('invalid-params', 'Creation requests require a deferred phone chat.')
      const { deviceId } = connection.mobile
      const request = { deviceId, requestId }
      return conversations.createForPhone(request, JSON.stringify(options), (id) => create(id, request))
    },
    'conversations.searchProjectFiles': ({ scope, query }, connection) => searchScopedFiles(scopedProjects(scope, connection).roots, query),
    'conversations.validateProjectFiles': async ({ scope, workspace, firstMessage, targets }, connection) => {
      const fileScope = (): { roots: readonly string[]; workspace: string | undefined; alias?: string } => {
        const current = scopedProjects(scope, connection)
        if (!firstMessage) return current
        if (scope.kind !== 'conversation' || !connection.mobile || targets.some(({ relative }) => relative !== null)) {
          return { ...current, roots: [] }
        }
        const { deviceId } = connection.mobile
        const first = { deviceId, pairedAt: mobileService().operatingPairing(deviceId), ref: firstMessage.ref }
        const root = phoneFileSourceRoot(firstMessage.source, current.workspace ?? '', current.roots, first, conversations.phoneFileOrigin(scope.id))
        return root ? { ...current, roots: [root] } : { ...current, alias: firstMessage.source }
      }
      const before = fileScope()
      if (workspace !== undefined && workspace !== before.workspace) return { status: 'workspace-changed' }
      const status = await validateScopedFiles(before.roots, before.workspace, targets, before.alias)
      const after = fileScope()
      if (before.workspace !== after.workspace || before.alias !== after.alias || before.roots.length !== after.roots.length ||
        before.roots.some((root, index) => root !== after.roots[index])) return { status: 'workspace-changed' }
      return { status }
    },
    'conversations.chatCatalog': ({ agent, modelProvider, refresh }, connection) => conversations.chatCatalog(agent, modelProvider, !connection.mobile && refresh),
    'conversations.chatCatalogProblem': ({ agent }) => conversations.chatCatalogProblem(agent),
    'conversations.chatCommands': (params) => {
      if ('id' in params) {
        const conversation = conversations.get(params.id)
        if (conversation.taskId || conversation.discussionId || conversation.channel || conversation.archivedAt != null) return null
        return conversations.chatCommands(conversation.agent, conversation.projectPaths, {
          cwd: conversation.workspacePath, profile: conversation.profile ?? undefined,
          account: conversation.chatOptions?.account ?? undefined, modelProvider: conversation.modelProvider ?? undefined
        })
      }
      const profile = params.profileId ? profileService().get(params.profileId) : undefined
      if (profile && profile.agent !== params.agent) throw new Rejection('invalid-params', '智能体配置与会话不匹配')
      return conversations.chatCommands(params.agent, params.projectPaths, { ...params, profile })
    },
    'conversations.translate': ({ id, text, to, model }) => translations.translate(conversations.get(id).agent, text, to, model, { kind: 'translation', conversationId: id, baseline: () => conversations.costBaseline(id) }, conversations.quickProvider(id)),
    'conversations.setAdditionalProjects': ({ id, projectPaths }) => conversations.setAdditionalProjects(id, projectPaths),
    'conversations.addProject': ({ id, projectPath }) => conversations.addProject(id, projectPath),
    'conversations.rename': ({ id, title }) => { notChannel(id); return conversations.rename(id, title) },
    'conversations.setPinned': ({ id, pinned }) => { notChannel(id); return conversations.setPinned(id, pinned) },
    'todos.list': ({ id }) => todosOf(id).list(id),
    'todos.open': () => {
      if (!todos) throw new Rejection('todos-unavailable')
      return todos.open()
    },
    'todos.add': ({ id, ...group }) => todosOf(id).add(id, group),
    'todos.check': ({ id, groupId, itemId, done }) => todosOf(id).check(id, groupId, itemId, done),
    'todos.edit': ({ id, groupId, itemId, text }) => todosOf(id).edit(id, groupId, itemId, text),
    'todos.remove': ({ id, groupId, itemId }) => todosOf(id).remove(id, groupId, itemId),
    'conversations.setArchived': ({ id, archived }) => { notChannel(id); return conversations.setArchived(id, archived) },
    'conversations.continue': ({ id, allowBypass, skipProjectSetup }) => continueAsUser(id, allowBypass, skipProjectSetup),
    'conversations.handoff': ({ id, agent, note, stopRunning, allowBypass, permissionMode, model, effort, references, images, modelProvider }) => { sources.automatic?.takeover(id); return conversations.handoff(id, agent, note, stopRunning, allowBypass, { permissionMode, model, effort, references, images, modelProvider }) },
    'conversations.fork': ({ id, stageId, itemId }) => conversations.fork(id, stageId, itemId),
    'conversations.rewindCheck': ({ id, stageId, itemId }) => conversations.rewindCheck(id, stageId, itemId),
    'conversations.rewind': ({ id, stageId, itemId, text, images, references, restoreFiles }) => {
      notChannel(id)
      return userSent(id, async () => {
        profiles?.guardUser(id, true)
        squads?.guardUser(id, true)
        const result = await conversations.rewind(id, stageId, itemId, text, images, references, restoreFiles)
        reviews?.userSaid(id, text)
        return result
      })
    },
    // A mode the user picks is theirs to answer for: a run nobody watched stops answering for them.
    'conversations.setModelProvider': ({ id, modelProvider }) => { notChannel(id); profiles?.guardUser(id, true); squads?.guardUser(id, true); return conversations.setModelProvider(id, modelProvider) },
    'conversations.setAccount': ({ id, account }) => { notChannel(id); profiles?.guardUser(id, true); squads?.guardUser(id, true); return conversations.setAccount(id, account) },
    'conversations.setOption': async ({ id, option, value }, connection) => {
      notChannel(id)
      profiles?.guardUser(id, true)
      squads?.guardUser(id, true)
      if (option === 'permissionMode') {
        if (connection.mobile && value === 'bypass' && conversations.get(id).taskId) confirmPhoneBypass(id)
        conversations.attend(id)
      }
      await conversations.setOption(id, option, value)
      return OK
    },
    'conversations.send': async (params, connection) => {
      const { id, ref, deliveryAttempt } = params
      const check = () => {
        const { taskId } = conversations.get(id)
        if (taskId && service.isLaunching(taskId) && service.get(taskId).sourceInvestigationConversationId === id) {
          throw new Rejection('run-in-progress')
        }
        if (connection.mobile) taskChatReadyForPhone(id)
      }
      check()
      if (!connection.mobile) return sendUserMessage(params, check)
      const proof = params.projectFileVerification || params.references?.some(({ target }) => target.kind === 'file' || target.kind === 'directory')
        ? phoneFileProof(params, connection.mobile.deviceId) : undefined
      if (!ref) return sendUserMessage(params, check, proof)
      const key = id + '/' + ref
      // Reserve before any send can await preparation, including an older phone's request.
      conversations.rejectClosedMobileSend(id, ref, deliveryAttempt)
      if (mobileSendsInFlight.has(key)) throw new Rejection('delivery-uncertain', 'A send with this reference is already in progress.')
      mobileSendsInFlight.add(key)
      try { return await sendUserMessage(params, check, proof) }
      finally { mobileSendsInFlight.delete(key) }
    },
    'conversations.recoverFirstSend': ({ id, ref, attempt }) => {
      guardChatChanges(id)
      if (mobileSendsInFlight.has(id + '/' + ref)) return { status: 'uncertain' }
      // With no send in flight, the persistent closure also prevents a late request from starting.
      return { status: conversations.closeUnsubmittedFirstSend(id, ref, attempt) }
    },
    'conversations.moveQueued': ({ id, ref, direction }) => { notChannel(id); conversations.moveQueued(id, ref, direction); return OK },
    'conversations.cancelQueued': ({ id, ref, requireQueued }) => { notChannel(id); conversations.cancelQueued(id, ref, requireQueued); return OK },
    'conversations.sendQueued': ({ id, ref, now }, connection) => {
      notChannel(id)
      if (connection.mobile) {
        taskChatReadyForPhone(id)
        profiles?.guardUser(id, true)
        squads?.guardUser(id, true)
      }
      return userSent(id, async () => { await conversations.sendQueued(id, ref, now); return OK })
    },
    'conversations.setUsageLimitAutoContinue': ({ id, stageId, itemId, autoContinue }) => { notChannel(id);
      if (autoContinue) sources.automatic?.takeover(id)
      limits.setAutoContinue(id, stageId, itemId, autoContinue)
      return OK
    },
    'conversations.retryUsageLimit': async ({ id, stageId, itemId }) => { notChannel(id); await limits.retry(id, stageId, itemId); sources.automatic?.answered(id); return OK },
    'conversations.retryTurn': async ({ id, stageId, itemId, syncOnly }) => {
      guardChatChanges(id)
      const { taskId } = conversations.get(id)
      if (syncOnly) {
        await conversations.retryTurn(id, stageId, itemId, undefined, true)
        return OK
      }
      if (taskId) service.checkResumeChat(taskId, id)
      await userActed(id, () => conversations.retryTurn(id, stageId, itemId, taskId ? {
        resume: () => {
          service.checkResumeChat(taskId, id)
          return service.resumeChat(taskId, undefined, true)
        },
        checkSend: () => service.checkChatSend(taskId, conversations.get(id))
      } : undefined))
      sources.automatic?.answered(id)
      return OK
    },
    'conversations.resolveDelegationDelivery': async ({ id, batchId, action }) => { notChannel(id); await conversations.resolveDelegationDelivery(id, batchId, action); return OK },
    'conversations.interrupt': ({ id, settle }) => interruptUserTurn(id, undefined, settle),
    'conversations.stopBackground': async ({ id, itemId }) => { notChannel(id); await conversations.stopBackground(id, itemId); return OK },
    'conversations.respond': ({ id, requestId, ...answer }) => respondAsUser(id, requestId, answer),
    // Read after subscribing, so an item that changes in between reaches the client either way.
    'conversations.watchChat': ({ id, limit, delivery }, connection) => {
      connection.watching.add(id)
      const result = page(conversations.chatPage(id, undefined, limit))
      return delivery ? { ...result, deliveryStatus: conversations.sendDeliveryStatus(id, delivery.ref, delivery.attempt) } : result
    },
    'conversations.unwatchChat': ({ id }, connection) => { connection.watching.delete(id); return OK },
    'conversations.chatItems': ({ id, before, limit }) => page(conversations.chatPage(id, before, limit)),
    // Any idle time will do: Infinity is past every agent's last activity.
    'conversations.releaseIdle': async () => ({ released: await conversations.releaseIdle(Infinity) }),
    'conversations.stop': async ({ id }) => {
      const stopped = await userActed(id, async () => {
        const child = conversations.get(id)
        if (child.agentCallId && child.parentConversationId) { await profiles?.cancel(child.parentConversationId, child.agentCallId); return conversations.get(id) }
        await profiles?.cancelForParent(id)
        const run = squads?.roster(id)
        if (run?.leaderConversationId === id && run.state === 'running') await squads?.control(run.id, 'stop')
        return conversations.stop(id)
      })
      sources.automatic?.takeover(id, 'user-stopped')
      return stopped
    },
    'conversations.delete': async ({ id }) => { if (service.taskForInvestigation(id)) throw new Rejection('task-conversation', '请从关联任务管理这条会话'); profiles?.guardUser(id, true); await profiles?.cancelForParent(id); squads?.guardUser(id, true); await conversations.delete(id); return OK },
    'conversations.messages': ({ id }) => conversations.messages(id),
    'conversations.stages': ({ id }) => conversations.stages(id),
    'conversations.branches': ({ id }) => conversations.branches(id),
    'conversations.branchOptions': ({ id }) => conversations.branchOptions(id),
    'projects.branches': ({ path }, connection) => {
      requireRecentForPhone(connection, [path])
      return conversations.projectBranchOptions(path)
    },
    'conversations.switchBranch': async ({ id, project, ref }) => { await git.execute({ kind: 'conversation', id, project }, { kind: 'switch', ref }); return conversations.get(id) },
    'conversations.createBranch': async ({ id, project, name }) => { await git.execute({ kind: 'conversation', id, project }, { kind: 'create', name, ref: 'HEAD', checkout: true }); return conversations.get(id) },
    'conversations.commitPush': async ({ id, project, message }) => { const result = await git.execute({ kind: 'conversation', id, project }, { kind: 'commit', message, push: true }); return { commit: result.commit ?? '', branch: result.branch ?? '', upstream: result.upstream ?? '' } },
    'conversations.commit': async ({ id, project, message }) => { const result = await git.execute({ kind: 'conversation', id, project }, { kind: 'commit', message, push: false }); return { commit: result.commit ?? '', branch: result.branch ?? '' } },
    'conversations.push': async ({ id, project }) => { const result = await git.execute({ kind: 'conversation', id, project }, { kind: 'push' }); return { branch: result.branch ?? '', upstream: result.upstream ?? '' } },
    'conversations.search': ({ query, includeTasks }) => conversations.search(query, includeTasks),
    'conversations.changes': ({ id }) => conversations.changes(id),
    'conversations.diff': ({ id, project, file }) => conversations.diff(id, project, file),
    // The agent's side: its MCP server is launched for one conversation and names it here. The
    // token in core.json already grants everything, so this scopes correctness, not trust.
    'browser.tabs': ({ conversationId }) => browser.agentTabs(conversationId),
    'browser.open': ({ conversationId, url, viewport }) => browser.open(conversationId, url, viewport),
    'browser.navigate': ({ conversationId, tabId, to, viewport }) => browser.navigate(conversationId, tabId, to, viewport),
    'browser.setViewport': ({ conversationId, tabId, viewport }) => browser.setViewport(conversationId, tabId, viewport),
    'browser.snapshot': ({ conversationId, tabId }) => browser.snapshot(conversationId, tabId),
    'browser.screenshot': ({ conversationId, tabId, ...options }) => browser.screenshot(conversationId, tabId, options),
    'browser.click': ({ conversationId, tabId, ...params }) => browser.click(conversationId, tabId, params),
    'browser.type': ({ conversationId, tabId, ...params }) => browser.type(conversationId, tabId, params),
    'browser.press': ({ conversationId, tabId, ...params }) => browser.press(conversationId, tabId, params),
    'browser.hover': ({ conversationId, tabId, ...params }) => browser.hover(conversationId, tabId, params),
    'browser.scroll': ({ conversationId, tabId, ...params }) => browser.scroll(conversationId, tabId, params),
    'browser.select': ({ conversationId, tabId, ...params }) => browser.select(conversationId, tabId, params),
    'browser.wait': ({ conversationId, tabId, ...params }) => browser.wait(conversationId, tabId, params),
    'browser.console': ({ conversationId, tabId, sinceNavigation, requestId }) => browser.console(conversationId, tabId, sinceNavigation ?? false, requestId),
    'browser.upload': ({ conversationId, tabId, ref, files }) => browser.upload(conversationId, tabId, ref, files),
    'browser.downloads': ({ conversationId, tabId }, connection) => browser.downloads(connection, conversationId, tabId),
    'browser.downloadAction': async ({ id, action }, connection) => { await browser.downloadAction(connection, id, action); return OK },
    'browser.close': async ({ conversationId, tabId }) => {
      await browser.close(conversationId, tabId)
      return OK
    },
    // The user's side.
    'browser.status': () => browser.status(),
    'browser.watch': ({ conversationId }, connection) => browser.watch(connection, conversationId),
    'browser.unwatch': ({ conversationId }, connection) => {
      browser.unwatch(connection, conversationId)
      return OK
    },
    'browser.watchAll': (_params, connection) => browser.watchAll(connection),
    'browser.unwatchAll': (_params, connection) => {
      browser.unwatchAll(connection)
      return OK
    },
    'browser.userNavigate': ({ tabId, to }, connection) => browser.userNavigate(connection, tabId, to),
    'browser.userViewport': ({ tabId, viewport }, connection) => browser.userViewport(connection, tabId, viewport),
    'browser.newTab': ({ conversationId, url }, connection) => browser.newTab(connection, conversationId ?? null, url),
    'browser.closeTab': async ({ tabId }, connection) => {
      await browser.closeTab(connection, tabId)
      return OK
    },
    'browser.handBack': ({ tabId }, connection) => {
      browser.handBack(connection, tabId)
      return OK
    },
    'browser.userScreenshot': ({ tabId }, connection) => browser.userScreenshot(connection, tabId),
    'browser.shareTab': ({ tabId, conversationId }, connection) => {
      if (conversationId) {
        const target = conversations.get(conversationId)
        if (target.archivedAt != null) throw new Rejection('conversation-archived', '请先恢复会话再共享标签页')
      }
      return browser.shareTab(connection, tabId, conversationId)
    },
    'browser.capture': ({ tabId, mode, accent }, connection) => browser.capture(connection, tabId, mode, accent),
    'browser.cancelCapture': async ({ tabId }, connection) => { await browser.cancelCapture(connection, tabId); return OK },
    'browser.devtools': async ({ tabId }, connection) => { await browser.devtools(connection, tabId); return OK },
    'browser.userConsole': ({ tabId, requestId }, connection) => browser.userConsole(connection, tabId, requestId),
    'attachments.begin': ({ size }, connection) => ({ uploadId: attachments.uploads.begin(connection, size) }),
    'attachments.append': ({ uploadId, offset, data }, connection) => {
      attachments.uploads.append(connection, uploadId, offset, data)
      return OK
    },
    'attachments.commit': ({ uploadId }, connection) => attachments.uploads.commit(connection, uploadId),
    'attachments.commitText': async ({ uploadId, conversationId }, connection) => {
      conversations.get(conversationId)
      return { path: await attachments.uploads.commitText(connection, uploadId, conversationId) }
    },
    'attachments.stat': async ({ id }) => {
      const info = await attachments.store.info(id)
      if (!info) {
        throw new Rejection('attachment-not-found', `no image ${id}`)
      }
      return info
    },
    'attachments.read': async ({ id, offset, length }) => ({
      data: Buffer.from(await attachments.store.read(id, offset, length)).toString('base64')
    }),
    'attachments.usage': () => {
      if (!attachments.sweeper) throw new Rejection('unsupported', 'this core does not sweep attachments')
      return attachments.sweeper.usage(SWEEP_GRACE_MS)
    },
    'attachments.sweep': () => {
      if (!attachments.sweeper) throw new Rejection('unsupported', 'this core does not sweep attachments')
      return attachments.sweeper.sweep(SWEEP_GRACE_MS)
    },
    'ports.list': () => ports.list(),
    'ports.stop': async (ref) => { await ports.stop(ref); return OK },
    'terminals.list': () => terminals.list(),
    'terminals.open': ({ cwd, colorPrompt }) => terminals.open(cwd, colorPrompt),
    'terminals.run': ({ conversationId, command, cwd }) => {
      if (conversations.get(conversationId).workspaceReadOnly) throw new Rejection('read-only-workspace')
      return agentTerminals.run(conversationId, command, cwd)
    },
    'terminals.read': ({ conversationId, id, tail }) => terminals.read(conversationId, id, tail),
    'terminals.stop': async ({ conversationId, id, close }) => {
      await terminals.stop(conversationId, id, close)
      return { ...OK, closed: close ?? false }
    },
    'terminals.close': async ({ id }) => {
      await terminals.kill(id)
      return OK
    },
    'terminalCommands.list': () => terminalCommands.list(),
    'terminalCommands.save': (params) => terminalCommands.save(params),
    'terminalCommands.delete': ({ id }) => {
      terminalCommands.delete(id)
      return OK
    },
    'bookmarks.list': () => bookmarkStore().list(),
    'bookmarks.add': (params) => bookmarkStore().add(params),
    'bookmarks.delete': ({ id }) => {
      bookmarkStore().delete(id)
      return OK
    },
    'bookmarks.import': ({ bookmarks: imported }) => bookmarkStore().import(imported),
    'browser.sites': () => siteStore().list(),
    'browser.forgetSite': ({ host }) => {
      siteStore().forget(host)
      return OK
    },
    'browserHistory.search': ({ query, agents, limit, order }) => historyStore().search(query, agents, limit, order),
    'browserHistory.delete': ({ url, conversationId }) => {
      historyStore().delete(url, conversationId)
      return OK
    },
    'browserHistory.clear': () => {
      historyStore().clear()
      return OK
    },
    'chatCommands.list': () => chatCommands.list(),
    'chatCommands.save': (params) => chatCommands.save(params),
    'chatCommands.delete': ({ id }) => {
      chatCommands.delete(id)
      return OK
    },
    'chatCommands.pin': ({ id, pinned }) => chatCommands.pin(id, pinned),
    'sessions.attach': async ({ sessionId, fromOffset }, connection) => {
      connection.attached.add(sessionId)
      try {
        const { buffer, bufferStart, endOffset, exited, io } = await sessions.request('attach', { sessionId })
        // An agent's output is JSON for core, not a terminal to draw; keystrokes would reach its stdin.
        if (io === 'pipe') throw new Rejection('chat-session', 'this session runs in chat mode')
        const start = Math.max(bufferStart, Math.min(fromOffset ?? bufferStart, endOffset))
        return { buffer: buffer.slice(start - bufferStart), bufferStart: start, endOffset, exited }
      } catch (error) {
        connection.attached.delete(sessionId)
        throw error
      }
    },
    'sessions.detach': ({ sessionId }, connection) => {
      connection.attached.delete(sessionId)
      return OK
    },
    // Keystrokes go to the terminal panel's shells only: anything else the daemon runs is an agent
    // or the browser, reading JSON on its stdin.
    'sessions.write': async ({ sessionId, data }) => {
      if (!terminals.owns(sessionId)) throw new Rejection('chat-session', 'this session runs in chat mode')
      await sessions.request('write', { sessionId, data })
      return OK
    },
    'sessions.resize': async ({ sessionId, cols, rows }) => {
      if (!terminals.owns(sessionId)) return OK
      await sessions.request('resize', { sessionId, cols, rows })
      return OK
    },
    'projects.recent': () => projects.recent(),
    'projects.suggestions': () => projects.suggestions(),
    'projects.describe': ({ paths }) => describeProjects(paths, (choice) => projects.rememberChoices([choice]), projects.suggestions().choices),
    'worktrees.list': () => worktrees.list(),
    'worktrees.clean': ({ paths }) => worktrees.clean(paths),
    'projects.findFile': ({ roots, path }) => findFiles(roots, path),
    'projects.searchFiles': ({ roots, query }) => searchFiles(roots, query),
    'projects.forget': ({ path }) => {
      projects.forget(path)
      return OK
    },
    'projects.config': ({ path }) => requireProjectConfigs().info(path),
    'projects.writeConfig': ({ path, config }) => requireProjectConfigs().write(path, config),
    'projects.suggestConfig': ({ path }) => suggestForProject(path),
    'projects.trustConfig': async ({ path, hash }) => {
      await requireProjectConfigs().trust(path, hash)
      return OK
    },
    'repos.recent': () => projects.recent(),
    'repos.forget': ({ path }) => {
      projects.forget(path)
      return OK
    },
    'usage.list': ({ windowKinds }, connection) => readableUsage(connection.usageKinds, windowKinds, usage.list()),
    'usage.refresh': async ({ windowKinds }, connection) => readableUsage(connection.usageKinds, windowKinds, await usage.requestRefresh()),
    'usage.history': (filter) => { if (!analytics) throw new Rejection('usage-unavailable'); return analytics.history(filter) },
    'usage.scan': async () => { if (!analytics) throw new Rejection('usage-unavailable'); await analytics.scan(); return analytics.status() },
    'usage.forecasts': () => analytics?.forecasts(usage.list()) ?? [],
    'usage.automation': () => automation?.state() ?? { policies: [], recent: [] },
    'usage.configureAutomation': (policy) => { if (!automation) throw new Rejection('usage-unavailable'); return automation.configure(policy) },
    'usage.retryReset': async ({ id }) => { if (!automation) throw new Rejection('usage-unavailable'); return automation.retry(id) },
    'usage.useResetCredit': async ({ agent, account, requestId, creditId }) => ({ outcome: automation
      ? await automation.manual(agent, account ?? 'default', requestId, creditId) : await usage.useResetCredit(agent, requestId, creditId, account) }),
    'agents.stats': () => runs.stats(),
    'agents.conversationStats': () => turns.stats(),
    'dashboard.stats': ({ includeSmallModels, ...params }) => {
      const options = { ...params, now: Date.now() }
      const since = dashboardSince(options)
      return summarizeDashboard(runs.endedSince(since), turns.endedSince(since), options, includeSmallModels ? smallModels?.statsSince(since) : undefined)
    },
    'schedules.list': () => schedules.list(),
    'schedules.create': ({ target, notBefore }) => schedules.create(target, notBefore),
    'schedules.update': ({ id, notBefore, text }) => schedules.update(id, { notBefore, text }),
    'schedules.reorder': ({ ids }) => { schedules.reorder(ids); return OK },
    'schedules.cancel': ({ id }) => schedules.cancel(id),
    'schedules.runNow': ({ id }) => schedules.runNow(id),
    'schedules.clear': () => { schedules.clear(); return OK },
    'routines.list': () => routines.list(),
    'routines.create': (fields) => routines.create(fields),
    'routines.update': ({ id, ...patch }) => routines.update(id, patch),
    'routines.delete': ({ id }) => { routines.delete(id); return OK },
    'routines.runNow': ({ id }) => routines.runNow(id),
    'routines.runs': ({ routineId, before, limit }) => routines.runs(routineId, before ?? null, limit),
    'routines.markSeen': ({ runId }) => { routines.markSeen(runId); return OK },
    'routines.markAllSeen': ({ routineId }) => { routines.markAllSeen(routineId); return OK },
    'discussions.list': () => discussions.list(),
    'discussions.get': ({ id }) => discussions.get(id),
    'discussions.create': (fields) => discussions.create(fields),
    'discussions.suggestFormat': (ask) => formatSuggestions.suggest(ask),
    'discussions.posts': ({ id }) => discussions.posts(id),
    'discussions.post': ({ id, text, mentions }) => discussions.post(id, text, mentions),
    'discussions.newTopic': ({ id, text }) => discussions.newTopic(id, text),
    'discussions.control': ({ id, action }) => discussions.control(id, action),
    'discussions.rename': ({ id, title }) => discussions.rename(id, title),
    'discussions.addMember': ({ id, member }) => discussions.addMember(id, member),
    'discussions.removeMember': ({ id, memberId }) => discussions.removeMember(id, memberId),
    'discussions.setProjects': ({ id, projectPaths }) => discussions.setProjects(id, projectPaths),
    'discussions.setPinned': ({ id, pinned }) => discussions.setPinned(id, pinned),
    'discussions.setArchived': ({ id, archived }) => discussions.setArchived(id, archived),
    'discussions.delete': async ({ id }) => { await discussions.delete(id); return OK },
    'sources.list': () => sources.list(),
    'sources.saveAutoInvestigation': ({ provider, instance, config }) => sources.saveAutoInvestigation(provider, instance, config),
    'sources.fix': ({ id }) => sources.automatic?.pending(id)?.fix ?? null,
    'sources.autoInvestigations': ({ provider, instance, cursor, limit }) => {
      if (!sources.automatic) throw new Rejection('source-investigate-unavailable')
      return sources.automatic.list(provider, instance, cursor, limit)
    },
    'sources.retryAutoInvestigation': ({ id }) => {
      if (!sources.automatic) throw new Rejection('source-investigate-unavailable')
      return sources.automatic.retry(id)
    },
    'sources.cancelAutoInvestigation': ({ id }) => {
      if (!sources.automatic) throw new Rejection('source-investigate-unavailable')
      return sources.automatic.cancel(id)
    },
    'sources.saveSettings': (params) => sources.saveSettings(params),
    'sources.login': ({ provider, instance, flowId }, connection) => ({
      flowId: sources.login(connection, provider, instance, flowId)
    }),
    'sources.answer': ({ flowId, promptId, value }, connection) => {
      sources.answer(connection, flowId, promptId, value)
      return OK
    },
    'sources.cancelLogin': ({ flowId }, connection) => {
      sources.cancelLogin(connection, flowId)
      return OK
    },
    'sources.disconnect': async ({ provider, instance }) => {
      await sources.disconnect(provider, instance)
      return OK
    },
    'sources.updateSummaries': () => sourceUpdates?.summaries() ?? [],
    'sources.updates': ({ target, before }) => { if (!sourceUpdates) throw new Rejection('source-comments-unavailable'); return sourceUpdates.page(target, before) },
    'sources.refreshUpdates': ({ target }) => { if (!sourceUpdates) throw new Rejection('source-comments-unavailable'); return sourceUpdates.refresh(target) },
    'sources.setWatching': ({ target, watching }) => { if (!sourceUpdates) throw new Rejection('source-comments-unavailable'); return sourceUpdates.watching(target, watching) },
    'sources.markUpdatesSeen': ({ target, through }) => { if (!sourceUpdates) throw new Rejection('source-comments-unavailable'); return sourceUpdates.seen(target, through) },
    'sources.sendUpdates': ({ target, requestId, through }) => {
      if (!sourceUpdates) throw new Rejection('source-comments-unavailable')
      const id = target.kind === 'task' ? service.get(target.id).conversationId : target.id
      if (!id) throw new Rejection('no-chat')
      return userSent(id, () => { profiles?.guardUser(id, true); squads?.guardUser(id, true); return sourceUpdates.send(target, requestId, through).then((delivery) => SourceDeliveryInfo.parse(delivery)) })
    },
    'sources.inbox': () => sources.inboxes(),
    'sources.refresh': ({ provider, instance }) => sources.refresh(provider, instance),
    'sources.issue': ({ provider, instance, key, images }) => sources.issue(provider, instance, key, images),
    'sources.issueComments': ({ provider, instance, key, options }) => sources.issueComments(provider, instance, key, options),
    'sources.import': ({ provider, instance, key, agent }) => sources.import(provider, instance, key, agent ?? null),
    'sources.investigate': ({ provider, instance, key, ...options }) => sources.investigate(provider, instance, key, options),
    'sources.retryInvestigation': ({ id }) => sources.retryInvestigation(id),
    'sources.dismiss': ({ provider, instance, key }) => sources.dismiss(provider, instance, key),
    'sources.restore': ({ provider, instance, key }) => sources.restore(provider, instance, key),
    'sources.resync': ({ taskId }) => sources.resync(taskId),
    'sources.writeback': ({ target }) => writer().view(target),
    'sources.writebackTransitions': ({ target }) => writer().transitions(target),
    'sources.writebackTransition': ({ target, id }) => writer().transition(target, id),
    'sources.writebackComment': ({ target, markdown }) => writer().comment(target, markdown),
    'sources.writebackRetry': ({ id }) => writer().retry(id),
    'sources.saveWriteback': ({ provider, instance, config, lanes, options }) => sources.saveWriteback(provider, instance, config, lanes, options),
    'sources.writebackPlan': ({ target, trigger }) => writer().plan(target, trigger),
    // A task's chat writes for the task, an investigation for itself.
    'sources.saveReport': ({ conversationId, text, ...result }) => {
      const conversation = conversations.get(conversationId)
      return writer().saveReport(conversation.taskId ? { kind: 'task', id: conversation.taskId } : { kind: 'conversation', id: conversation.id }, text, result)
    },
    'sources.createTask': ({ id, task }) => {
      if (!sources.automatic) throw new Rejection('invalid-configuration', '自动排查尚未就绪')
      return sources.automatic.createTask(id, task)
    },
    'sources.proposeTask': ({ id, task }) => {
      if (!sources.automatic) throw new Rejection('source-investigate-unavailable')
      return sources.automatic.proposeTask(id, task)
    },
    'sources.taskDraft': ({ id }) => sources.automatic?.taskDraft(id) ?? null,
    'sources.createTaskFromDraft': ({ id, draftId, task }) => createFromSourceDraft(id, draftId, task),
    'sources.startRepair': ({ id, draftId }) => startRepair(id, draftId)
  }
}
