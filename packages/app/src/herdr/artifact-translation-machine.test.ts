import { describe, expect, test } from "bun:test"
import {
  createArtifactTranslationState,
  selectArtifactTranslationView,
  transitionArtifactTranslation,
  TRANSLATION_TIMEOUT_MS,
  type ArtifactTranslationEvent,
  type ArtifactTranslationState,
  type ArtifactTranslationTransition,
} from "./artifact-translation-machine"

const model = { providerID: "opencode", id: "free-model" }

const request = (artifactKey = "plan", targetLanguage = "Français"): ArtifactTranslationEvent => ({
  type: "translate.requested",
  artifactKey,
  artifact: { kind: "plan", contentHash: `hash of ${artifactKey}` },
  targetLanguage,
})

const succeeded = (attempt: number, text = "Bonjour"): ArtifactTranslationEvent => ({
  type: "translate.succeeded",
  attempt,
  text,
  model,
})

const failed = (attempt: number): ArtifactTranslationEvent => ({
  type: "translate.failed",
  attempt,
  message: "No free model",
})

const timedOut = (attempt: number): ArtifactTranslationEvent => ({ type: "translate.timed-out", attempt })

const results = [
  ["success", succeeded],
  ["failure", failed],
  ["timeout", timedOut],
] as const

function replay(events: readonly ArtifactTranslationEvent[], from = createArtifactTranslationState()) {
  return events.reduce<ArtifactTranslationTransition>(
    (step, event) => transitionArtifactTranslation(step.state, event),
    {
      state: from,
      effects: [],
    },
  )
}

function expectIgnored(state: ArtifactTranslationState, event: ArtifactTranslationEvent) {
  const next = transitionArtifactTranslation(state, event)

  expect(next.state).toBe(state)
  expect(next.effects).toEqual([])
}

describe("transitionArtifactTranslation", () => {
  test("a request claims the work at once, and a second click sends nothing", () => {
    const started = replay([request()])

    expect(started.state).toEqual({
      status: "translating",
      attempt: 1,
      artifactKey: "plan",
      targetLanguage: "Français",
    })
    expect(started.effects).toEqual([
      {
        type: "translate",
        attempt: 1,
        artifact: { kind: "plan", contentHash: "hash of plan" },
        targetLanguage: "Français",
      },
      { type: "timer.start", attempt: 1, timeoutMs: TRANSLATION_TIMEOUT_MS },
    ])
    expect(TRANSLATION_TIMEOUT_MS).toBe(300_000)
    expect(selectArtifactTranslationView(started.state).translating).toBe(true)
    expectIgnored(started.state, request())
  })

  test("a success stops the timer, shows the translation, and switches to the original and back", () => {
    const done = replay([request(), succeeded(1)])

    expect(done.effects).toEqual([{ type: "timer.stop", attempt: 1 }])
    expect(done.state).toEqual({
      status: "translated",
      attempt: 1,
      artifactKey: "plan",
      targetLanguage: "Français",
      text: "Bonjour",
      model,
      showing: "translation",
    })
    expect(selectArtifactTranslationView(done.state).text).toBe("Bonjour")
    expectIgnored(done.state, { type: "view.changed", showing: "translation" })

    const original = replay([{ type: "view.changed", showing: "original" }], done.state)

    expect(original.effects).toEqual([])
    expect(selectArtifactTranslationView(original.state).text).toBeUndefined()
    expect(selectArtifactTranslationView(original.state).translation).toBeDefined()
    expect(replay([{ type: "view.changed", showing: "translation" }], original.state).state).toEqual(done.state)
  })

  test("a failure stops the timer and keeps its reason until the next try", () => {
    const broken = replay([request(), failed(1)])

    expect(broken.effects).toEqual([{ type: "timer.stop", attempt: 1 }])
    expect(selectArtifactTranslationView(broken.state)).toMatchObject({
      translating: false,
      failure: { reason: "error", message: "No free model" },
    })

    const retried = replay([request()], broken.state)

    expect(retried.state).toMatchObject({ status: "translating", attempt: 2 })
    expect(selectArtifactTranslationView(retried.state).failure).toBeUndefined()
    expect(replay([succeeded(2)], retried.state).state).toMatchObject({ status: "translated", attempt: 2 })
  })

  test("a timeout aborts the request and can be tried again", () => {
    const late = replay([request(), timedOut(1)])

    expect(late.effects).toEqual([
      { type: "abort", attempt: 1 },
      { type: "timer.stop", attempt: 1 },
    ])
    expect(late.state).toMatchObject({ status: "failed", attempt: 1, reason: "timeout" })
    results.forEach(([, result]) => expectIgnored(late.state, result(1)))
    expect(replay([request()], late.state).state).toMatchObject({ status: "translating", attempt: 2 })
  })

  test.each([
    ["file", { type: "artifact.changed", artifactKey: "note:N-1" }],
    ["language", { type: "language.changed", targetLanguage: "Deutsch" }],
  ] as const)("another %s drops the work, the translation or the error, and keeps the attempt", (_name, change) => {
    const idle = { status: "idle", attempt: 1 }

    expect(replay([request(), change])).toEqual({
      state: { status: "idle", attempt: 1 },
      effects: [
        { type: "abort", attempt: 1 },
        { type: "timer.stop", attempt: 1 },
      ],
    })
    expect(replay([request(), succeeded(1), change])).toMatchObject({ state: idle, effects: [] })
    expect(replay([request(), failed(1), change])).toMatchObject({ state: idle, effects: [] })
    expectIgnored(createArtifactTranslationState(), change)
  })

  test("picking the same file or language again changes nothing", () => {
    const { state } = replay([request()])

    expectIgnored(state, { type: "artifact.changed", artifactKey: "plan" })
    expectIgnored(state, { type: "language.changed", targetLanguage: "Français" })
  })

  test("closing cancels the work, and nothing runs after it", () => {
    const closed = replay([request(), { type: "disposed" }])

    expect(closed.state).toEqual({ status: "disposed", attempt: 1 })
    expect(closed.effects).toEqual([
      { type: "abort", attempt: 1 },
      { type: "timer.stop", attempt: 1 },
    ])
    expect(replay([{ type: "disposed" }]).effects).toEqual([])
    results.forEach(([, result]) => expectIgnored(closed.state, result(1)))
    expectIgnored(closed.state, request())
  })

  describe.each(results)("a late %s", (_name, result) => {
    test.each([
      ["another file", [{ type: "artifact.changed", artifactKey: "note:N-1" }, request("note:N-1")]],
      [
        "the same file and language",
        [
          { type: "artifact.changed", artifactKey: "note:N-1" },
          { type: "artifact.changed", artifactKey: "plan" },
          request(),
        ],
      ],
    ] satisfies [string, ArtifactTranslationEvent[]][])(
      "leaves a newer translation of %s running",
      (_target, events) => {
        const { state } = replay([request(), ...events])

        expect(state).toMatchObject({ status: "translating", attempt: 2 })
        expectIgnored(state, result(1))

        const done = replay([result(1), succeeded(2, "Second")], state)

        expect(selectArtifactTranslationView(done.state).text).toBe("Second")
        expectIgnored(done.state, result(1))
      },
    )

    test("after a switch with nothing running changes nothing", () => {
      const { state } = replay([request(), { type: "artifact.changed", artifactKey: "note:N-1" }])

      expectIgnored(state, result(1))
    })
  })
})
