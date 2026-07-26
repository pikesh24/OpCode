import { createRoot } from 'react-dom/client'

import './index.css'
import App from './App.tsx'
import { setupMonaco } from '@/lib/monaco-setup'

// Registers the theme, languages and worker before any editor mounts.
setupMonaco()

/**
 * Deliberately NOT wrapped in <StrictMode>.
 *
 * StrictMode double-invokes mount effects in development. @monaco-editor/react
 * creates its editor in a mount effect and disposes it in that effect's
 * cleanup, so under StrictMode a reordered cell has its editor disposed and
 * re-created inside a single React commit — and Monaco 0.56 throws
 * "InstantiationService has been disposed" on the re-create, which takes the
 * whole notebook down. Monaco's standalone editor is not StrictMode-safe.
 * Confirmed: reproduced with StrictMode restored even after the shared-model
 * fix (see CodeEditor.tsx `path` prop) — the two bugs are independent.
 *
 * This costs us StrictMode's dev-only warnings. It changes nothing in
 * production, which never double-mounts.
 */
createRoot(document.getElementById('root')!).render(<App />)
