import { existsSync, readFileSync, realpathSync } from "node:fs"
import { join, basename } from "node:path"
import { homedir } from "node:os"

export type Config = {
  enabled?: boolean
  suppressWhenFocused?: boolean
  timeout?: number
  notificationInteraction?: "body" | "buttons"
}

export function loadConfig(filePath?: string): Config {
  const path = filePath ?? join(homedir(), ".config", "opencode", "opencode-interactive-notifier.json")
  if (!path || !existsSync(path)) return {}
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Config
  } catch {
    return {}
  }
}

// V2 permission request shape (permission.asked event payload).
export type PermissionRequest = {
  id: string
  sessionID: string
  action?: string
  resources?: string[]
  save?: string[]
  metadata?: Record<string, unknown>
  source?: { type: "tool"; messageID: string; id: string }
  message?: string
}

export function permissionSummary(p: PermissionRequest): { title: string; text: string } {
  const lines: string[] = []
  if (p.action) lines.push(`Action: ${p.action}`)
  for (const resource of p.resources ?? []) lines.push(`Resource: ${resource}`)
  if (p.message) lines.push(`Message: ${p.message}`)
  const meta = p.metadata ?? {}
  for (const [key, value] of Object.entries(meta)) {
    if (["tool", "callID", "messageID", "sessionID", "command", "cmd", "pattern"].includes(key)) continue
    const shown = value && typeof value === "object" ? JSON.stringify(value) : String(value)
    lines.push(`${key}: ${shown}`)
  }
  if (!lines.length) lines.push(p.action || "Permission requested")
  return { title: "Permission requested", text: lines.join("\n") }
}

export type SuppressionInput = {
  focused: boolean
  activeTab: string | undefined
  root: string | undefined
  suppressWhenFocused: boolean
  /** Set false for startup events: never notify while focused, even from another tab. */
  applyTabException?: boolean
}

/**
 * True = hide the notification.
 * Notifications are hidden only while the terminal window is focused AND the
 * event belongs to the tab the user is currently looking at. An event from a
 * different tab (background work) still notifies.
 */
export function shouldSuppressEvent({ focused, activeTab, root, suppressWhenFocused, applyTabException }: SuppressionInput): boolean {
  if (suppressWhenFocused === false) return false
  if (!focused) return false
  if (applyTabException === false) return true
  if (activeTab !== undefined && root !== undefined && activeTab !== root) return false
  return true
}

// ------------------------------------------------------------------ forms

export type FormField = {
  key: string
  type: string
  title?: string
  description?: string
  options?: Array<{ value: string; label: string; description?: string }>
  custom?: boolean
}

export type FormInfo = {
  id: string
  sessionID: string
  title?: string
  metadata?: Record<string, unknown>
  fields: FormField[]
}

export function isQuestionForm(form: FormInfo): boolean {
  return form.metadata?.kind === "question"
}

export const CUSTOM_ANSWER_LABEL = "Type your own answer…"

export type FormPrompt = {
  key: string
  kind: "menu" | "checklist" | "inputbox"
  title: string
  question: string
  options: string[]
  custom: boolean
}

export function questionFormToPrompts(form: FormInfo): FormPrompt[] {
  return form.fields.map((field): FormPrompt => {
    const options = (field.options ?? []).map((option) => option.label)
    const question = field.description || field.title || ""
    if (field.type === "multiselect") {
      return { key: field.key, kind: "checklist", title: field.title || "Question", question, options, custom: false }
    }
    if (options.length) {
      return { key: field.key, kind: "menu", title: field.title || "Question", question, options, custom: field.custom !== false }
    }
    return { key: field.key, kind: "inputbox", title: field.title || "Question", question, options: [], custom: false }
  })
}

export function formPromptToKdialogArgs(prompt: FormPrompt): string[] {
  const title = "Question"
  if (prompt.kind === "checklist") {
    // --separate-output prints selected labels one per line, unquoted, so
    // multi-word options survive round-tripping.
    const args = ["--title", title, "--separate-output", "--checklist", prompt.question]
    for (const option of prompt.options) args.push(option, "off")
    return args
  }
  if (prompt.kind === "menu") {
    const args = ["--title", title, "--menu", prompt.question]
    for (const option of prompt.options) args.push(option, option)
    if (prompt.custom) args.push(CUSTOM_ANSWER_LABEL, CUSTOM_ANSWER_LABEL)
    return args
  }
  return ["--title", title, "--inputbox", prompt.question, ""]
}

