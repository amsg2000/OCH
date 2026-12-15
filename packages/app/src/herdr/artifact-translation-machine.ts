import type { ExperimentalHerdrTranslateInput, HerdrTranslateResponse } from "@opencode/client/promise"

/** How long a translation may run before the reader can try again. */
export const TRANSLATION_TIMEOUT_MS = 300_000

/** The exact stored revision to translate. */
export type ArtifactReference = ExperimentalHerdrTranslateInput["artifact"]

/** Which text the reader sees once a translation is there. */
export type ArtifactTranslationShowing = "translation" | "original"

type TranslationTarget = { readonly artifactKey: string; readonly targetLanguage: string }

/** `attempt` is the last one issued, in every phase. It never resets, so a late result can never match a newer one. */
export type ArtifactTranslationState =
  | { readonly status: "idle"; readonly attempt: number }
  | ({ readonly status: "translating"; readonly attempt: number } & TranslationTarget)
  | ({
      readonly status: "translated"
      readonly attempt: number
      readonly text: string
      readonly model: HerdrTranslateResponse["model"]
      readonly showing: ArtifactTranslationShowing
    } & TranslationTarget)
  | ({
      readonly status: "failed"
      readonly attempt: number
      readonly reason: "error" | "timeout"
      readonly message?: string
    } & TranslationTarget)
  | { readonly status: "disposed"; readonly attempt: number }

export type ArtifactTranslationEvent =
  | ({ readonly type: "translate.requested"; readonly artifact: ArtifactReference } & TranslationTarget)
  | {
      readonly type: "translate.succeeded"
      readonly attempt: number
      readonly text: string
      readonly model: HerdrTranslateResponse["model"]
    }
  | { readonly type: "translate.failed"; readonly attempt: number; readonly message?: string }
  | { readonly type: "translate.timed-out"; readonly attempt: number }
  | { readonly type: "view.changed"; readonly showing: ArtifactTranslationShowing }
  | { readonly type: "artifact.changed"; readonly artifactKey: string }
  | { readonly type: "language.changed"; readonly targetLanguage: string }
  /** The dialog is gone. */
  | { readonly type: "disposed" }

export type ArtifactTranslationEffect =
  | {
      readonly type: "translate"
      readonly attempt: number
      readonly artifact: ArtifactReference
      readonly targetLanguage: string
    }
  | { readonly type: "abort"; readonly attempt: number }
  | { readonly type: "timer.start"; readonly attempt: number; readonly timeoutMs: number }
  | { readonly type: "timer.stop"; readonly attempt: number }

export type ArtifactTranslationTransition = {
  readonly state: ArtifactTranslationState
  readonly effects: readonly ArtifactTranslationEffect[]
}

export function createArtifactTranslationState(): ArtifactTranslationState {
  return { status: "idle", attempt: 0 }
}

export function transitionArtifactTranslation(
  state: ArtifactTranslationState,
  event: ArtifactTranslationEvent,
): ArtifactTranslationTransition {
  if (state.status === "disposed") return unchanged(state)

  if (event.type === "disposed") {
    return { state: { status: "disposed", attempt: state.attempt }, effects: cancel(state) }
  }

  if (event.type === "artifact.changed" || event.type === "language.changed") {
    if (state.status === "idle") return unchanged(state)

    const same =
      event.type === "artifact.changed"
        ? event.artifactKey === state.artifactKey
        : event.targetLanguage === state.targetLanguage

    if (same) return unchanged(state)

    return { state: { status: "idle", attempt: state.attempt }, effects: cancel(state) }
  }

  if (event.type === "view.changed") {
    if (state.status !== "translated" || state.showing === event.showing) return unchanged(state)

    return { state: { ...state, showing: event.showing }, effects: [] }
  }

  if (event.type === "translate.requested") {
    // One translation at a time: a second click waits for the first to settle.
    if (state.status === "translating") return unchanged(state)

    const attempt = state.attempt + 1

    return {
      state: {
        status: "translating",
        attempt,
        artifactKey: event.artifactKey,
        targetLanguage: event.targetLanguage,
      },
      effects: [
        { type: "translate", attempt, artifact: event.artifact, targetLanguage: event.targetLanguage },
        { type: "timer.start", attempt, timeoutMs: TRANSLATION_TIMEOUT_MS },
      ],
    }
  }

  if (state.status !== "translating" || event.attempt !== state.attempt) return unchanged(state)

  const settled = {
    attempt: state.attempt,
    artifactKey: state.artifactKey,
    targetLanguage: state.targetLanguage,
  }

  if (event.type === "translate.succeeded") {
    return {
      state: { ...settled, status: "translated", text: event.text, model: event.model, showing: "translation" },
      effects: [{ type: "timer.stop", attempt: state.attempt }],
    }
  }

  if (event.type === "translate.failed") {
    return {
      state: { ...settled, status: "failed", reason: "error", message: event.message },
      effects: [{ type: "timer.stop", attempt: state.attempt }],
    }
  }

  // The connection can give up before the timer does, so the timer stops here too.
  return { state: { ...settled, status: "failed", reason: "timeout" }, effects: cancel(state) }
}

export function selectArtifactTranslationView(state: ArtifactTranslationState) {
  return {
    translating: state.status === "translating",
    translation: state.status === "translated" ? state : undefined,
    /** The text to show in place of the original, if any. */
    text: state.status === "translated" && state.showing === "translation" ? state.text : undefined,
    failure: state.status === "failed" ? state : undefined,
  }
}

function cancel(state: ArtifactTranslationState): ArtifactTranslationEffect[] {
  if (state.status !== "translating") return []

  return [
    { type: "abort", attempt: state.attempt },
    { type: "timer.stop", attempt: state.attempt },
  ]
}

function unchanged(state: ArtifactTranslationState): ArtifactTranslationTransition {
  return { state, effects: [] }
}
