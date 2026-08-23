import { describe, expect, test } from 'vitest'

import { createRealtime } from '@/lib/realtime'

/**
 * The leak counter, tested without a browser, a server or a socket connection.
 *
 * `createRealtime` deliberately does not connect — see `connect()` — so the
 * whole subscription layer can be exercised in plain Node. That matters: the
 * bug class here is a handler registered and never removed, and it is
 * observable long before anything is actually delivered.
 *
 * The lifecycle suite asserts the same property through a real React
 * mount/unmount cycle in a real browser. This file asserts it at the level
 * where the arithmetic lives, so a failure says which of the two is broken.
 */

const session = { sessionId: 'test-session', token: 'test-token' }

describe('subscriptions come back to zero', () => {
  test('a fresh client holds nothing', () => {
    const client = createRealtime(session)
    expect(client.listenerCount()).toBe(0)
    client.close()
  })

  test('subscribing and unsubscribing returns to zero', () => {
    const client = createRealtime(session)

    const off = [
      client.on('notebook:changed', () => {}),
      client.on('canonical:changed', () => {}),
      client.on('session:ended', () => {}),
      client.onStatus(() => {}),
    ]

    expect(client.listenerCount()).toBeGreaterThan(0)

    for (const unsubscribe of off) unsubscribe()
    expect(client.listenerCount()).toBe(0)

    client.close()
  })

  /**
   * THE CASE THE COUNT EXISTS FOR.
   *
   * The same handler subscribed twice is two subscriptions and needs two
   * removals. A registry that deduplicated by function identity would report a
   * healthy zero after one removal while a live handler was still attached —
   * and would do it silently, which is the entire difficulty with this bug.
   */
  test('the same handler subscribed twice needs two removals', () => {
    const client = createRealtime(session)
    const handler = () => {}

    const offA = client.on('notebook:changed', handler)
    const offB = client.on('notebook:changed', handler)

    offA()
    expect(client.listenerCount()).toBeGreaterThan(0)

    offB()
    expect(client.listenerCount()).toBe(0)

    client.close()
  })

  test('unsubscribing twice is harmless', () => {
    const client = createRealtime(session)
    const off = client.on('notebook:changed', () => {})

    off()
    off()

    expect(client.listenerCount()).toBe(0)
    client.close()
  })

  /**
   * A leak can hide in Socket.IO's emitter as well as in our fan-out map, so
   * the count covers both. Many handlers on one event must still leave exactly
   * ONE bridge on the socket — anything else means bridges are accumulating.
   */
  test('many handlers on one event register exactly one socket listener', () => {
    const client = createRealtime(session)

    const off = [
      client.on('notebook:changed', () => {}),
      client.on('notebook:changed', () => {}),
      client.on('notebook:changed', () => {}),
    ]

    // Three in the fan-out, one on the socket.
    expect(client.listenerCount()).toBe(4)

    for (const unsubscribe of off) unsubscribe()
    expect(client.listenerCount()).toBe(0)

    client.close()
  })

  test('close() drops everything, even without unsubscribing', () => {
    const client = createRealtime(session)

    client.on('notebook:changed', () => {})
    client.on('canonical:changed', () => {})
    client.onStatus(() => {})
    expect(client.listenerCount()).toBeGreaterThan(0)

    client.close()
    expect(client.listenerCount()).toBe(0)
  })
})