export function parseKdialogChecklist(out: string): string[] {
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
}

/** Picked answers are parallel to form fields; multiselect fields collect arrays. */
export function answersToFormReply(fields: FormField[], picked: Array<string | string[]>): Record<string, string | string[]> {
  const reply: Record<string, string | string[]> = {}
  for (let index = 0; index < fields.length; index++) {
    reply[fields[index].key] = picked[index] ?? []
  }
  return reply
}

// ------------------------------------------------------------------ banners

export type BannerActionKind = "permission" | "jump" | "answer" | "passive"

export function bannerActions(config: Pick<Config, "notificationInteraction">, kind: BannerActionKind): string[] {
  if (kind === "permission") return ["once=Allow once", "always=Always allow", "reject=Reject"]
  if (kind === "jump") {
    return config.notificationInteraction === "buttons" ? ["jump=Jump to terminal"] : ["default=Jump to terminal"]
  }
  if (kind === "answer") {
    return config.notificationInteraction === "buttons" ? ["answer=Answer"] : ["default=Answer"]
  }
  return []
}

export function buildBannerArgs(input: {
  title: string
  text: string
  actions: string[]
  timeoutMs: number
  icon: string | undefined
}): string[] {
  const args = ["--app-name", "OpenCode", "-t", String(input.timeoutMs), "--hint", "int:transient:1"]
  // -p prints the daemon-assigned notification id as the first stdout line so a
  // pending banner can be closed remotely via CloseNotification.
  args.push("-p")
  if (input.icon) args.push("--icon", input.icon)
  for (const action of input.actions) args.push("-A", action)
  args.push(input.title, input.text)
  return args
}

// Every action key the plugin reacts to. `default` is the freedesktop body-
// click action in "body" mode; the others are labeled buttons.
export const BANNER_ACTIONS = new Set(["default", "jump", "answer", "once", "always", "reject"])

export type BannerOut = { id?: number; action?: string }

/**
 * Parses the accumulated stdout of a notify-send banner run. With `-p` the
 * first line is the numeric notification id; when the user activates an
 * action notify-send appends the action key, so the last line carries the
 * action when it is one of the keys the plugin reacts to. Also covers the
 * legacy shape without `-p` (a single action line).
 */
