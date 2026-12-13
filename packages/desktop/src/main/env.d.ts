interface ImportMetaEnv {
  readonly OPENCODE_CHANNEL: string
  readonly OPENCODE_VERSION?: string
  readonly OPENCODE_HERDR_RELEASE?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
