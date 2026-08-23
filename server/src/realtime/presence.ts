/**
 * Who is currently CONNECTED, as opposed to who is a participant.
 *
 * ── Why this is not in the store ───────────────────────────────────────────
 * `store.ts` requires that a session be plain JSON-shaped data, because
 * anything that does not survive serialise/deserialise works in memory and
 * breaks the moment the store becomes Redis — and it names a socket handle as
 * the example. Connection state is exactly that: it is meaningless outside the
 * process holding the sockets, and writing it into the session would put a
 * per-connection fact into the object every authorization decision is read
 * from.
 *
 * So presence lives here, in the transport, and DECORATES the roster rather
 * than being part of it. `rosterFor` keeps returning stored facts — who joined,
 * when, with what role — and this answers the separate question of who has a
 * socket open right now.
 *
 * ── Why "online" and not "left" ────────────────────────────────────────────
 * Phase 3a has no leave endpoint, and adding one would mean a new mutation, a
 * new authorization surface, and deleting a student's work the moment they
 * closed a laptop lid. A participant who disconnects has not left the class;
 * they have gone quiet, and they can come back with the same token to the same
 * fork. So a disconnect changes a flag and never a stored record.
 *
 * ── The unit is the participant, not the socket ────────────────────────────
 * A participant holding two tabs is ONE online person with two connections, and
 * the transition that matters is the first connection arriving and the last one
 * leaving. Counting sockets rather than participants would make a reconnect
 * look like a departure followed by an arrival, and the teacher's roster would
 * flicker every time a laptop woke up.
 */

/** sessionId -> participantId -> the socket ids that participant holds. */
const sessions = new Map<string, Map<string, Set<string>>>()

/**
 * Records a connection. True when this participant just came ONLINE — that is,
 * when this is their first connection, not merely another one.
 */
export function addConnection(
  sessionId: string,
  participantId: string,
  socketId: string,
): boolean {
  let participants = sessions.get(sessionId)
  if (!participants) {
    participants = new Map()
    sessions.set(sessionId, participants)
  }

  let sockets = participants.get(participantId)
  if (!sockets) {
    sockets = new Set()
    participants.set(participantId, sockets)
    sockets.add(socketId)
    return true
  }

  sockets.add(socketId)
  return false
}

/**
 * Records a disconnection. True when this participant just went OFFLINE — when
 * the connection removed was their last one.
 */
export function removeConnection(
  sessionId: string,
  participantId: string,
  socketId: string,
): boolean {
  const participants = sessions.get(sessionId)
  if (!participants) return false

  const sockets = participants.get(participantId)
  if (!sockets) return false

  sockets.delete(socketId)
  if (sockets.size > 0) return false

  participants.delete(participantId)
  // Empty maps are dropped rather than left behind, so a server that has run a
  // term's worth of lessons is not holding one entry per session it has ever
  // seen.
  if (participants.size === 0) sessions.delete(sessionId)
  return true
}

/** Whether this participant has any connection open. */
export function isOnline(sessionId: string, participantId: string): boolean {
  return (sessions.get(sessionId)?.get(participantId)?.size ?? 0) > 0
}

/** Forgets a whole session. Called when one ends, so nothing outlives it. */
export function dropSession(sessionId: string): void {
  sessions.delete(sessionId)
}

/** How many connections this participant holds. For tests about tabs. */
export function connectionCount(sessionId: string, participantId: string): number {
  return sessions.get(sessionId)?.get(participantId)?.size ?? 0
}

/** Clears everything. For tests. */
export function resetPresence(): void {
  sessions.clear()
}
