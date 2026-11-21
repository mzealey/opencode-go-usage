/**
 * Server part: resolves the active OpenCode Go credential and asks the Console
 * gateway how much of the allowance has been used.
 *
 * The credential never leaves the server. The TUI part only ever sees the
 * percentages, over RPC.
 */
import { Plugin } from "@opencode/plugin"
import { GoUsage } from "./rpc.ts"
import { sharedFetcher } from "./shared.ts"
import { deriveToday, type DayState } from "./today.ts"
import { fetchUsage, type UsageSnapshot } from "./usage.ts"

/** Integration id OpenCode stores `/connect` → OpenCode Go credentials under. */
const INTEGRATION_ID = "opencode-go"

/** Where the start-of-day monthly reading is kept, for the `today` figure. */
const DAY_STATE_KEY = "today-state.v3"

/**
 * `setup` runs once per location (directory), and OpenCode loads a fresh copy
 * of this module for each, so neither a closure nor a module variable is shared
 * between directories. `sharedFetcher` keeps the cache on `globalThis`, which
 * every location in the server process does share: one upstream request per
 * TTL regardless of how many TUIs are attached. The default setup has one
 * background service, so that covers every TUI.
 *
 * `--standalone` (and `opencode serve`) get a process of their own, so they
 * keep a separate cache. Sharing across processes would need a file or socket
 * cache; not done here.
 */
const fetchShared = sharedFetcher<UsageSnapshot>("usage")

export default Plugin.define({
  id: "go-usage",
  async setup(ctx) {
    const configuredMinutes = Number(ctx.options.refreshMinutes ?? 5)
    const refreshMinutes =
      Number.isFinite(configuredMinutes) && configuredMinutes > 0 ? configuredMinutes : 5
    const pollSeconds = Math.max(30, refreshMinutes * 60)
    const configuredCache =
      ctx.options.cacheSeconds === undefined ? pollSeconds : Number(ctx.options.cacheSeconds)
    // A valid 0 disables the cache; an unparseable value falls back to the poll interval.
    const cacheSeconds =
      Number.isFinite(configuredCache) && configuredCache >= 0 ? configuredCache : pollSeconds
    const cacheMs = cacheSeconds * 1000
    const baseUrl = typeof ctx.options.apiBaseUrl === "string" ? ctx.options.apiBaseUrl : undefined

    async function withToday(snapshot: UsageSnapshot): Promise<UsageSnapshot> {
      if (!snapshot.ok) return snapshot
      const monthlyAt = snapshot.windows.findIndex((item) => item.id === "monthly")
      const monthly = snapshot.windows[monthlyAt]
      if (!monthly) return snapshot

      const rolling = snapshot.windows.find((item) => item.id === "rolling")
      const stored = (await ctx.storage.get(DAY_STATE_KEY)) as DayState | undefined
      const result = deriveToday({ now: snapshot.fetchedAt, monthly: monthly.percent, rolling, state: stored })

      const previous = stored
      if (
        !previous ||
        previous.day !== result.state.day ||
        previous.baseline !== result.state.baseline ||
        previous.last !== result.state.last ||
        previous.exact !== result.state.exact ||
        previous.floor !== result.state.floor
      ) {
        // Storage takes plain JSON; DayState has no index signature.
        await ctx.storage.set(DAY_STATE_KEY, result.state as unknown as Record<string, string | number | boolean>)
      }

      const windows = [...snapshot.windows]
      if (result.today) windows.splice(monthlyAt, 0, result.today)
      return { ...snapshot, windows }
    }

    async function load(force: boolean): Promise<UsageSnapshot> {
      const connection = await ctx.integration.connection.active(INTEGRATION_ID)
      if (!connection) {
        return {
          ok: false,
          fetchedAt: Date.now(),
          windows: [],
          error: "OpenCode Go is not connected. Run /connect and pick OpenCode Go.",
        }
      }

      const credential = await ctx.integration.connection.resolve(connection)
      if (!credential || credential.type !== "key") {
        return {
          ok: false,
          fetchedAt: Date.now(),
          windows: [],
          error: "The active OpenCode Go connection does not hold an API key.",
        }
      }

      // A credential can be switched without the server restarting; include it
      // (and the endpoint, for a mirror) so the shared answer cannot leak across.
      const key = `${connection.type === "credential" ? connection.id : connection.name}\n${baseUrl ?? ""}`
      const snapshot = await fetchShared(key, cacheMs, force, () => fetchUsage(credential.key, { baseUrl }))
      return withToday(snapshot)
    }

    await ctx.rpc.register(GoUsage, {
      usage: async () => load(false),
      refresh: async () => load(true),
    })
  },
})
