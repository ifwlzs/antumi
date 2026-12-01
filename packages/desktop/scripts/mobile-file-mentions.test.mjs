import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { expect, it } from 'vitest'

const desktop = fileURLToPath(new URL('..', import.meta.url))
const mobile = resolve(desktop, '../mobile/src')
const native = String.raw`
  import { createElement, forwardRef, useCallback, useLayoutEffect, useRef } from 'react'
  export const useColorScheme = () => 'light'
  export const Platform = { OS: 'android' }
  export const AppState = { currentState: 'active', addEventListener() { return { remove() {} } } }
  export const Alert = { alert() {} }
  export const StyleSheet = { create: (styles) => styles, hairlineWidth: 1 }
  export const View = ({ children }) => createElement('div', {}, children)
  export const Text = ({ children }) => createElement('span', {}, children)
  export const ScrollView = View
  export const FlatList = ({ data, renderItem }) => window.recoveryFixture ? data.map((item) => createElement('div', { key: item.key }, renderItem({ item }))) : null
  export const ActivityIndicator = () => null
  export const Pressable = ({ children, accessibilityLabel, disabled, onPress }) => createElement('button',
    { 'aria-label': accessibilityLabel, disabled, onClick: onPress, onMouseDown: (event) => event.preventDefault() }, children)
  export const TextInput = forwardRef(({ value, placeholder, editable, autoFocus, selection, onChange, onChangeText, onSelectionChange, onFocus, onBlur }, ref) => {
    const input = useRef(null)
    const eventCount = useRef(0)
    const bind = useCallback((node) => { input.current = node; if (ref) ref.current = node }, [ref])
    const lastSelection = useRef({ start: 0, end: 0 })
    const reportSelection = (node) => {
      const selection = { start: node.selectionStart, end: node.selectionEnd }
      if (selection.start === lastSelection.current.start && selection.end === lastSelection.current.end) return
      lastSelection.current = selection
      window.inputTrace?.push({ callback: 'onSelectionChange', selection })
      onSelectionChange({ nativeEvent: { selection } })
    }
    useLayoutEffect(() => {
      if (!input.current || !selection) return
      input.current.setSelectionRange(selection.start, selection.end)
      reportSelection(input.current)
    }, [selection?.start, selection?.end])
    window.fixtureCaret = (start, end = start) => {
      input.current.focus()
      input.current.setSelectionRange(start, end)
      reportSelection(input.current)
    }
    return createElement('textarea', { ref: bind, value, placeholder, readOnly: editable === false, autoFocus,
      onFocus: (event) => { window.inputTrace?.push({ callback: 'onFocus' }); onFocus?.(event) },
      onBlur: (event) => { window.inputTrace?.push({ callback: 'onBlur' }); onBlur?.(event) },
      onChange: (event) => {
        const node = event.target
        const selection = { start: node.selectionStart, end: node.selectionEnd }
        if (window.selectionFirst) reportSelection(node)
        const nativeEvent = { text: node.value, selection: window.snapshotSelection ?? selection, eventCount: ++eventCount.current, target: 1 }
        if (onChange) {
          window.inputTrace?.push({ callback: 'onChange', ...nativeEvent })
          onChange({ nativeEvent })
        }
        window.snapshotSelection = null
        if (onChangeText) {
          window.inputTrace?.push({ callback: 'onChangeText', text: node.value })
          onChangeText(node.value)
        }
        if (!window.selectionFirst) reportSelection(node)
      },
      onSelect: (event) => reportSelection(event.target)
    })
  })
`
const session = String.raw`
  import { create } from 'zustand'
  import { editDraftText, placeDraftFile } from './file-mentions'
  export const EMPTY_DRAFT = { text: '', images: [] }
  export const NEW_CONVERSATION_DRAFT = 'new-conversation'
  export const boot = () => {}
  export const connect = () => {}
  export const useSession = create(() => ({
    status: 'online', welcome: { access: 'operate', features: ['mobile-file-mentions', 'mobile-file-identity', 'mobile-file-send-verification', 'chat-references'] },
    drafts: {}, conversations: {}, chats: {}, deliveries: {}, usage: [], newProjectPaths: ['/source', '/extra']
  }))
  window.trace = []
  export const searchProjectFiles = (scope, query) => {
    window.trace.push({ scope, query })
    const root = scope.kind === 'new' ? scope.projectPaths[0] : '/checkout'
    const relative = ['aaa', 'README'].includes(query) ? query : query + '.md'
    const matches = [{ kind: 'file', root, relative, path: root + '/' + relative }]
    return query === 'old' ? new Promise((resolve) => { window.releaseOld = () => resolve(matches) }) : Promise.resolve(matches)
  }
  export const setDraft = (id, change) => useSession.setState((state) => ({
    drafts: { ...state.drafts, [id]: change(state.drafts[id] ?? EMPTY_DRAFT) }
  }))
  export const setDraftText = (id, text, before, after) => setDraft(id, (draft) => editDraftText(draft, text, before, after))
  export const pickDraftFile = (id, text, range, match, agent, cwd) => {
    const result = placeDraftFile(useSession.getState().drafts[id], range, match, agent, cwd)
    setDraft(id, () => result.draft)
    return result.caret
  }
  export const startConversation = (params) => { window.trace.push({ submit: 'new', params, draft: useSession.getState().drafts[NEW_CONVERSATION_DRAFT] }) }
  export const submitDraft = (id) => { window.trace.push({ submit: 'existing', id, draft: useSession.getState().drafts[id] }) }
  export const isGitProject = async () => true
  export const canOperate = () => true
  export const canHandOff = () => false
  export const watch = () => {}
  export const unwatch = () => {}
  export const viewsOnly = () => false
  export const clearLegacyCreation = () => {}, editQueued = () => {}
  export const cancelQueued = undefined, interrupt = undefined, loadOlder = undefined, releaseQueued = undefined, restoreDelivery = undefined,
    synchronizeDelivery = undefined, setOption = undefined, uploadImage = undefined, switchProvider = undefined
`
const none = (names) => names.split(' ').map((name) => 'export const ' + name + ' = () => null').join('\n')
const rpc = String.raw`
  window.trace = []
  const id = '21d98f36-e912-44ca-b990-bbac0f48895b'
  export class MobileConnectError extends Error {}
  export async function connectMobile() {
    return {
      welcome: { access: 'operate', features: ['mobile-file-mentions', 'mobile-file-identity', 'mobile-file-send-verification', 'chat-references', 'mobile-task-chat-resume', 'chat-send-attempt', 'mobile-first-send-recovery'] },
      on: () => () => {}, closed: new Promise(() => {}),
      async call(method, params) {
        window.trace.push({ method, params })
        if (method === 'conversations.searchProjectFiles') {
          const { scope, query } = params
          const identity = 'a'.repeat(64)
          const root = scope.kind === 'new' ? scope.projectPaths[0] : '/checkout'
          if (query === 'same') return ['one/README', 'two/README'].map((relative) => ({ kind: 'file', root, relative, path: root + '/' + relative, identity }))
          return [{ kind: 'file', root, relative: query, path: root + '/' + query, identity }]
        }
        if (method === 'conversations.validateProjectFiles') return { status: window.fileStatus ?? 'valid' }
        if (method === 'conversations.create') {
          return { id, agent: 'codex', workspacePath: '/source', projectPaths: ['/source', '/extra'], sessionId: null }
        }
        if (method === 'conversations.continue') {
          const created = window.trace.slice().reverse().find(({ method }) =>
            ['conversations.create', 'conversations.send'].includes(method))?.method === 'conversations.create'
          const workspacePath = created ? '/source' : '/checkout'
          return { id, agent: 'codex', workspacePath, projectPaths: created ? ['/source', '/extra'] : [workspacePath], sessionId: 'running', chat: { turn: 'idle' } }
        }
        if (method === 'tasks.resumeChat') return { id: params.id, status: 'running', conversationId: id }
        if (method === 'conversations.watchChat') return { items: [], before: null, truncated: false }
        if (method === 'conversations.recoverFirstSend') return { status: 'undelivered' }
        if (method === 'conversations.send') return { ok: true }
        return []
      }
    }
  }
`
const rpcModules = {
  '@antumi/protocol/mobile': rpc,
  './storage': String.raw`
    import { base64Url } from '@antumi/protocol'
    export const phoneKey = async () => ({})
    export const loadComputers = async () => [{
      key: base64Url.encode(new Uint8Array(32)), hosts: ['localhost'], port: 8000, bridges: [], paused: 'disconnected'
    }]
    export const loadSettings = async () => ({ lock: false, backgroundConnection: false, conversationAlerts: false })
    export const readCache = async () => ({ conversations: [], chats: {} })
    export const loadPendingCreation = () => window.recoveryFixture?.pending ?? null
    export const clearPendingCreation = () => { if (window.recoveryFixture) window.recoveryFixture.pending = null }
    export const savePendingCreation = (computer, pending) => { if (window.recoveryFixture) window.recoveryFixture.pending = pending }
    export const loadFirstFollowups = () => window.recoveryFixture?.drafts ?? {}
    export const saveFirstFollowup = (_computer, id, draft) => { if (window.recoveryFixture) window.recoveryFixture.drafts[id] = draft }
    export const clearFirstFollowups = () => {}
    export const dropCache = () => {}, saveComputers = async () => {}, saveSettings = async () => {}, writeCache = async () => {}
  `,
  './android-connection': 'export const androidNotices = {}, backgroundService = { listen() {}, available: false }, scheduleLink = undefined',
  './push': 'export const syncPush = async () => {};\n' + none('conversationOnScreen forgetPush onPushChanged pushOwnsAlert stopPush'),
  'expo-application': 'export const nativeApplicationVersion = "0.1"',
  'expo-device': 'export const deviceName = "Fixture", modelName = null',
  'expo-crypto': 'let count = 0; export const randomUUID = () => "00000000-0000-4000-8000-" + String(++count).padStart(12, "0")'
}
const modules = {
  'react-native': native,
  'lucide-react-native': none('ArrowUp ChevronDown File Folder GitBranch MessageSquare Plus SlidersHorizontal Square X'),
  'react-native-keyboard-controller': 'export const useKeyboardState = (f) => f({ isVisible: false }); export const useReanimatedKeyboardAnimation = () => ({ height: { value: 0 } })',
  'react-native-reanimated': "import { View } from 'react-native'; export default { View }; export const useAnimatedStyle = (f) => f()",
  'react-native-safe-area-context': 'export const useSafeAreaInsets = () => ({ bottom: 0 })',
  'expo-image-picker': none('launchImageLibraryAsync'),
  '../session': session,
  '../push': none('showingConversation'),
  './HandoffScreen': none('handOffable'),
  '../components/chat': "import { createContext } from 'react'; export const ProjectRoots = createContext([]);\n" + none('ApprovalDock AssistantText ChatImageView ChatNotice NoticeLine QuestionDock ReasoningLine RequestLine TodosCard ToolGroup TurnEnd TurnHead UsageLimitLine UserMessage WorkingLine'),
  '../components/sheet': none('ChoiceList Sheet'),
  '../components/quota': none('QuotaWarning useNow'),
  '../components/ui': "import { Pressable, Text } from 'react-native'; export const Screen = ({ children }) => children; export const Muted = Text; export const Chip = ({ label, onPress }) => <Pressable accessibilityLabel={label} onPress={onPress}>{label}</Pressable>;\n" + none('EmptyState IconButton confirmTap tap'),
  '../components/pickers': "import { Pressable } from 'react-native'; export const useStartChoices = () => ({ projects: ['/source', '/extra'], project: '/source', agents: ['codex'], agent: 'codex' }); export const useStartOptions = () => ({ mode: 'ask', picked: {} }); export const ProjectsSheet = ({ onChange, onClose }) => <><Pressable accessibilityLabel='Select extra only' onPress={() => onChange(['/extra'])}/><Pressable accessibilityLabel='Close projects' onPress={onClose}/></>;\n" + none('AgentPicker StartOptionsGroup modelText ProviderChoice')
}