export function parseBannerOut(out: string | undefined): BannerOut {
  const lines = (out ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  if (!lines.length) return {}
  let id: number | undefined
  if (/^\d+$/.test(lines[0])) {
    id = Number(lines[0])
    lines.shift()
  }
  const last = lines.at(-1)
  return { id, action: last !== undefined && BANNER_ACTIONS.has(last) ? last : undefined }
}

export function projectName(directory: string | undefined): string {
  return basename(directory ?? "")
}

// Built-in `/btw` (opencode.btw) calls `client.session.generate` with this
// preamble. The side-question answer is transient, so no server event fires;
// the TUI plugin detects the call and notifies when its promise resolves.
export const BTW_PROMPT_MARKER = "The user is asking a quick side question about the conversation so far."

export function isBtwPrompt(prompt: unknown): boolean {
  return typeof prompt === "string" && prompt.includes(BTW_PROMPT_MARKER)
}

export type GenerateInput = { sessionID: string; prompt: string }
export type GenerateFn = (input: GenerateInput, ...rest: unknown[]) => Promise<{ text?: string }>

/**
 * Wraps a shared `session.generate` client call so a resolved `/btw` side
 * question can notify. Ordinary generate calls pass through unchanged, and a
 * rejected generate never notifies because no answer was produced.
 */
export function wrapBtwGenerate<T extends GenerateFn>(generate: T, onBtw: (sessionID: string) => void): T {
  const wrapped = async (input: GenerateInput, ...rest: unknown[]) => {
    const result = await generate(input, ...rest)
    if (isBtwPrompt(input?.prompt)) onBtw(input.sessionID)
    return result
  }
  return wrapped as T
}

export type EventKind = "permission" | "permission.kill" | "question" | "form.settled" | "started" | "completed" | "error" | "none"

/**
 * Maps an OpenCode event type to the notifier behavior it triggers.
 *
 * Only a genuine completion maps to "completed": `session.execution.succeeded`.
 * `session.execution.failed` maps to "error". `session.idle` and
 * `session.status` deliberately map to "none" — a session becomes idle waiting
 * for the next prompt after *every* answer, so treating idle as completion
 * would fire a "Completed" banner for nothing.
 */
export function classifyEvent(type: string): EventKind {
  switch (type) {
    case "permission.asked":
      return "permission"
    case "permission.replied":
      return "permission.kill"
    case "form.created":
      return "question"
    case "form.replied":
    case "form.cancelled":
      return "form.settled"
    case "session.created":
      return "started"
    case "session.execution.succeeded":
      return "completed"
    case "session.execution.failed":
    case "session.error":
      return "error"
    case "session.execution.interrupted":
    case "session.execution.started":
    case "session.idle":
    case "session.status":
      return "none"
    default:
      return "none"
  }
}

// ------------------------------------------------------------------ scoping
//
// The shared background service streams every session's events to every
// connected TUI over the same /api/event channel. Events therefore carry
// (or can be resolved to) a session that belongs to another project. Without a
// per-instance scope check, a TUI would show — and mislabel — every other
// project's progress. The helpers below implement that check.

/** Strips trailing slashes so `/a/b/` and `/a/b` compare equal. Root stays `/`. */
export function normalizeDirectory(dir: string | undefined): string | undefined {
  if (!dir) return undefined
  const trimmed = dir.replace(/\/+$/, "")
  return trimmed === "" ? "/" : trimmed
}

/**
 * Canonical directory for scope comparisons: resolves symlinks when the path
 * exists, then normalizes trailing slashes. Falls back to the normalized
 * input when the path does not exist (realpath throws).
 */
export function canonicalDirectory(dir: string | undefined): string | undefined {
  const normalized = normalizeDirectory(dir)
  if (!normalized) return undefined
  try {
    return normalizeDirectory(realpathSync(normalized))
  } catch {
    return normalized
  }
}

/** True when both arguments point at the same directory. */
export function sameDirectory(a: string | undefined, b: string | undefined): boolean {
  const ca = canonicalDirectory(a)
  const cb = canonicalDirectory(b)
  if (!ca || !cb) return false
  return ca === cb
}

export type EventScopeInput = {
  /** Directory carried on the event, when present. */
  eventDirectory: string | undefined
  /** Canonical directory this TUI runs in (the owning project). */
  ownDirectory: string | undefined
  /** Resolves a session id to its directory, when the session API provides it. */
  sessionDirectory: (sessionID: string) => string | undefined
  /** Root session owning the event; scope is decided at root granularity. */
  rootSessionID: string
  /** Sessions this TUI can see, used when neither the event nor the session APIs expose a directory. */
  knownSessionIDs?: ReadonlySet<string>
}

/**
 * True when the event belongs to a different project than the TUI this plugin
 * runs in. Resolution order:
 *   1. the event's own directory, when present,
 *   2. the root session's directory from the session API,
 *   3. membership in `knownSessionIDs` (a set of this TUI's own sessions).
 * When nothing at all is known the event is kept (permissive), so a session
 * API that lacks directory info cannot silently silence real notifications.
 */
export function isForeignEvent(input: EventScopeInput): boolean {
  const { eventDirectory, ownDirectory, sessionDirectory, rootSessionID, knownSessionIDs } = input
  if (ownDirectory) {
    if (eventDirectory) return !sameDirectory(eventDirectory, ownDirectory)
    const rootDir = sessionDirectory(rootSessionID)
    if (rootDir) return !sameDirectory(rootDir, ownDirectory)
  }
  if (knownSessionIDs !== undefined) return !knownSessionIDs.has(rootSessionID)
  return false
}