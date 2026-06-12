/**
 * Chrome DevTools Protocol helpers.  One layer above
 * `chrome-remote-interface` that:
 *
 *   1. lists CDP targets over the HTTP `/json/list` endpoint the
 *      Electron renderers expose on `--remote-debugging-port=<N>`;
 *   2. manages a per-target CDP client cache on the session;
 *   3. wires up Network / Console / Page event subscribers that feed
 *      the session's ring buffers;
 *   4. injects a `window.electronAPI` proxy into renderers so every
 *      IPC call gets logged (whether or not our MCP initiated it),
 *      and re-injects it after every navigation because
 *      `Page.frameNavigated` tears down the renderer JS context.
 *
 * Why `chrome-remote-interface` and not playwright?  An Electron app
 * isn't a standard Chromium target (it owns its own renderer
 * processes), and we want a minimal dependency surface — CRI is one
 * library that speaks raw CDP without dragging in a browser
 * automation framework we don't need for the debug use case.
 */

import CRI from "chrome-remote-interface"

// The `Client` type lives inside the CDP namespace exported by
// `chrome-remote-interface`; aliasing it once here keeps the rest
// of the module readable.
type Client = CRI.Client
import type {
    CdpTarget,
    ConsoleMessage,
    NetworkEvent,
    Session,
} from "./types.js"
import { clearRendererClient, getRendererClient, setRendererClient } from "./sessions.js"

/**
 * Hit the CDP HTTP endpoint at `/json/list` to enumerate live
 * targets.  This is the same lookup `chrome://inspect` does under
 * the hood.  Returns all targets; callers filter by `type` if they
 * only care about pages.
 */
export async function listTargets(port: number): Promise<CdpTarget[]> {
    // Use the http module through fetch (Node 18+) — CRI also
    // exposes `CDP.List()` but its surface area is bigger than we
    // need, and `fetch` keeps this module free of the `any` casts
    // the CRI type defs force.
    const res = await fetch(`http://127.0.0.1:${port}/json/list`)
    if (!res.ok) {
        throw new Error(`CDP target list failed: ${res.status} ${res.statusText}`)
    }
    const raw = (await res.json()) as CdpTarget[]
    return raw
}

/**
 * Node inspector exposes its target list at the same path as the
 * regular CDP endpoint, but each entry has a `webSocketDebuggerUrl`
 * like `ws://127.0.0.1:9229/<uuid>` instead of the normal
 * `/devtools/page/<id>` path.  `chrome-remote-interface` handles
 * both shapes once you pass the explicit target URL.
 */
export async function listInspectorTargets(port: number): Promise<CdpTarget[]> {
    return listTargets(port)
}

/**
 * Open (or reuse) a CDP client bound to `targetId` on the session's
 * renderer debug port.  First-time open also arms the per-target
 * event subscribers: console, network, page lifecycle, crash
 * detection.
 */
export async function openRendererClient(session: Session, targetId: string): Promise<Client> {
    if (!session.debugPort) {
        throw new Error(
            `Session ${session.id} has no renderer debug port.  ` +
            "Launch with `debugPort` set, or attach via `attach_app` with a debug port.",
        )
    }

    const cached = getRendererClient(session, targetId)
    if (cached) return cached

    const client = await CRI({ target: targetId, port: session.debugPort } as {
        target: string
        port: number
    })

    setRendererClient(session, targetId, client)

    // Arm event streams into the ring buffers.  Each `.on()` here
    // mirrors a CDP domain we've enabled below.
    installRendererSubscribers(session, targetId, client)

    // Enabling the domains returns promises we don't need to block
    // on individually — they all succeed or throw together.
    await Promise.all([
        client.Page.enable(),
        client.Runtime.enable(),
        client.Network.enable({ maxTotalBufferSize: 10 * 1024 * 1024 }),
        client.Log.enable().catch(() => {}), // some Electron versions omit Log
    ])

    // Teardown wiring: if the target crashes or closes itself, drop
    // the cached client so the next request re-establishes.
    client.on("disconnect", () => {
        clearRendererClient(session, targetId)
    })

    return client
}

/**
 * Subscribe to the CDP event streams we care about and push each
 * event into the session's ring buffers.
 *
 * Each handler does minimal work — we resist the temptation to
 * compute derived data here (e.g. full network timing) because a
 * high-frequency event (a render loop, a streaming fetch) can
 * easily saturate the buffer if the per-event cost grows.
 */
