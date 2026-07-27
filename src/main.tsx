import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import './index.css'
import App from './App.tsx'
import { setupMonaco } from '@/lib/monaco-setup'

// Registers the theme, languages and worker before any editor mounts.
setupMonaco()

/**
 * StrictMode is ON, and phase 3 is why.
 *
 * It double-invokes mount effects in development for one reason: to run every
 * cleanup once while the component is still alive, so a cleanup that does not
 * actually undo its setup fails loudly and immediately. Phase 3 adds socket
 * listeners, which are the canonical thing that leaks on unmount — a missing
 * `socket.off` shows up here as duplicate handlers on the very first mount
 * instead of as a slow leak discovered twenty handlers later.
 *
 * It was previously removed to work around a Monaco crash. Restoring it here
 * did reproduce that crash, and the shared-model fix was NOT enough on its own
 * — the earlier note in this file was right about that much. The actual cause
 * turned out to be @monaco-editor/react, which cannot survive an effect
 * cleanup followed by a new setup on the same component instance; StrictMode
 * forces exactly that, and so does reordering a cell. CodeEditor.tsx now drives
 * Monaco directly and the crash is gone; the full mechanism is written up
 * there.
 *
 * Worth keeping in mind: that bug was never dev-only. StrictMode surfaced it,
 * but the same cleanup-then-setup cycle was one dependency bump away from
 * hitting a student mid-lesson. Which is the argument for this being on.
 */
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
