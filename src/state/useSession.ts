import { useCallback, useEffect, useState } from 'react'

import { LANGUAGES } from '@/lib/languages'
import {
  SessionError,
  createSession,
  fetchWorkspace,
  joinSession,
  endSession as requestEnd,
  sendAction,
  type ServerNotebook,
  type SessionView,
} from '@/lib/session-api'
import {
  clearCredential,
  clearSessionIdFromUrl,
  putSessionIdInUrl,
  readCredential,
  sessionIdFromUrl,
  writeCredential,
} from '@/lib/session-token'
import { uuid } from '@/lib/uuid'
import type { LanguageId } from '@/types'

/**
 * Owns "who am I and which classroom am I in".
 *
 * Everything about identity is the server's answer, held here and never
 * computed. In particular `session.role` arrives from the server on every
 * handshake and is used ONLY to decide what to render — the server re-derives
 * it on every request and would refuse a privileged call regardless of what
 * this object says. Hiding a button is a courtesy to the user, not a control.
 */

export interface ActiveSession {
  session: SessionView
  token: string
  notebook: ServerNotebook
}

export type SessionState =
  | { status: 'signedOut'; error?: string }
  | { status: 'restoring' }
  | { status: 'working' }
  | ({ status: 'active' } & ActiveSession)

export interface SessionActions {
  create: (displayName: string, language: LanguageId) => Promise<void>
  join: (joinCode: string, displayName: string) => Promise<void>
  /** Teacher only server-side; the button is simply hidden for students. */
  end: () => Promise<void>
  leave: () => void
  /** Drops back to the gate with a message — used when a session dies mid-use. */
  expire: (message: string) => void
}

/**
 * Gives a brand-new session its opening two cells: one holding the language's
 * starter program, one empty.
 *
 * Done by the CLIENT, through ordinary `cell/insert` actions, rather than by
 * the server at creation. Two reasons, and the second is the load-bearing one:
 *
 *  1. The starter text lives in `lib/languages.ts` and is a presentation
 *     concern. Seeding server-side would mean a second copy of five programs in
 *     the server package, free to drift from the ones students actually see.
 *
 *  2. It requires no special path. This is exactly what the teacher's client
 *     does when they click "add cell", authorized by exactly the same ownership
 *     check, so it adds no privileged operation and nothing new to attack.
 *
 * Failure is non-fatal: a session that opens empty is a working session with an
 * empty state and an "add the first cell" button, which beats refusing to open
 * a classroom because its garnish did not apply.
 */
async function seed(
  handshake: ActiveSession,
  language: LanguageId,
): Promise<ActiveSession> {
  const { sessionId } = handshake.session
  let notebook = handshake.notebook

  try {
    for (const code of [LANGUAGES[language].starter, '']) {
      const result = await sendAction(sessionId, handshake.token, {
        type: 'cell/insert',
        cell: { id: uuid(), code },
        afterId: null,
      })
      notebook = result.notebook
    }
  } catch {
    // Keep whatever landed.
  }

  return { ...handshake, notebook }
}

export function useSession(): { state: SessionState; actions: SessionActions } {
  /**
   * Whether there is anything to reattach to, read ONCE at mount.
   *
   * Both halves are required and neither is sufficient, which is the point:
   * someone who copies the URL to a friend hands over an identifier that grants
   * nothing, because the friend has no token and gets the same 404 as a
   * stranger.
   *
   * Read in a `useState` initialiser rather than in an effect so that a visitor
   * with no credential starts in `signedOut` instead of rendering a "restoring"
   * flash and then being corrected. Calling `setState` synchronously in an
   * effect body is a cascading render, and React's lint rule is right to
   * object — the state was knowable before the first render.
   */
  const [restorable] = useState(() => {
    const sessionId = sessionIdFromUrl()
    const token = sessionId ? readCredential(sessionId) : null
    return sessionId && token ? { sessionId, token } : null
  })

  const [state, setState] = useState<SessionState>(() =>
    restorable ? { status: 'restoring' } : { status: 'signedOut' },
  )

  /** Reattach on load, so a refresh does not throw away a student's place. */
  useEffect(() => {
    if (!restorable) return

    const { sessionId, token } = restorable
    let cancelled = false

    fetchWorkspace(sessionId, token)
      .then(({ session, notebook }) => {
        if (cancelled) return
        setState({ status: 'active', session, token, notebook })
      })
      .catch(() => {
        if (cancelled) return
        // Expired, ended, or a token from a previous run of the server — the
        // server does not distinguish them and there is nothing useful to do
        // with the difference. Clean up and show the gate.
        clearCredential(sessionId)
        clearSessionIdFromUrl()
        setState({ status: 'signedOut' })
      })

    return () => {
      cancelled = true
    }
  }, [restorable])

  const adopt = useCallback((handshake: ActiveSession) => {
    writeCredential({
      sessionId: handshake.session.sessionId,
      token: handshake.token,
    })
    putSessionIdInUrl(handshake.session.sessionId)
    setState({ status: 'active', ...handshake })
  }, [])

  const create = useCallback(
    async (displayName: string, language: LanguageId) => {
      setState({ status: 'working' })
      try {
        const handshake = await createSession(displayName, language)
        adopt(await seed(handshake, language))
      } catch (err) {
        setState({
          status: 'signedOut',
          error: err instanceof SessionError ? err.message : 'Could not start a session.',
        })
      }
    },
    [adopt],
  )

  const join = useCallback(
    async (joinCode: string, displayName: string) => {
      setState({ status: 'working' })
      try {
        adopt(await joinSession(joinCode, displayName))
      } catch (err) {
        setState({
          status: 'signedOut',
          error: err instanceof SessionError ? err.message : 'Could not join.',
        })
      }
    },
    [adopt],
  )

  const forget = useCallback((sessionId: string) => {
    clearCredential(sessionId)
    clearSessionIdFromUrl()
  }, [])

  const end = useCallback(async () => {
    if (state.status !== 'active') return
    const { sessionId } = state.session
    try {
      await requestEnd(sessionId, state.token)
    } catch {
      // Ending is best-effort from the client's side: the session expires on
      // its own regardless, and leaving the user stuck on a failed request
      // would be worse than dropping them back to the gate.
    }
    forget(sessionId)
    setState({ status: 'signedOut' })
  }, [state, forget])

  const leave = useCallback(() => {
    if (state.status === 'active') forget(state.session.sessionId)
    setState({ status: 'signedOut' })
  }, [state, forget])

  const expire = useCallback(
    (message: string) => {
      if (state.status === 'active') forget(state.session.sessionId)
      setState({ status: 'signedOut', error: message })
    },
    [state, forget],
  )

  return { state, actions: { create, join, end, leave, expire } }
}
