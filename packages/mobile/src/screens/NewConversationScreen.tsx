import { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from 'react-native'
import { ArrowUp, Folder, GitBranch } from 'lucide-react-native'
import { AgentPicker, ProjectsSheet, StartOptionsGroup, modelText, useStartChoices, useStartOptions } from '../components/pickers'
import { FileMentionInput } from '../components/FileMentionInput'
import { QuotaWarning, useNow } from '../components/quota'
import { Chip, EmptyState, Muted, Screen, confirmTap } from '../components/ui'
import { hasOutOfScopeDraftFiles } from '../file-mentions'
import { t } from '../i18n'
import { folderName } from '../labels'
import { pop, push, useNavigation } from '../navigation'
import { exhaustedText } from '../quota-text'
import { clearLegacyCreation, isGitProject, NEW_CONVERSATION_DRAFT, startConversation, useSession } from '../session'
import { radius, space, type, useTheme } from '../theme'

// The message box leads, with where it runs and the send button inside it, as in a chat; the agent
// and how it starts follow below.
export function NewConversationScreen() {
  const theme = useTheme()
  const { projects, project, agents, agent, setAgent, agentsFailed, retryAgents } = useStartChoices()
  // The primary first; until the user picks, the project the choices start on.
  const chosen = useSession((state) => state.newProjectPaths)
  const picked = useMemo(() => chosen ?? (project ? [project] : []), [chosen, project])
  const scope = useMemo(() => picked.length ? { kind: 'new' as const, projectPaths: picked } : null, [picked])
  const primary = picked[0] ?? null
  const options = useStartOptions(agent)
  const [worktree, setWorktree] = useState(false)
  // What the computer said of each project; one it has not answered for yet counts as git, so the
  // choice does not flicker away while it is asked.
  const [git, setGit] = useState<Record<string, boolean>>({})
  const draft = useSession((state) => state.drafts[NEW_CONVERSATION_DRAFT])
  const text = draft?.text ?? ''
  const pending = useSession((state) => state.pendingNewConversation)
  const transferred = pending?.phase && pending.id ? pending.id : null
  const legacyUnknown = pending && !pending.id && !pending.requestId
  const projectConflict = draft ? hasOutOfScopeDraftFiles(draft, picked) : false
  useEffect(() => {
    if (text && chosen === null && project) useSession.setState({ newProjectPaths: [project] })
  }, [chosen, project, text])
  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState(false)
  const usage = useSession((s) => s.usage)
  const now = useNow()
  const exhausted = agent && !options?.modelProvider ? exhaustedText(usage?.find((each) => each.agent === agent), modelText(options?.model), now) : null
  const unasked = picked.find((path) => !(path in git))
  useEffect(() => {
    if (!unasked) return
    let live = true
    void isGitProject(unasked).then((answer) => {
      // Not knowing counts as git, and is not asked again.
      if (live) setGit((current) => ({ ...current, [unasked]: answer ?? true }))
    })
    return () => { live = false }
  }, [unasked])
  // Core lays out a worktree of every project, so each must be a git repo.
  const worktreeOffered = picked.length > 0 && picked.every((path) => git[path] !== false)
  const ready = primary !== null && agent !== null && options !== null && text.trim() !== '' && !busy && !projectConflict && !legacyUnknown
  const start = async (retry = false) => {
    const settings = retry ? pending?.options : ready && agent && options ? {
      agent, projectPaths: picked, worktree: worktree && worktreeOffered,
      permissionMode: options.mode, ...options.picked
    } : null
    if (!settings || busy) return
    confirmTap()
    setBusy(true)
    const route = useNavigation.getState().stack.at(-1)
    if (retry) useSession.setState({ newProjectPaths: [...settings.projectPaths] })
    const id = await startConversation(settings)
    setBusy(false)
    if (id && useNavigation.getState().stack.at(-1) === route) {
      pop()
      push({ name: 'chat', id })
    }
  }
  if (transferred) {
    return <Screen title={t('newConversation')} onBack={() => pop()}>
      <Pressable accessibilityRole="button" onPress={() => { pop(); push({ name: 'chat', id: transferred }) }}>
        <Text style={[type.body, { color: theme.accent }]}>{t('openConversation')}</Text>
      </Pressable>
    </Screen>
  }
  if (projects?.length === 0 && !pending) {
    return <Screen title={t('newConversation')} onBack={() => pop()}><EmptyState icon={Folder} title={t('noRecentProjects')} /></Screen>
  }
  return (
    <Screen title={t('newConversation')} onBack={() => pop()}>
      <View style={[styles.composer, { backgroundColor: theme.surface, borderColor: theme.border }]}>
        <FileMentionInput
          draftId={NEW_CONVERSATION_DRAFT}
          scope={scope}
          cwd={primary}
          agent={agent}
          style={[type.body, styles.input, { color: theme.text }]}
          placeholder={t('firstMessagePlaceholder')}
          autoFocus
        />
        {projectConflict ? <Text accessibilityLiveRegion="polite" style={[type.caption, { color: theme.textMuted }]}>{t('fileMentionProjectChanged')}</Text> : null}
        <View style={styles.bar}>
          <Chip icon={Folder} label={primary ? `${folderName(primary)}${picked.length > 1 ? ` +${picked.length - 1}` : ''}` : '…'} chevron onPress={() => setPicking(true)} />
          {worktreeOffered ? <Chip icon={GitBranch} label={t('newWorktree')} active={worktree} shrink={false} onPress={() => setWorktree(!worktree)} /> : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('send')}
            disabled={!ready}
            onPress={() => void start()}
            style={[styles.send, { backgroundColor: ready ? theme.accent : theme.raised }]}
          >
            {busy ? <ActivityIndicator color={theme.accentText} /> : <ArrowUp size={20} color={ready ? theme.accentText : theme.text3} strokeWidth={2.4} />}
          </Pressable>
        </View>
      </View>
      {legacyUnknown ? <View style={styles.recovery}>
        <Muted>{t('newConversationLegacyUnknown')}</Muted>
        <Pressable accessibilityRole="button" disabled={busy} onPress={() => Alert.alert(t('newConversationClearCreate'), t('newConversationClearCreateConfirm'), [
          { text: t('back'), style: 'cancel' }, { text: t('newConversationClearCreate'), onPress: clearLegacyCreation }
        ])}><Text style={[type.caption, { color: theme.accent }]}>{t('newConversationClearCreate')}</Text></Pressable>
      </View> : pending ? <Pressable accessibilityRole="button" disabled={busy || !text.trim()} onPress={() => void start(true)}>
        <Text style={[type.caption, { color: theme.accent }]}>{t('newConversationRetry')}</Text>
      </Pressable> : null}
      {worktree && worktreeOffered ? <Muted>{t(picked.length > 1 ? 'worktreesHint' : 'worktreeHint')}</Muted> : null}
      {worktree && !worktreeOffered ? <Muted>{t('worktreeNeedsGit')}</Muted> : null}
      <AgentPicker title={t('agent')} agents={agents} agent={agent} onPick={setAgent} failed={agentsFailed} onRetry={retryAgents} />
      {exhausted ? <QuotaWarning text={exhausted} /> : null}
      {agent && options ? <StartOptionsGroup agent={agent} options={options} /> : null}
      {picking && projects ? <ProjectsSheet projects={projects} picked={picked} onChange={(paths) => useSession.setState({ newProjectPaths: paths })} onClose={() => setPicking(false)} /> : null}
    </Screen>
  )
}

const styles = StyleSheet.create({
  composer: { borderRadius: radius.xl, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.sm, gap: space.sm },
  input: { minHeight: 96, maxHeight: 220, textAlignVertical: 'top', paddingHorizontal: space.xs, paddingVertical: 0 },
  recovery: { gap: space.xs },
  bar: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  send: { width: 36, height: 36, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', marginLeft: 'auto' }
})
