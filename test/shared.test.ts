import { describe, expect, test } from "bun:test"
import { createSharedFetcher, sharedFetcher } from "../src/shared.ts"

interface Value {
  ok: boolean
  n: number
}

describe("sharedFetcher", () => {
  test("one fetcher per name in the process", () => {
    expect(sharedFetcher("test-shared")).toBe(sharedFetcher("test-shared"))
    expect(sharedFetcher("test-shared")).not.toBe(sharedFetcher("test-other"))
  })
})

describe("createSharedFetcher", () => {
  test("concurrent misses for one key share the in-flight fetch", async () => {
    const shared = createSharedFetcher<Value>(() => 0)
    let calls = 0
    let release: (value: Value) => void = () => {}
    const fetch = () => {
      calls += 1
      return new Promise<Value>((resolve) => {
        release = resolve
      })
    }

    const first = shared("key", 1_000, false, fetch)
    const second = shared("key", 1_000, false, fetch)
    expect(calls).toBe(1)

    release({ ok: true, n: 1 })
    expect(await first).toEqual({ ok: true, n: 1 })
    expect(await second).toEqual({ ok: true, n: 1 })
  })

  test("a good answer is served from cache until the TTL expires", async () => {
    let now = 1_000
    const shared = createSharedFetcher<Value>(() => now)
    let calls = 0
    const fetch = async (): Promise<Value> => ({ ok: true, n: ++calls })

    expect((await shared("key", 100, false, fetch)).n).toBe(1)
    now += 99
    expect((await shared("key", 100, false, fetch)).n).toBe(1)
    expect(calls).toBe(1)

    now += 1
    expect((await shared("key", 100, false, fetch)).n).toBe(2)
  })

  test("a failed answer is not cached", async () => {
    const shared = createSharedFetcher<Value>(() => 0)
    let calls = 0
    const fetch = async (): Promise<Value> => {
      calls += 1
      return { ok: calls > 1, n: calls }
    }

    expect(await shared("key", 1_000, false, fetch)).toEqual({ ok: false, n: 1 })
    expect(await shared("key", 1_000, false, fetch)).toEqual({ ok: true, n: 2 })
    expect(calls).toBe(2)
  })

  test("each key has its own cache", async () => {
    const shared = createSharedFetcher<Value>(() => 0)
    const calls: string[] = []
    const fetch = async (): Promise<Value> => {
      calls.push("fetch")
      return { ok: true, n: calls.length }
    }

    await shared("one", 1_000, false, fetch)
    await shared("two", 1_000, false, fetch)
    expect(calls).toHaveLength(2)
  })

  test("force skips the cache but joins an in-flight fetch", async () => {
    const shared = createSharedFetcher<Value>(() => 0)
    let calls = 0
    const fetch = async (): Promise<Value> => ({ ok: true, n: ++calls })

    expect((await shared("key", 1_000, false, fetch)).n).toBe(1)
    expect((await shared("key", 1_000, true, fetch)).n).toBe(2)

    let release: (value: Value) => void = () => {}
    const pending = shared("key", 1_000, true, () => {
      calls += 1
      return new Promise<Value>((resolve) => {
        release = resolve
      })
    })
    const joined = shared("key", 1_000, true, fetch)
    expect(calls).toBe(3)
    release({ ok: true, n: 3 })
    expect(await pending).toEqual({ ok: true, n: 3 })
    expect(await joined).toEqual({ ok: true, n: 3 })
  })
})
