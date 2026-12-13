import { Effect } from "effect"
import { homedir } from "node:os"
import path from "node:path"
import { FileRpcs } from "../../shared/ipc-rpc"
import { DesktopFiles, openExternalURL } from "../files"
import { IpcPortHandoff } from "../ipc-transport"
import { importHerdrSkill, removeHerdrSkill } from "../files/herdr-skill"
import { sender } from "./context"

export const fileHandlers = FileRpcs.toLayer(
  Effect.gen(function* () {
    const files = yield* DesktopFiles.Service
    const handoff = yield* IpcPortHandoff

    return FileRpcs.of({
      FilesOpenDirectoryPicker: ({ options }) => files.openDirectoryPicker(options),
      FilesImportHerdrSkill: ({ title }) =>
        Effect.gen(function* () {
          const source = yield* files.openDirectoryPicker({ title })

          if (!source || Array.isArray(source)) return null

          const data = path.join(process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"), "opencode")

          return yield* Effect.promise(() => importHerdrSkill(source, data))
        }),
      FilesRemoveHerdrSkill: ({ id }) =>
        Effect.promise(() => {
          const data = path.join(process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"), "opencode")

          return removeHerdrSkill(id, data)
        }),
      FilesOpenFilePicker: ({ options }, context) =>
        files
          .openFilePicker(
            sender(handoff, context).id,
            options ? { ...options, extensions: options.extensions && [...options.extensions] } : undefined,
          )
          .pipe(Effect.orDie),
      FilesReadPickedFile: ({ token, path }, context) =>
        files
          .readPickedFile(sender(handoff, context).id, token, path)
          .pipe(Effect.map((buffer) => new Uint8Array(buffer)), Effect.orDie),
      FilesReleasePickedFiles: ({ token }, context) =>
        Effect.sync(() => files.releasePickedFiles(sender(handoff, context).id, token)),
      FilesSaveFile: ({ options, content }) => files.saveFile(options, content).pipe(Effect.orDie),
      FilesOpenExternal: ({ url }) => openExternalURL(url).pipe(Effect.asVoid),
      FilesOpenBrowser: ({ url }) => (/^https?:/i.test(url) ? openExternalURL(url) : Effect.succeed(false)),
      FilesOpenPath: ({ path, application }) =>
        files.openPath(path, application).pipe(
          Effect.map((result) => result ?? null),
          Effect.orDie,
        ),
      FilesRevealPath: ({ path }) => files.revealPath(path),
      FilesStartDrag: ({ path }, context) => files.startDrag(sender(handoff, context), path),
      FilesReadClipboardImage: () => files.readClipboardImage(),
      FilesWriteClipboardText: ({ text }) => files.writeClipboardText(text),
    })
  }),
)
