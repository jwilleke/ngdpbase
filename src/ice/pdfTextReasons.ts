/**
 * What the PDF reader's two ends say when a limit stops it (#2773): the site's
 * thread and the reader's own process both stop a read, and the reason is the
 * same either way, because the site tells a timeout from a memory kill by it.
 * Imports nothing, so the reader's process starts with only what it needs.
 */

/** The time allowed, in milliseconds. */
export const tookTooLong = (limits: { timeoutMs: number }): string => `reading it took longer than the ${limits.timeoutMs} ms allowed`;

/** The resident memory allowed, in MB. */
export const usedTooMuchMemory = (limits: { maxMemoryMb: number }): string => `reading it used more memory than the ${limits.maxMemoryMb} MB allowed`;
