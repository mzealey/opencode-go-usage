/**
 * Sharing one upstream answer across every caller in a server process.
 *
 * OpenCode calls a plugin's `setup` once per location (directory), and loads a
 * fresh copy of the plugin module for each. Module-level state is therefore
 * per location, not per process. `globalThis` is the one thing the copies
 * share, so the fetcher lives there: every location, and therefore every TUI
 * attached to the service, shares one cache and one in-flight request.
 */
export interface SharedValue {
  ok: boolean
}

export type SharedFetcher<Value extends SharedValue> = (
  key: string,
  ttlMs: number,
  force: boolean,
  fetch: () => Promise<Value>,
) => Promise<Value>

/**
 * The fetcher for a given name in this process. The `Symbol.for` slot survives
 * plugin reloads and is visible to every copy of this module, which a module
 * variable is not.
 */
export function sharedFetcher<Value extends SharedValue>(name: string): SharedFetcher<Value> {
  const slot = Symbol.for(`opencode-go-usage.shared.v1.${name}`)
  const store = globalThis as unknown as Record<symbol, SharedFetcher<Value> | undefined>
  return (store[slot] ??= createSharedFetcher<Value>())
}

/**
 * A cache keyed by credential/endpoint, with single-flight fetching per key.
 *
 * - Within `ttlMs` a good answer is returned without fetching.
 * - Concurrent misses for the same key join one promise.
 * - A failed answer (`ok: false`) is never cached, so the next poll retries.
 * - `force` skips the cache but still joins a fetch already in flight.
 *
 * `now` is injectable so tests do not sleep.
 */
export function createSharedFetcher<Value extends SharedValue>(
  now: () => number = Date.now,
): SharedFetcher<Value> {
  let cache: { key: string; at: number; value: Value } | undefined
  let inflight: { key: string; promise: Promise<Value> } | undefined

  return async function fetchShared(key, ttlMs, force, fetch) {
    if (!force && cache?.key === key && now() - cache.at < ttlMs) {
      return cache.value
    }
    if (inflight?.key === key) return inflight.promise

    const promise = fetch()
      .then((value) => {
        if (value.ok) cache = { key, at: now(), value }
        return value
      })
      .finally(() => {
        if (inflight?.promise === promise) inflight = undefined
      })

    inflight = { key, promise }
    return promise
  }
}
