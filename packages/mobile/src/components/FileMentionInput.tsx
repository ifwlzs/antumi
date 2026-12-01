import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type TextInputProps } from 'react-native'
import { File, Folder, X } from 'lucide-react-native'
import { mentionQuery, validChatReferences, type AgentKind, type ScopedProjectFileMatch } from '@antumi/protocol'
import { supportsFileVerification, type DraftSelection, type FileMentionScope } from '../file-mentions'
import { t } from '../i18n'
import { folderName } from '../labels'
import { pickDraftFile, searchProjectFiles, setDraft, setDraftText, useSession } from '../session'
import { space, type, useTheme } from '../theme'

type Props = Pick<TextInputProps, 'style' | 'placeholder' | 'autoFocus' | 'editable'> & {
  draftId: string
  scope: FileMentionScope | null
  cwd: string | null
  agent: AgentKind | null
  workspaceKey?: string
}

export function FileMentionInput({ draftId, scope, cwd, agent, workspaceKey, ...inputProps }: Props) {
  const theme = useTheme()
  const draft = useSession((state) => state.drafts[draftId])
  const text = draft?.text ?? ''
  const files = validChatReferences(text, draft?.references).flatMap((reference) => {
    const { target } = reference
    return target.kind === 'file' || target.kind === 'directory' ? [{ reference, target }] : []
  })
  const welcome = useSession((state) => state.welcome)
  const online = useSession((state) => state.status === 'online')
  const [focused, setFocused] = useState(false)
  const [selection, setSelection] = useState({ start: 0, end: 0 })
  const nativeSelection = useRef<{ latest?: DraftSelection; previous?: DraftSelection }>({})
  const [placedCaret, setPlacedCaret] = useState<number | null>(null)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [result, setResult] = useState<{ request: object; files: ScopedProjectFileMatch[] | null } | null>(null)
  const input = useRef<ComponentRef<typeof TextInput>>(null)
  const range = focused && inputProps.editable !== false && scope && agent && selection.start === selection.end
    ? mentionQuery(text, Math.min(selection.end, text.length)) : null
  const key = range ? JSON.stringify([text, range.start, range.end, selection.end, scope, workspaceKey]) : null
  const query = key !== dismissed ? range?.query ?? null : null
  const supported = welcome && supportsFileVerification(welcome.features)
  const lookup = online && welcome?.access === 'operate' && supported && query !== null && query.length <= 200
  const request = useMemo(() => lookup && scope && query !== null ? { scope, query, key, welcome } : null, [lookup, scope, query, key, welcome])
  const current = result?.request === request ? result : null
  useEffect(() => {
    if (!request) return
    let live = true
    const timer = setTimeout(() => {
      void searchProjectFiles(request.scope, request.query).then(
        (files) => { if (live) setResult({ request, files }) },
        () => { if (live) setResult({ request, files: null }) }
      )
    }, 150)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [request])

  const choose = (match: ScopedProjectFileMatch) => {
    if (!range || !agent || !current?.files?.includes(match) || !lookup) return
    const caret = pickDraftFile(draftId, text, range, match, agent, cwd)
    if (caret === null) return
    setDismissed(key)
    nativeSelection.current = { latest: { start: caret, end: caret } }
    setSelection({ start: caret, end: caret })
    setPlacedCaret(caret)
    input.current?.focus()
  }
  const status = !supported && online ? t('fileMentionVerifyUpgrade')
    : !lookup || current?.files === null ? t('fileMentionUnavailable')
      : current?.files.length === 0 ? t('fileMentionEmpty') : null

  return (
    <>
      <TextInput
        {...inputProps}
        ref={input}
        multiline
        value={text}
        placeholderTextColor={theme.text3}
        selection={placedCaret === null ? undefined : { start: placedCaret, end: placedCaret }}
        onFocus={() => setFocused(true)}
        onBlur={() => { nativeSelection.current = {}; setFocused(false); setDismissed(null) }}
        onSelectionChange={({ nativeEvent: { selection: next } }) => {
          const { latest } = nativeSelection.current
          if (!sameSelection(latest, next)) nativeSelection.current = { latest: next, previous: latest }
          setSelection(next)
          if (next.start === placedCaret && next.end === placedCaret) setPlacedCaret(null)
        }}
        onChange={({ nativeEvent: { text: next, selection: after } }) => {
          const { latest, previous } = nativeSelection.current
          // Android reports a selection snapshot with the text. The selection event has no
          // edit ID, so an equal caret may already be in latest.
          const selectionFirst = after?.start === after?.end && sameSelection(latest, after)
          const snapshotBeforeMove = latest?.start === latest?.end && sameSelection(previous, after)
          const before = selectionFirst || snapshotBeforeMove ? previous : latest
          const caret = snapshotBeforeMove ? latest : after
          nativeSelection.current = { latest: caret }
          if (caret && caret.start >= 0) setSelection(caret)
          setPlacedCaret(null)
          setDraftText(draftId, next, before, after)
        }}
      />
      {files.length > 0 ? (
        <ScrollView style={[styles.menu, styles.picked, { borderColor: theme.border }]} keyboardShouldPersistTaps="always" nestedScrollEnabled>
          {files.map(({ reference, target }) => {
            const Icon = target.kind === 'directory' ? Folder : File
            return (
              <View key={reference.start} style={styles.row}>
                <Icon size={16} color={theme.textMuted} />
                <Text style={[type.secondary, styles.name, { color: theme.text }]}>{target.path}</Text>
                <Pressable accessibilityRole="button" accessibilityLabel={t('fileMentionRemove', { path: target.path })}
                  disabled={inputProps.editable === false} style={styles.remove} hitSlop={space.xs}
                  onPress={() => setDraft(draftId, (current) => ({ ...current, references: current.references?.filter((each) => each !== reference) }))}>
                  <X size={17} color={theme.textMuted} />
                </Pressable>
              </View>
            )
          })}
        </ScrollView>
      ) : null}
      {query !== null && welcome?.access !== 'view' ? (
        <View style={[styles.menu, { borderColor: theme.border }]}>
          <View style={styles.header}>
            <Text style={[type.caption, { color: theme.textMuted }]}>{t('fileMentionTitle')}</Text>
            {lookup && !current ? <ActivityIndicator size="small" color={theme.textMuted} /> : null}
            <Pressable accessibilityRole="button" accessibilityLabel={t('close')} hitSlop={8} onPress={() => setDismissed(key)}>
              <X size={17} color={theme.textMuted} />
            </Pressable>
          </View>
          {status ? <Text style={[type.caption, styles.status, { color: theme.textMuted }]}>{status}</Text> : null}
          {lookup && current?.files?.length ? (
            <ScrollView style={styles.results} keyboardShouldPersistTaps="always" nestedScrollEnabled>
              {current.files.map((match) => {
                const Icon = match.kind === 'directory' ? Folder : File
                const label = cwd === match.root ? match.relative : folderName(match.root) + '/' + match.relative
                return (
                  <Pressable key={match.path} accessibilityRole="button" accessibilityLabel={label} onPress={() => choose(match)}
                    style={({ pressed }) => [styles.row, { backgroundColor: pressed ? theme.raised : theme.surface }]}>
                    <Icon size={16} color={theme.textMuted} />
                    <Text style={[type.secondary, styles.name, { color: theme.text }]} numberOfLines={1} ellipsizeMode="middle">{label}</Text>
                  </Pressable>
                )
              })}
            </ScrollView>
          ) : null}
        </View>
      ) : null}
    </>
  )
}

function sameSelection(a?: DraftSelection, b?: DraftSelection): boolean {
  return a !== undefined && b !== undefined && a.start === b.start && a.end === b.end
}

const styles = StyleSheet.create({
  menu: { borderTopWidth: StyleSheet.hairlineWidth },
  header: { minHeight: 36, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm, paddingHorizontal: space.xs },
  status: { paddingHorizontal: space.xs, paddingBottom: space.sm },
  results: { maxHeight: 136 },
  picked: { maxHeight: 88 },
  row: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.xs },
  name: { flex: 1 },
  remove: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' }
})