it.skipIf(!process.env.ANTUMI_CHROMIUM).each(['search', 'project changed', 'repeated text', 'selection first', 'text first', 'stale target', 'first-send recovery'])('uses the Android chat screens (%s)', async (scenario) => {
  const realSession = ['selection first', 'text first', 'stale target', 'first-send recovery'].includes(scenario)
  const mocks = realSession ? { ...modules, ...rpcModules } : modules
  const { outputFiles } = await build({
    absWorkingDir: desktop, entryPoints: ['scripts/mobile-file-mentions-fixture.tsx'], bundle: true, write: false, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'android-controls', setup(build) {
      build.onResolve({ filter: /.*/ }, ({ path }) => {
        const name = path === '../../mobile/src/session' ? '../session' : path
        if (realSession && name === '../session') return
        return Object.hasOwn(mocks, name) ? { path: name, namespace: 'fixture' } : undefined
      })
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: mocks[path], resolveDir: mobile, loader: 'jsx' }))
    }}]
  })
  const browser = await chromium.launch({ executablePath: process.env.ANTUMI_CHROMIUM, headless: true })
  try {
    const page = await browser.newPage({ locale: 'en-US' })
    page.on('pageerror', (error) => console.error(error))
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: outputFiles[0].text })
    const text = page.getByRole('textbox')
    const calls = () => page.evaluate(() => window.trace)
    const visit = (mode) => page.evaluate((mode) => window.openComposer(mode), mode)
    const pick = (name) => page.getByRole('button', { name, exact: true }).click({ timeout: 3500 })
    const remove = (path) => 'Remove file reference to ' + path
    const visiblePaths = () => page.getByRole('button', { name: /^Remove file reference to / }).locator('..').allTextContents()
    const waitValue = (value) => page.waitForFunction((expected) => document.querySelector('textarea')?.value === expected, value, { timeout: 3500 })
    if (realSession) {
      await page.waitForFunction(() => Boolean(window.openComposer))
      if (scenario !== 'first-send recovery') {
        await page.evaluate(async (selectionFirst) => {
          await window.connectFixture()
          window.selectionFirst = selectionFirst
        }, scenario === 'selection first')
      }
      const id = '21d98f36-e912-44ca-b990-bbac0f48895b'
      if (scenario === 'first-send recovery') {
        const ref = '78109887-6b5b-4cce-8363-f92cd3c937d2'
        const attempt = 'e12e2a89-beeb-4fc0-b6c3-bc1a1985696e'
        await page.evaluate(async ({ id, ref, attempt }) => {
          window.recoveryFixture = {
            pending: { id, ref, attempt, phase: 'submitting', draft: { text: 'first fixture prompt', images: [] } },
            drafts: { [id]: { text: 'independent follow-up', images: [] } }
          }
          await window.connectFixture()
        }, { id, ref, attempt })
        await visit('plain')
        await waitValue('independent follow-up')
        await pick('Sync delivery status')
        const restore = page.getByRole('button', { name: 'Restore to input', exact: true })
        await restore.waitFor({ timeout: 3500 })
        await waitValue('independent follow-up')
        expect((await calls()).filter(({ method }) => method === 'conversations.recoverFirstSend')).toEqual([
          { method: 'conversations.recoverFirstSend', params: { id, ref, attempt } }
        ])
        expect((await calls()).filter(({ method }) => method === 'conversations.send')).toEqual([])
        await text.fill('')
        await restore.click()
        await waitValue('first fixture prompt')
        expect((await calls()).filter(({ method }) => method === 'conversations.send')).toEqual([])
        await pick('Send')
        await page.waitForFunction(() => window.trace.some(({ method }) => method === 'conversations.send'))
        const sends = (await calls()).filter(({ method }) => method === 'conversations.send')
        expect(sends).toMatchObject([{ params: { id, ref, text: 'first fixture prompt' } }])
        expect((await calls()).filter(({ method }) => method === 'conversations.create')).toEqual([])
        return
      }
      if (scenario === 'stale target') {
        for (const mode of ['new', 'plain', 'task']) {
          await visit('away')
          await text.waitFor({ state: 'detached' })
          await visit(mode)
          await text.fill('Read @aaa')
          await pick('aaa')
          await waitValue('Read aaa ')
          const root = mode === 'new' ? '/source' : '/checkout'
          const previous = (await calls()).length
          await page.evaluate(() => { window.fileStatus = 'missing' })
          await pick('Send')
          await page.waitForFunction((from) => window.trace.slice(from).some(({ method }) => method === 'conversations.validateProjectFiles') && window.draftNotice()?.includes('missing'), previous, { timeout: 3500 })
          await waitValue('Read aaa ')
          expect(await visiblePaths()).toEqual([root + '/aaa'])
          const blocked = (await calls()).slice(previous)
          expect(blocked.filter(({ method }) => method === 'conversations.validateProjectFiles')).toHaveLength(1)
          expect(blocked.filter(({ method }) => ['conversations.send', 'conversations.create', 'conversations.continue', 'tasks.resumeChat'].includes(method))).toEqual([])
          await pick(remove(root + '/aaa'))
          await waitValue('Read aaa ')
          expect(await visiblePaths()).toEqual([])
          await pick('Send')
          await page.waitForFunction((from) => window.trace.slice(from).some(({ method }) => method === 'conversations.send'), previous, { timeout: 3500 })
          const sends = (await calls()).slice(previous).filter(({ method }) => method === 'conversations.send')
          expect(sends).toHaveLength(1)
          expect(sends[0].params).toMatchObject({ id, text: 'Read aaa' })
          expect(sends[0].params.references).toBeUndefined()
        }
        return
      }
      const positions = (...ranges) => page.evaluate((ranges) => {
        for (const [start, end] of ranges) window.fixtureCaret(start, end)
      }, ranges)
      const edits = [
        { overlap: 'replace', spaces: 3, ranges: [[7, 9]], insert: 'a', text: 'Read aaa  x right' },
        { overlap: 'collapse then delete', spaces: 3, ranges: [[7, 9], [8]], key: 'Delete', text: 'Read aaa  x right' },
        { ranges: [[7, 9], [8], [8]], key: 'Delete', text: 'Read aaax', reference: [5, 8] },
        ...[2, 3, 5].map((spaces) => ({
          spaces, ranges: [[7, 9], [8]], key: 'Delete', text: 'Read aaa' + ' '.repeat(spaces - 1) + 'x right'
        })),
        { ranges: [[6]], insert: 'a', text: 'Read aaaa x' },
        { ranges: [[7]], key: 'Backspace', text: 'Read aa x' },
        { ranges: [[5]], insert: 'a', text: 'Read aaaa x', reference: [6, 9] },
        { ranges: [[8]], insert: 'a', text: 'Read aaaa x', reference: [5, 8] },
        { ranges: [[7, 9]], insert: 'z', text: 'Read aazx' },
        { spaces: 3, ranges: [[7, 9]], insert: 'az', text: 'Read aaaz  x right', renamed: true },
        { spaces: 3, ranges: [[7, 15]], insert: 'z', text: 'Read aazght', crossesFiles: true },
        { sameNames: true, ranges: [[18]], text: 'Read one/README two/README', unlink: 'one/README' },
        { repeated: true, ranges: [[8, 10]], insert: 'a', text: 'left aaaaaa right' },
        { repeated: true, ranges: [[8, 10]], snapshot: { start: 8, end: 10 }, insert: 'a', text: 'left aaaaaa right' },
        { repeated: true, ranges: [[8, 10], [9]], key: 'Delete', text: 'left aaaaaa right' }
      ]
      for (const mode of ['new', 'plain', 'task']) {
        const traces = []
        for (const { overlap, repeated, spaces, sameNames, renamed, crossesFiles, ranges, snapshot, key, insert, text: expected, reference, unlink } of edits) {
          await visit('away')
          await text.waitFor({ state: 'detached' })
          await visit(mode)
          const previous = (await calls()).length
          if (sameNames) {
            await text.fill('Read @same')
            await pick('one/README')
            await waitValue('Read one/README ')
            await page.keyboard.insertText('@same')
            await pick('two/README')
            await waitValue(expected + ' ')
          } else if (repeated) {
            await text.fill('@left @aaa @right')
            await pick('right')
            await positions([10])
            await pick('aaa')
            await positions([5])
            await pick('left')
            await waitValue('left aaa right ')
            await positions([5])
            await page.keyboard.insertText('a')
            await positions([9])
            await page.keyboard.insertText('aaa')
            await waitValue('left aaaaaaa right ')
          } else if (spaces) {
            const gap = ' '.repeat(spaces)
            await text.fill('Read @aaa' + gap + 'x @right')
            await pick('right')
            await page.keyboard.press('Backspace')
            await positions([9])
            await pick('aaa')
            await waitValue('Read aaa' + gap + 'x right')
          } else {
            await text.fill('Read @aaa')
            await pick('aaa')
            await waitValue('Read aaa ')
            await positions([9])
            await page.keyboard.insertText('x')
            await waitValue('Read aaa x')
          }
          if (overlap) await page.evaluate(() => { window.inputTrace = [] })
          await positions(...ranges)
          if (snapshot) await page.evaluate((selection) => { window.snapshotSelection = selection }, snapshot)
          if (key) await page.keyboard.press(key)
          else if (insert) await page.keyboard.insertText(insert)
          const value = repeated || sameNames ? expected + ' ' : expected
          await waitValue(value)
          const root = mode === 'new' ? '/source' : '/checkout'
          const file = (relative, start, end) => ({
            start, end, target: { kind: 'file', path: root + '/' + relative, relative }
          })
          const right = expected.length - 'right'.length
          const refs = crossesFiles ? [] : renamed ? [file('right', right, expected.length)]
            : spaces ? [file('aaa', 5, 8), file('right', right, expected.length)]
            : sameNames ? [file('one/README', 5, 15), file('two/README', 16, 26)]
              : repeated ? [file('left', 0, 4), file('right', 12, 17)] : reference ? [file('aaa', ...reference)] : []
          const expectedPaths = (references) => references.map(({ target }) => target.path)
          const paths = await visiblePaths()
          expect.soft(paths, `${mode}: visible paths after ${JSON.stringify(ranges)}`).toEqual(expectedPaths(refs))
          if (unlink) {
            await pick(remove(root + '/' + unlink))
            await waitValue(value)
            expect(await visiblePaths()).toEqual(expectedPaths(refs.slice(1)))
          }
          expect((await calls()).slice(previous).filter(({ method }) => method === 'conversations.send')).toEqual([])
          if (unlink) await page.getByRole('button', { name: 'Send' }).evaluate((button) => { button.click(); button.click() })
          else await pick('Send')
          await page.waitForFunction((from) => window.trace.slice(from).some(({ method }) => method === 'conversations.send'), previous, { timeout: 3500 })
          const events = (await calls()).slice(previous)
          const sends = events.filter(({ method }) => method === 'conversations.send')
          if (overlap) {
            const input = await page.evaluate(() => { const trace = window.inputTrace; window.inputTrace = undefined; return trace })
            traces.push(input)
            if (process.env.ANTUMI_INPUT_TRACE) appendFileSync(process.env.ANTUMI_INPUT_TRACE, JSON.stringify({ scenario, mode, overlap, input, paths, events }) + '\n')
          }
          expect(sends).toHaveLength(1)
          expect(sends[0].params).toMatchObject({ id, text: expected })
          expect.soft(sends[0].params.references ?? [], `${mode}: ${JSON.stringify({ ranges, expected })}`).toEqual(unlink ? refs.slice(1) : refs)
          const starts = events.filter(({ method }) => ['conversations.create', 'conversations.continue', 'tasks.resumeChat'].includes(method))
          expect(starts.map(({ method }) => method)).toEqual(mode === 'new' ? ['conversations.create', 'conversations.continue']
            : mode === 'plain' ? ['conversations.continue'] : ['tasks.resumeChat'])
          expect(starts.at(-1).params).toEqual({ id: mode === 'task' ? 'task' : id })
        }
        if (scenario === 'selection first') expect(traces[0]).toEqual(traces[1])
      }
      await visit('plain')
      await text.fill('Read @same')
      await pick('one/README')
      await waitValue('Read one/README ')
      const previous = (await calls()).length
      await page.evaluate(() => window.moveWorkspace('/other'))
      await page.getByText('The working folder changed. Pick the affected files again or remove their references.').waitFor({ timeout: 3500 })
      expect(await visiblePaths()).toEqual(['/checkout/one/README'])
      expect(await page.getByRole('button', { name: 'Send' }).isDisabled()).toBe(true)
      expect((await calls()).slice(previous).filter(({ method }) => method === 'conversations.send')).toEqual([])
      await pick(remove('/checkout/one/README'))
      await waitValue('Read one/README ')
      expect(await visiblePaths()).toEqual([])
      expect(await page.getByRole('button', { name: 'Send' }).isEnabled()).toBe(true)
      return
    }
    if (scenario === 'project changed') {
      await text.fill('Read @README')
      await pick('README')
      await waitValue('Read README ')
      await pick('source +1')
      await pick('Close projects')
      await waitValue('Read README ')
      expect(await page.getByRole('button', { name: 'Send' }).isEnabled()).toBe(true)
      expect((await calls()).filter((entry) => entry.submit)).toEqual([])
      await pick('source +1')
      await pick('Select extra only')
      await pick('Close projects')
      await waitValue('Read README ')
      expect(await page.getByRole('button', { name: 'Send' }).isDisabled()).toBe(true)
      expect((await calls()).filter((entry) => entry.submit)).toEqual([])
      await page.getByText('Some picked files are outside the selected projects. Pick them again or remove them.').waitFor({ timeout: 3500 })
      await pick(remove('/source/README'))
      await waitValue('Read README ')
      expect(await visiblePaths()).toEqual([])
      expect(await page.getByRole('button', { name: 'Send' }).isEnabled()).toBe(true)
      await text.fill('Read @README')
      await pick('README')
      await waitValue('Read README ')
      await pick('Send')
      expect((await calls()).at(-1)).toMatchObject({ submit: 'new', params: { projectPaths: ['/extra'] },
        draft: { text: 'Read README ', references: [{ start: 5, end: 11, target: { path: '/extra/README' } }] } })
      return
    }
    if (scenario === 'repeated text') {
      for (const mode of ['new', 'plain', 'task']) {
        await visit(mode)
        await text.fill('Read @aaa')
        await pick('aaa')
        await waitValue('Read aaa ')
        await page.evaluate((selectionFirst) => {
          window.selectionFirst = selectionFirst
          window.fixtureCaret(6)
        }, mode === 'task')
        await page.keyboard.insertText('a')
        await waitValue('Read aaaa ')
        await page.evaluate(() => window.fixtureCaret(10))
        await page.keyboard.insertText('@w')
        await pick('w.md')
        await pick('Send')
        const submit = (await calls()).at(-1)
        expect(submit.draft.text).toBe('Read aaaa w.md ')
        expect(submit.draft.references).toEqual([{ start: 10, end: 14, target: expect.objectContaining({
          path: mode === 'new' ? '/source/w.md' : '/checkout/w.md'
        }) }])
      }
      return
    }
    await text.fill('Read @old')
    await page.waitForFunction(() => window.trace.some((each) => each.query === 'old'))
    await text.fill('Read @newtail please')
    await text.press('Home')
    for (let i = 0; i < 'Read @new'.length; i++) await text.press('ArrowRight')
    await page.getByRole('button', { name: 'new.md', exact: true }).waitFor()
    await page.evaluate(() => window.releaseOld())
    await pick('new.md')
    await waitValue('Read new.md please')
    expect(await page.getByRole('button', { name: 'old.md', exact: true }).count()).toBe(0)
    expect((await calls()).filter((entry) => entry.submit)).toEqual([])
    await visit('away')
    await text.waitFor({ state: 'detached' })
    await visit('new')
    await waitValue('Read new.md please')
    await pick('Send')
    expect((await calls()).at(-1)).toMatchObject({ submit: 'new', params: { projectPaths: ['/source', '/extra'] },
      draft: { references: [{ start: 5, end: 11, target: { path: '/source/new.md' } }] } })
    const id = '21d98f36-e912-44ca-b990-bbac0f48895b'
    for (const mode of ['plain', 'task']) {
      await visit(mode)
      await text.fill('Look @work')
      await pick('work.md')
      await waitValue('Look work.md ')
      await pick('Send')
      expect((await calls()).at(-1)).toMatchObject({ submit: 'existing', id, draft: { references: [{ target: { path: '/checkout/work.md' } }] } })
      expect(await calls()).toContainEqual({ scope: { kind: 'conversation', id }, query: 'work' })
    }
    await visit('legacy')
    const before = (await calls()).length
    await text.fill('Read @legacy')
    await page.getByText('This version of Antumi on the computer cannot verify file references. Update it or remove the references before sending.').waitFor()
    await pick('Close')
    await waitValue('Read @legacy')
    expect(await calls()).toHaveLength(before)
  } finally {
    await browser.close()
  }
}, 70_000)