function installRendererSubscribers(session: Session, targetId: string, client: Client): void {
    // Console: every `console.log` / `console.warn` / `console.error`
    // in the renderer lands here.  Also captures React dev-mode
    // warnings and unhandled promise rejections that make it to the
    // console.
    client.Runtime.on("consoleAPICalled", (params) => {
        const text = (params.args ?? [])
            .map((a) => {
                if (typeof a.value === "string") return a.value
                if (a.value !== undefined) {
                    try {
                        return JSON.stringify(a.value)
                    } catch {
                        return String(a.value)
                    }
                }
                return a.description ?? a.type ?? ""
            })
            .join(" ")
        const msg: ConsoleMessage = {
            ts: Date.now(),
            level: params.type ?? "log",
            text,
            targetId,
            stackTrace: params.stackTrace,
        }
        session.buffers.console.push(msg)
    })

    // Exceptions thrown outside `console.*` (unhandled errors in
    // event handlers, promise rejections without `.catch()`): surface
    // them as `error`-level console messages so a single
    // `get_console_messages` call sees both flavours.
    client.Runtime.on("exceptionThrown", (params) => {
        const ex = params.exceptionDetails
        const text = ex.exception?.description
            ?? ex.exception?.value
            ?? ex.text
            ?? "Unknown exception"
        session.buffers.console.push({
            ts: Date.now(),
            level: "error",
            text: String(text),
            targetId,
            url: ex.url,
            lineNumber: ex.lineNumber,
            columnNumber: ex.columnNumber,
            stackTrace: ex.stackTrace,
        })
    })

    // Network.  We track request/response/finished separately so
    // callers can see in-flight calls (request without response) and
    // completed timings independently.  `Network.loadingFailed`
    // populates `errorText` — this is the CORS / connection-refused
    // path, useful when a backend API is down.
    client.Network.on("requestWillBeSent", (params) => {
        const ev: NetworkEvent = {
            ts: Date.now(),
            targetId,
            requestId: params.requestId,
            kind: "request",
            url: params.request.url,
            method: params.request.method,
            resourceType: params.type,
        }
        session.buffers.network.push(ev)
    })
    client.Network.on("responseReceived", (params) => {
        const ev: NetworkEvent = {
            ts: Date.now(),
            targetId,
            requestId: params.requestId,
            kind: "response",
            url: params.response.url,
            status: params.response.status,
            statusText: params.response.statusText,
            mimeType: params.response.mimeType,
            resourceType: params.type,
        }
        session.buffers.network.push(ev)
    })
    client.Network.on("loadingFinished", (params) => {
        const ev: NetworkEvent = {
            ts: Date.now(),
            targetId,
            requestId: params.requestId,
            kind: "finished",
            url: "", // request URL was captured on `requestWillBeSent`
            encodedDataLength: params.encodedDataLength,
        }
        session.buffers.network.push(ev)
    })
    client.Network.on("loadingFailed", (params) => {
        const ev: NetworkEvent = {
            ts: Date.now(),
            targetId,
            requestId: params.requestId,
            kind: "failed",
            url: "",
            resourceType: params.type,
            errorText: params.errorText,
        }
        session.buffers.network.push(ev)
    })

    // Page lifecycle — when the renderer navigates, any injected
    // helpers (our IPC proxy) get torn down along with the rest of
    // the JS realm.  Re-inject after the new context is ready.
    client.Page.on("frameNavigated", (params) => {
        if (params.frame.parentId) return // sub-frame, ignore
        if (session.ipcLoggingTargets.has(targetId)) {
            // Fire-and-forget: a re-injection failure means the next
            // eval in the new context will reinstall it anyway.
            void installIpcLogger(session, targetId).catch(() => {})
        }
    })
}

/**
 * Ensure the main-process (Node inspector) CDP client is connected.
 * Returns the cached one if already open.  Unlike renderer clients
 * we store exactly one main client per session because the main
 * process is singular.
 */
export async function openMainClient(session: Session): Promise<Client> {
    if (session.mainClient) return session.mainClient

    if (!session.inspectPort) {
        throw new Error(
            `Session ${session.id} has no Node inspector port.  ` +
            "Re-launch with `inspectPort` set, or the main process wasn't started with --inspect.",
        )
    }

    // `/json/list` on the inspector port typically shows a single
    // target representing the main process.  Attach to the first
    // one that has a WebSocket debugger URL.
    const targets = await listInspectorTargets(session.inspectPort)
    const main = targets.find((t) => t.webSocketDebuggerUrl)
    if (!main) {
        throw new Error(
            `No Node inspector target found on port ${session.inspectPort}.  ` +
            "Is the main process actually debuggable?",
        )
    }
    const client = await CRI({ target: main.id, port: session.inspectPort } as {
        target: string
        port: number
    })
    session.mainClient = client

    await client.Runtime.enable().catch(() => {})

    client.on("disconnect", () => {
        session.mainClient = undefined
    })

    return client
}

/**
 * Evaluate a JS expression in a renderer target and return the
 * result via `Runtime.evaluate`.  Uses `returnByValue: true` so
 * complex objects round-trip as JSON-friendly payloads the MCP
 * caller can consume.
 *
 * Throws on CDP-reported exceptions — the raised error includes the
 * renderer-side stack trace description so the agent can tell an
 * undefined-reference bug from a real functional issue.
 */
