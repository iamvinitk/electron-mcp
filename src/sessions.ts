/**
 * In-memory registry of every live debug session.
 *
 * Exported as module-level state because there is exactly one MCP
 * process, and the tools share this registry without ceremony.  If we
 * ever needed multiple servers in one process, this would become an
 * instance on the `McpServer` wrapper — but YAGNI for now.
 */

import { randomUUID } from "node:crypto"
import type CRI from "chrome-remote-interface"
import { createSessionBuffers } from "./logging.js"

type Client = CRI.Client
import type { Session, SessionOrigin, SessionStatus } from "./types.js"

const sessions = new Map<string, Session>()

export interface CreateSessionArgs {
    name?: string
    origin: SessionOrigin
    appPath?: string
    debugPort?: number
    inspectPort?: number
}

export function createSession(args: CreateSessionArgs): Session {
    // Short, readable, still unique.  `electron-<8hex>` sorts
    // lexicographically in list displays and doesn't bake in timing
    // info the way `Date.now()`-based ids do (which can collide
    // when two launches land in the same ms tick).
    const id = `electron-${randomUUID().slice(0, 8)}`
    const session: Session = {
        id,
        name: args.name ?? args.appPath ?? id,
        origin: args.origin,
        status: "starting",
        startedAt: Date.now(),
        appPath: args.appPath,
        debugPort: args.debugPort,
        inspectPort: args.inspectPort,
        buffers: createSessionBuffers(),
        rendererClients: new Map(),
        ipcLoggingTargets: new Set(),
    }
    sessions.set(id, session)
    return session
}

export function getSession(id: string): Session {
    const s = sessions.get(id)
    if (!s) {
        // Throw rather than return undefined — every tool will
        // either look the session up successfully or bail with this
        // error, so centralising the message makes "did I typo the
        // id?" diagnosable from the tool output.
        throw new Error(`Unknown session id: ${id}. Call list_apps to see active sessions.`)
    }
    return s
}

export function listSessions(): Session[] {
    return Array.from(sessions.values())
}

export function deleteSession(id: string): void {
    sessions.delete(id)
}

export function setSessionStatus(id: string, status: SessionStatus): void {
    const s = sessions.get(id)
    if (s) s.status = status
}

export function setMainClient(id: string, client: Client | undefined): void {
    const s = sessions.get(id)
    if (s) s.mainClient = client
}

export function getRendererClient(session: Session, targetId: string): Client | undefined {
    return session.rendererClients.get(targetId)
}

export function setRendererClient(session: Session, targetId: string, client: Client): void {
    session.rendererClients.set(targetId, client)
}

export function clearRendererClient(session: Session, targetId: string): void {
    const c = session.rendererClients.get(targetId)
    if (c) {
        // Best-effort close; ignore errors — the caller reset this
        // because the client was already broken.
        c.close().catch(() => {})
        session.rendererClients.delete(targetId)
    }
    session.ipcLoggingTargets.delete(targetId)
}

/**
 * Fully tear down a session: close every CDP client, kill the
 * spawned process if we own it, and drop it from the registry.
 *
 * Safe to call on an already-stopped session — each step is
 * individually idempotent.
 */
export async function closeSession(session: Session, killProcess: boolean): Promise<void> {
    // Close renderer CDP clients first so they stop observing
    // events before we tear down the process underneath them.
    for (const [, client] of session.rendererClients) {
        await client.close().catch(() => {})
    }
    session.rendererClients.clear()
    session.ipcLoggingTargets.clear()

    if (session.mainClient) {
        await session.mainClient.close().catch(() => {})
        session.mainClient = undefined
    }

    if (killProcess && session.process && session.origin === "launched") {
        try {
            session.process.kill()
        } catch {
            // Already dead — fine.
        }
    }

    session.status = session.origin === "launched" ? "stopped" : "detached"
}
