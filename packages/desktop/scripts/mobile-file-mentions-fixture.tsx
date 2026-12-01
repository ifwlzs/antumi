import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ChatScreen } from '../../mobile/src/screens/ChatScreen'
import { NewConversationScreen } from '../../mobile/src/screens/NewConversationScreen'
import { boot, connect, useSession } from '../../mobile/src/session'

const test = window as Window & { openComposer?: (mode: string) => void; connectFixture?: () => Promise<void>; moveWorkspace?: (path: string) => void; draftNotice?: () => string | null }
const id = '21d98f36-e912-44ca-b990-bbac0f48895b'
test.draftNotice = () => useSession.getState().notice
test.moveWorkspace = (workspacePath) => useSession.setState((state) => {
  const conversation = state.conversations[id]
  if (!conversation) return state
  return { conversations: { ...state.conversations, [id]: { ...conversation, workspacePath, projectPaths: [workspacePath] } } }
})
test.connectFixture = async () => {
  await boot()
  const computer = useSession.getState().computers[0]!
  await connect(computer.key)
  useSession.setState({ newProjectPaths: ['/source', '/extra'] })
}

function Fixture() {
  const [mode, setMode] = useState('new')
  test.openComposer = (next) => {
    useSession.setState((state) => ({
      welcome: {
        ...state.welcome!,
        features: next === 'legacy' ? ['file-mentions'] : ['mobile-file-mentions', 'mobile-file-identity', 'mobile-file-send-verification', 'chat-references', 'mobile-task-chat-resume', 'mobile-first-send-recovery']
      },
      conversations: next === 'new' || next === 'legacy' ? {} : {
        [id]: {
          id, title: 'Fixture', titleLocked: true, agent: 'codex', workspacePath: '/checkout', projectPaths: ['/checkout'],
          managedWorkspace: true, sessionId: null, createdAt: 0, updatedAt: 0, ...(next === 'task' ? { taskId: 'task' } : {})
        }
      }
    }))
    setMode(next)
  }
  return mode === 'new' || mode === 'legacy' ? <NewConversationScreen key={mode} />
    : mode === 'away' ? null : <ChatScreen key={mode} id={id} />
}
createRoot(document.getElementById('root')!).render(<Fixture />)
