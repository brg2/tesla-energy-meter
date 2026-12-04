import { useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { MeterController } from './controller.ts'
import { Dashboard } from './Dashboard.tsx'
import { History } from './History.tsx'
import { Settings } from './Settings.tsx'
import './style.css'

const meter = new MeterController()
type Screen = 'Meter' | 'History' | 'Settings'
const screens: Screen[] = ['Meter', 'History', 'Settings']

function App() {
  const state = useSyncExternalStore(meter.subscribe, meter.getSnapshot)
  const [screen, setScreen] = useState<Screen>('Meter')

  function navigate(view: Screen) {
    setScreen(view)
    window.scrollTo(0, 0)
  }

  return (
    <div className="app">
      <header className="site-head">
        <span className="brand">Energy Meter</span>
        <nav aria-label="Main">
          {screens.map(view => <button type="button" key={view}
            aria-current={screen === view ? 'page' : undefined} onClick={() => navigate(view)}>{view}</button>)}
        </nav>
      </header>
      <main id="main">
        {state.tabLocked && <p className="notice">The meter is open in another tab. Close it there and reload this page to record trips here.</p>}
        {state.storageError && <p className="notice" role="status">{state.storageError}</p>}
        {!state.ready || state.busy ? <p className="empty" role="status">Loading the meter…</p> :
          screen === 'Settings' ? <Settings state={state} meter={meter} onDone={() => navigate('Meter')} /> :
          screen === 'History' ? <History trips={state.trips} units={state.settings.units} mode={state.settings.mode} /> :
          <Dashboard state={state} meter={meter} openSettings={() => navigate('Settings')}
            startDemo={() => void meter.saveSettings({ ...state.settings, mode: 'demo' }, null, state.remembersToken)} />}
      </main>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch(() => {})
  })
}
