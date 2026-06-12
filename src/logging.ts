/**
 * Bounded ring buffers for the various log streams we capture off an
 * Electron session.  Ring buffers (vs. unbounded arrays) keep memory
 * usage constant even for long-running debug sessions — every Electron
 * app we care about will outlive a single MCP tool call by hours.
 *
 * Four streams live side-by-side on each session:
 *
 *   - `main`    — stdout / stderr from the spawned `electron` (or
 *                 `electron-forge start`) process.  Also catches any
 *                 backend/proxy lines the main process emits when the
 *                 app is running packaged.
 *   - `console` — renderer `console.*` calls, via CDP
 *                 `Runtime.consoleAPICalled`.
 *   - `network` — renderer fetch/XHR, via CDP `Network.*` events.
 *                 Static assets (document/stylesheet/image/font/media)
 *                 are filtered out by default so the buffer stays
 *                 focused on API and IPC-shaped calls.
 *   - `ipc`     — our injected `window.electronAPI` proxy.  Captures
 *                 every IPC call issued by the renderer, whether the
 *                 agent or a user interaction triggered it.
 */

import type { ConsoleMessage, IpcEvent, MainLogEntry, NetworkEvent } from "./types.js"

export class RingBuffer<T> {
    private items: T[] = []
    private readonly capacity: number

    constructor(capacity: number) {
        // `capacity` controls the hard upper bound.  Each session
        // allocates four of these, so this is the single knob to tune
        // memory pressure when debugging huge log runs.
        this.capacity = Math.max(1, Math.floor(capacity))
    }

    push(item: T): void {
        this.items.push(item)
        if (this.items.length > this.capacity) {
            // Drop from the head — newest entries are the most useful
            // for a debug loop.
            this.items.splice(0, this.items.length - this.capacity)
        }
    }

    /**
     * Snapshot the buffer; callers may filter/slice without mutating
     * the underlying storage.
     */
    snapshot(): T[] {
        return this.items.slice()
    }

    /**
     * Return every item with a timestamp strictly after `sinceMs`.
     * The per-item timestamp field is callback-provided so this stays
     * generic across the four log shapes.
     */
    since(sinceMs: number, getTs: (item: T) => number): T[] {
        return this.items.filter((i) => getTs(i) > sinceMs)
    }

    clear(): void {
        this.items.length = 0
    }

    get size(): number {
        return this.items.length
    }
}

export interface SessionBuffers {
    main: RingBuffer<MainLogEntry>
    console: RingBuffer<ConsoleMessage>
    network: RingBuffer<NetworkEvent>
    ipc: RingBuffer<IpcEvent>
}

/**
 * Bounds chosen empirically: main stdout rarely emits >1k lines in a
 * dev session, renderer console can spam in render loops, network
 * hits a few hundred requests for a full page load, and IPC is
 * typically quiet (a dozen calls per user action).  If a single
 * panel floods one of these, the bound keeps overall memory use
 * roughly proportional to session count rather than uptime.
 */
export function createSessionBuffers(): SessionBuffers {
    return {
        main: new RingBuffer<MainLogEntry>(5_000),
        console: new RingBuffer<ConsoleMessage>(5_000),
        network: new RingBuffer<NetworkEvent>(2_000),
        ipc: new RingBuffer<IpcEvent>(2_000),
    }
}
