import { useCallback } from 'react'
import { PlusIcon } from 'lucide-react'

import { CanonicalPane } from '@/components/CanonicalPane'
import { NotebookCell } from '@/components/NotebookCell'
import { SessionGate } from '@/components/SessionGate'
import { SessionToolbar } from '@/components/SessionToolbar'
import { Button } from '@/components/ui/button'
import { TooltipProvider } from '@/components/ui/tooltip'
import { LANGUAGES } from '@/lib/languages'
import { useCanonical } from '@/state/useCanonical'
import { useNotebook } from '@/state/useNotebook'
import { useRealtime } from '@/state/useRealtime'
import { useRoster } from '@/state/useRoster'
import { useTutor } from '@/state/useTutor'
import type { ActiveSession, SessionActions } from '@/state/useSession'
import { useSession } from '@/state/useSession'

/**
 * Routes between the door and the room.
 *
 * `Notebook` is keyed on the session id so that joining a second session builds
 * a fresh component tree rather than reusing one seeded from the previous
 * session's document — the kind of leak that would show one classroom's cells
 * inside another.
 */
export default function App() {
  const { state, actions } = useSession()

  if (state.status === 'restoring') {
    return (
      <div className="flex min-h-dvh items-center justify-center">
        <p className="font-mono text-[11px] text-ink-600">restoring session…</p>
      </div>
    )
  }

  if (state.status === 'active') {
    return (
      <TooltipProvider>
        <Notebook key={state.session.sessionId} active={state} actions={actions} />
      </TooltipProvider>
    )
  }

  return (
    <SessionGate
      busy={state.status === 'working'}
      error={state.status === 'signedOut' ? state.error : undefined}
      onCreate={(name, language) => void actions.create(name, language)}
      onJoin={(code, name) => void actions.join(code, name)}
    />
  )
}

/**
 * State lives here and only here.
 *
 * `useNotebook` owns the entire document — the language plus the ordered cells
 * — and hands down (a) the current state and (b) one stable `actions` object.
 * Cells are pure renderers of a `Cell` plus that object; none of them holds
 * notebook state of its own, and none of them knows where the state came from.
 * That is the seam phase 3b needs: a socket-backed store can replace the
 * reducer behind `useNotebook` without a single component changing.
 */
function Notebook({
  active,
  actions: sessionActions,
}: {
  active: ActiveSession
  actions: SessionActions
}) {
  const { session, token, notebook: initial } = active

  const onSessionLost = useCallback(
    (message: string) => {
      sessionActions.expire(message)
    },
    [sessionActions],
  )

  /**
   * One socket for this session, owned above everything that subscribes to it.
   *
   * The notebook, the canonical pane and the roster are three consumers of one
   * connection. Giving each its own would mean three handshakes, three
   * reconnection storms after a wifi blip, and three chances for a participant
   * to be resolved slightly differently.
   */
  const { client, status, stale } = useRealtime({
    sessionId: session.sessionId,
    token,
  })

  const { notebook, actions, unsaved } = useNotebook(
    { sessionId: session.sessionId, token },
    initial,
    session.language,
    onSessionLost,
    client,
  )

  const isTeacher = session.role === 'teacher'
  const roster = useRoster(client, isTeacher)
  const canonical = useCanonical(client, session.language)
  const tutor = useTutor(client)

  const { cells, language } = notebook
  const meta = LANGUAGES[language]
  const connected = status === 'connected'

  return (
    <div className="min-h-dvh">
      <SessionToolbar
        language={language}
        cellCount={cells.length}
        role={session.role}
        displayName={session.displayName}
        // Undefined for a student — the SERVER withholds it, this is not the
        // client choosing to hide something it was given.
        joinCode={session.joinCode}
        roster={roster}
        onLanguageChange={actions.setLanguage}
        onAddCell={() => actions.addCell(null)}
        onLeave={isTeacher ? () => void sessionActions.end() : sessionActions.leave}
      />

      <main
        className={
          isTeacher
            ? 'mx-auto max-w-5xl px-4 pt-5 pb-24'
            : 'mx-auto max-w-7xl px-4 pt-5 pb-24'
        }
      >
        <p className="mb-4 font-mono text-[11px] text-ink-600">
          <span className="text-ink-400">
            {isTeacher ? 'teaching' : 'your private copy'}
          </span>{' '}
          · every cell runs as{' '}
          <span className="text-cyan-400">
            {meta.label} ({meta.ext})
          </span>
        </p>

        {/*
          Said while it is happening, not discovered afterwards. Nothing is
          queued for replay — see `sync` in useNotebook — so an edit made now is
          an edit the next snapshot will not contain, and the user is entitled
          to know that before they keep typing.
        */}
        {(!connected || unsaved || stale) && (
          <p
            role="status"
            className="mb-4 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 font-mono text-[11px] text-amber-300"
          >
            {!connected
              ? 'reconnecting… your changes are not being saved'
              : stale
                ? // Being behind and unable to ask for a snapshot is a state a
                  // client can sit in for a while — throttled, then retrying on
                  // a timer. It must never be silent: a notebook that has
                  // stopped updating looks exactly like one that is up to date.
                  'catching up… this notebook may be out of date'
                : 'reconnecting… recent changes may not have been saved'}
          </p>
        )}

        <div
          className={
            isTeacher
              ? undefined
              : 'lg:grid lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start lg:gap-5'
          }
        >
          <div className="min-w-0">
        {cells.length === 0 ? (
          <div className="rounded-md border border-dashed border-ink-800 bg-card/40 px-6 py-14 text-center">
            <p className="font-mono text-[13px] text-ink-400">
              this notebook has no cells
            </p>
            <Button
              variant="secondary"
              className="mt-4"
              onClick={() => actions.addCell(null)}
            >
              <PlusIcon />
              Add the first cell
            </Button>
          </div>
        ) : (
          <div className="space-y-3">
            {cells.map((cell, index) => (
              <NotebookCell
                key={cell.id}
                cell={cell}
                index={index}
                total={cells.length}
                language={language}
                actions={actions}
                tutor={tutor.byCell[cell.id]}
                tutorPending={tutor.pending}
                tutorActions={tutor.actions}
              />
            ))}
          </div>
        )}

        {cells.length > 0 && (
          <button
            type="button"
            onClick={() => actions.addCell(null)}
            className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-ink-800 py-2.5 font-mono text-[11px] text-ink-600 transition-colors hover:border-ink-750 hover:bg-card/50 hover:text-ink-400"
          >
            <PlusIcon className="size-3" />
            add cell
          </button>
        )}
          </div>

          {/*
            Students only. The teacher's own document IS the canonical one, so
            showing them a second copy of it would be showing them the same
            thing twice.
          */}
          {!isTeacher && (
            <div className="mt-5 lg:sticky lg:top-19 lg:mt-0">
              <CanonicalPane canonical={canonical} connected={connected} />
            </div>
          )}
        </div>
      </main>
    </div>
  )
}
