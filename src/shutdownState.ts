import fs from "node:fs";

/**
 * What systemd-logind has scheduled, read from `/run/systemd/shutdown/scheduled`:
 *
 *     USEC=1759696200000000
 *     WARN_WALL=1
 *     MODE=poweroff
 *     WALL_MESSAGE=Maintenance
 *
 * The file exists for as long as a shutdown is scheduled and is removed when it is cancelled.
 */
export interface ShutdownState {
    /** When the shutdown happens. Null when the file names no usable time. */
    scheduledAt: Date | null;
    /** `poweroff`, `reboot`, `halt`, … Null means nothing is scheduled. */
    mode: string | null;
    wallMessage: string | null;
}

export const NOTHING_SCHEDULED: ShutdownState = { scheduledAt: null, mode: null, wallMessage: null };

const ESCAPES: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, s: 32 };

/**
 * Takes back the escaping logind writes the wall message with. Which characters it escapes
 * differs by version: systemd 257 writes `Back\x20at\x209`, systemd 252 leaves the blanks alone
 * but writes an umlaut as `\303\274`. Both are the bytes of UTF-8, so the text is put together
 * as bytes. A backslash that starts no escape stays what it is.
 */
export function unescapeWallMessage(value: string): string {
    const pieces: Buffer[] = [];
    let end = 0;
    for (const match of value.matchAll(/\\(?:x([0-9a-fA-F]{2})|([0-3][0-7]{2})|([abfnrtvs])|(["'\\]))/g)) {
        const [whole, hex, octal, letter, literal] = match;
        pieces.push(Buffer.from(value.slice(end, match.index), "utf8"));
        if (hex) pieces.push(Buffer.from([parseInt(hex, 16)]));
        else if (octal) pieces.push(Buffer.from([parseInt(octal, 8)]));
        else if (letter) pieces.push(Buffer.from([ESCAPES[letter]]));
        else pieces.push(Buffer.from(literal, "utf8"));
        end = match.index + whole.length;
    }
    pieces.push(Buffer.from(value.slice(end), "utf8"));
    return Buffer.concat(pieces).toString("utf8");
}

export function parseShutdownState(text: string): ShutdownState {
    const state: ShutdownState = { ...NOTHING_SCHEDULED };
    for (const line of text.split("\n")) {
        const at = line.indexOf("=");
        if (at < 0) continue;
        const key = line.slice(0, at).trim().toUpperCase();
        const value = line.slice(at + 1).trim();
        if (key === "USEC") {
            // Microseconds since the epoch.
            const date = new Date(Number(value) / 1000);
            state.scheduledAt = /^\d+$/.test(value) && !Number.isNaN(date.getTime()) ? date : null;
        } else if (key === "MODE") {
            state.mode = value || null;
        } else if (key === "WALL_MESSAGE") {
            state.wallMessage = unescapeWallMessage(value) || null;
        }
    }
    return state;
}

/** Reads the schedule. A file that is not there, or cannot be read, is no schedule. */
export function readShutdownState(file: string): ShutdownState {
    try {
        return parseShutdownState(fs.readFileSync(file, "utf8"));
    } catch {
        return { ...NOTHING_SCHEDULED };
    }
}

/** Whether two states are the same schedule: the same mode at the same time. */
export function sameSchedule(a: ShutdownState, b: ShutdownState): boolean {
    return a.mode === b.mode && (a.scheduledAt?.getTime() ?? null) === (b.scheduledAt?.getTime() ?? null);
}