export async function evaluateInRenderer(
    session: Session,
    targetId: string,
    expression: string,
    options: { awaitPromise?: boolean; returnByValue?: boolean } = {},
): Promise<unknown> {
    const client = await openRendererClient(session, targetId)
    const result = await client.Runtime.evaluate({
        expression,
        awaitPromise: options.awaitPromise ?? true,
        returnByValue: options.returnByValue ?? true,
        // `userGesture` pretends the expression came from a real
        // user gesture so click-dispatch works without hitting the
        // `user activation` restriction in modern Chromium.
        userGesture: true,
    })
    if (result.exceptionDetails) {
        const ex = result.exceptionDetails
        throw new Error(
            ex.exception?.description
                ?? ex.exception?.value
                ?? ex.text
                ?? "Evaluate failed without an exception description",
        )
    }
    return result.result?.value
}

/**
 * Evaluate a JS expression in the main process via the Node
 * inspector.  Same shape as the renderer version but uses the main
 * client.
 *
 * Typical uses: `app.getPath('userData')`, `app.isPackaged`,
 * `process.resourcesPath`.
 */
export async function evaluateInMain(
    session: Session,
    expression: string,
    options: { awaitPromise?: boolean; returnByValue?: boolean } = {},
): Promise<unknown> {
    const client = await openMainClient(session)
    const result = await client.Runtime.evaluate({
        expression,
        awaitPromise: options.awaitPromise ?? true,
        returnByValue: options.returnByValue ?? true,
    })
    if (result.exceptionDetails) {
        const ex = result.exceptionDetails
        throw new Error(
            ex.exception?.description
                ?? ex.exception?.value
                ?? ex.text
                ?? "Main-process evaluate failed without an exception description",
        )
    }
    return result.result?.value
}

/**
 * Inject a renderer-side proxy over `window.electronAPI` so every
 * IPC call the renderer makes flows into our ring buffer.
 *
 * The injected code is idempotent — if a previous injection already
 * set `window.__electronMcp.installed`, we leave it in place and
 * just drain whatever's already accumulated.  Re-running the same
 * eval is safe after every `Page.frameNavigated`.
 */
export async function installIpcLogger(session: Session, targetId: string): Promise<void> {
    const client = await openRendererClient(session, targetId)

    // The install snippet wraps `window.electronAPI` with a Proxy.
    // Each intercepted method pushes an entry onto
    // `window.__electronMcp.events`; `drainIpcEvents` pulls those out
    // on demand so we don't hit the CDP wire on every IPC call.
    const install = `
(() => {
  if (typeof window === 'undefined') return { installed: false, reason: 'no-window' };
  if (!window.electronAPI) return { installed: false, reason: 'no-electronAPI' };
  const mcp = window.__electronMcp = window.__electronMcp || { events: [], installed: false };
  if (mcp.installed) return { installed: true, existing: true };

  const original = window.electronAPI;
  const wrap = (name, fn) => (...args) => {
    const start = Date.now();
    const record = { ts: start, method: name, args, durationMs: 0 };
    let p;
    try { p = fn.apply(original, args); }
    catch (e) {
      record.error = (e && e.message) ? e.message : String(e);
      record.durationMs = Date.now() - start;
      mcp.events.push(record);
      throw e;
    }
    if (p && typeof p.then === 'function') {
      return p.then(
        (result) => {
          record.durationMs = Date.now() - start;
          try { record.result = JSON.parse(JSON.stringify(result)); }
          catch { record.result = String(result); }
          mcp.events.push(record);
          return result;
        },
        (err) => {
          record.durationMs = Date.now() - start;
          record.error = (err && err.message) ? err.message : String(err);
          mcp.events.push(record);
          throw err;
        }
      );
    }
    record.durationMs = Date.now() - start;
    try { record.result = JSON.parse(JSON.stringify(p)); }
    catch { record.result = String(p); }
    mcp.events.push(record);
    return p;
  };

  const proxied = new Proxy(original, {
    get(t, k) {
      const v = t[k];
      return typeof v === 'function' ? wrap(String(k), v) : v;
    }
  });
  Object.defineProperty(window, 'electronAPI', { value: proxied, writable: true, configurable: true });
  mcp.installed = true;
  return { installed: true, existing: false };
})()
`.trim()

    const result = await client.Runtime.evaluate({
        expression: install,
        returnByValue: true,
        awaitPromise: false,
    })
    const outcome = (result.result?.value as { installed?: boolean }) ?? {}
    if (outcome.installed) {
        session.ipcLoggingTargets.add(targetId)
    }
}

/**
 * Drain pending IPC events buffered in the renderer into the
 * session's ring buffer.  Called from both the `get_ipc_log` tool
 * and the navigation re-inject path.
 */
export async function drainIpcEvents(session: Session, targetId: string): Promise<void> {
    const client = await openRendererClient(session, targetId)
    const expr = `
(() => {
  const mcp = window.__electronMcp;
  if (!mcp || !Array.isArray(mcp.events)) return [];
  const out = mcp.events.splice(0);
  return out;
})()
`.trim()
    const res = await client.Runtime.evaluate({
        expression: expr,
        returnByValue: true,
        awaitPromise: false,
    })
    const events = (res.result?.value as Array<{
        ts: number
        method: string
        args: unknown[]
        result?: unknown
        error?: string
        durationMs: number
    }>) ?? []
    for (const ev of events) {
        session.buffers.ipc.push({ ...ev, targetId })
    }
}
