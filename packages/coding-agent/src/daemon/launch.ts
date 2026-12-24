/**
 * Records in the runtime dir that keep clients from launching redundant
 * daemons: the handover record of a daemon re-exec'ing in place, and the
 * launch claim that admits one client's spawn at a time.
 */
import * as fs from "node:fs/promises";
import { errorMessage, type FileLockHandle, isEnoent, isRecord, logger, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { isSameProcess, processStartTime } from "./children";
import { daemonHandoverPath, daemonLaunchClaimPath } from "./paths";

/** Attempts at the launch-claim lock, {@link CLAIM_LOCK_RETRY_MS} apart, before deferring to its holder. */
const CLAIM_LOCK_ATTEMPTS = 25;
const CLAIM_LOCK_RETRY_MS = 20;

/** A handover record older than this is stale even when its pid is alive. */
const HANDOVER_MAX_AGE_MS = 60_000;

export interface Handover {
	pid: number;
	startedAt?: number;
	at: number;
}

async function readHandover(): Promise<Handover | undefined> {
	try {
		const value: unknown = await Bun.file(daemonHandoverPath()).json();
		if (!isRecord(value) || typeof value.pid !== "number" || typeof value.at !== "number") return undefined;
		return {
			pid: value.pid,
			startedAt: typeof value.startedAt === "number" ? value.startedAt : undefined,
			at: value.at,
		};
	} catch (error) {
		if (!isEnoent(error)) logger.debug("Unreadable daemon handover record", { error: errorMessage(error) });
		return undefined;
	}
}

/** The handover record of a daemon still re-exec'ing in place: fresh, and its process is alive. */
export async function liveHandover(): Promise<Handover | undefined> {
	const handover = await readHandover();
	if (!handover || Date.now() - handover.at >= HANDOVER_MAX_AGE_MS) return undefined;
	return isSameProcess(handover.pid, handover.startedAt) ? handover : undefined;
}

/** Name the daemon just launched under this client's claim, so the claim holds while that daemon starts. */
export async function noteLaunchedDaemon(pid: number): Promise<void> {
	try {
		await fs.writeFile(daemonLaunchClaimPath(), JSON.stringify({ pid, startedAt: processStartTime(pid) }), {
			mode: 0o600,
		});
	} catch (error) {
		// The claim then holds for its base time only: coordination must never block recovery.
		logger.debug("Could not name the launched daemon in the launch claim", { error: errorMessage(error) });
	}
}

/** Whether the daemon the launch claim names is still alive. */
async function launchedDaemonAlive(): Promise<boolean> {
	let value: unknown;
	try {
		value = await Bun.file(daemonLaunchClaimPath()).json();
	} catch {
		// Empty until the launcher names its daemon.
		return false;
	}
	if (!isRecord(value) || typeof value.pid !== "number") return false;
	return isSameProcess(value.pid, typeof value.startedAt === "number" ? value.startedAt : undefined);
}

/**
 * Claim the right to launch the daemon for `holdMs`, or for `startMs` while the
 * daemon launched under the claim ({@link noteLaunchedDaemon}) is alive. Every
 * spawning client shares the claim, so a daemon exit or a cold start launches
 * one candidate rather than one per attached client, and a candidate that hangs
 * is not joined by more. A claim past its hold is stale: its launch failed,
 * lost the lock or never answered, and the next caller takes over.
 */
export async function claimDaemonLaunch(holdMs: number, startMs = holdMs): Promise<boolean> {
	const file = daemonLaunchClaimPath();
	// The check and the takeover run under one OS-backed lock (released if this process dies),
	// so of the callers that see the same stale claim exactly one replaces it.
	let lock: FileLockHandle | null = null;
	try {
		// About half a second: holders keep the lock for one stat and one write.
		for (let attempt = 0; attempt < CLAIM_LOCK_ATTEMPTS; attempt++) {
			lock = tryAcquireFileLock(file);
			if (lock) break;
			await Bun.sleep(CLAIM_LOCK_RETRY_MS);
		}
	} catch (error) {
		// The lock itself is unusable (not merely held): coordination must never block recovery.
		logger.debug("Could not take the daemon launch claim lock", { error: errorMessage(error) });
		return true;
	}
	// Still held after the wait: another client is claiming, so this one does not launch now;
	// the caller retries its dial and rechecks on the next launch window.
	if (!lock) return false;
	try {
		let age: number | undefined;
		try {
			age = Date.now() - (await fs.stat(file)).mtimeMs;
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		// The mtime may run a fraction of a millisecond ahead of `Date.now()`; a claim
		// further in the future than `holdMs` (the clock stepped back) is stale as well.
		if (age !== undefined) {
			const distance = Math.abs(age);
			if (distance < holdMs || (distance < startMs && (await launchedDaemonAlive()))) return false;
		}
		await fs.writeFile(file, "", { mode: 0o600 });
		return true;
	} catch (error) {
		// Without a claim this caller still launches: coordination must never block recovery.
		logger.debug("Could not take the daemon launch claim", { error: errorMessage(error) });
		return true;
	} finally {
		lock.release();
	}
}
