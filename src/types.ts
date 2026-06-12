/**
 * Shape of everything we ferry between MCP tools and the CDP layer.
 *
 * Kept deliberately simple — the types that touch MCP clients over
 * the wire need to JSON-serialize cleanly, so no classes, no Dates
 * (use epoch milliseconds), no Buffers (base64 strings instead).
 */

import type { ChildProcess } from "node:child_process"
import type CRI from "chrome-remote-interface"
import type { SessionBuffers } from "./logging.js"

type Client = CRI.Client

export type SessionStatus = "starting" | "running" | "stopped" | "crashed" | "attached" | "detached"

/**
 * How the session was created.  Matters because we have to tear down
 * a self-spawned process but must NOT kill one the user attached to.
 */
export type SessionOrigin = "launched" | "attached"

/**
 * A CDP target — a thin copy of the JSON returned by the CDP HTTP
 * endpoint at `http://localhost:<debugPort>/json/list`.
 *
 * Electron exposes one target per `BrowserWindow` (type `"page"`)
 * plus a `"webview"` per `<webview>` tag (rare in practice; kept for
 * completeness so we don't filter them out).  `"service_worker"` and
 * `"shared_worker"` targets are omitted from `list_windows` for noise
 * reasons but surfaced as-is when the caller asks for the raw list.
 */
export interface CdpTarget {
    id: string
    type: string
    title: string
    url: string
    webSocketDebuggerUrl?: string
    devtoolsFrontendUrl?: string
    attached?: boolean
}

export interface MainLogEntry {
    ts: number
    stream: "stdout" | "stderr"
    text: string
}

export interface ConsoleMessage {
    ts: number
    level: string
    text: string
    targetId: string
    url?: string
    lineNumber?: number
    columnNumber?: number
    stackTrace?: unknown
}

export interface NetworkEvent {
    ts: number
    targetId: string
    requestId: string
    kind: "request" | "response" | "failed" | "finished"
    url: string
    method?: string
    status?: number
    statusText?: string
    mimeType?: string
    resourceType?: string
    // Only populated on "finished" — sum of headers + body payload
    // CDP reported in `Network.loadingFinished.encodedDataLength`.
    encodedDataLength?: number
    errorText?: string
    durationMs?: number
}

export interface IpcEvent {
    ts: number
    targetId: string
    method: string
    args: unknown[]
    result?: unknown
    error?: string
    durationMs: number
}

export interface Session {
    id: string
    /** Display-only name — derived from the app path or the user's label. */
    name: string
    origin: SessionOrigin
    status: SessionStatus
    startedAt: number
    appPath?: string
    /** CDP port for renderers (`--remote-debugging-port`). */
    debugPort?: number
    /** Node inspector port for the main process (`--inspect`). */
    inspectPort?: number
    /** `undefined` when we attached instead of launching. */
    process?: ChildProcess
    processPid?: number
    buffers: SessionBuffers
    /**
     * Per-target CDP connections.  Lazily established on first use
     * and cached; re-opened after a target crash (the `inspector` /
     * `Target.targetDestroyed` path) — see `cdp.ts`.
     */
    rendererClients: Map<string, Client>
    /** Main-process (Node inspector) client.  One per session. */
    mainClient?: Client
    /**
     * Set of targets where we've successfully injected the IPC
     * logging proxy.  Re-injection on `Page.frameNavigated` happens
     * from inside the CDP client module.
     */
    ipcLoggingTargets: Set<string>
    /**
     * Exit info populated after the spawned process dies.  `null`
     * while still alive.
     */
    exit?: { code: number | null; signal: NodeJS.Signals | null; at: number }
}
