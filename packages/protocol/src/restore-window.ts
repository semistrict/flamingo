/**
 * How far back a database can be rolled back to a checkpoint: 30 days. (On Cloudflare the platform
 * keeps 30 days of point-in-time history of every SQLite-backed Durable Object, so a checkpoint's
 * bookmark can be restored for 30 days after it was taken.) Older checkpoints are refused, in every
 * runtime, local development's snapshot fallback included.
 *
 * Everything that must outlive a restorable checkpoint derives from this one value: an orphaned
 * file's object and row are kept this long after its last reference went (a rollback restores the
 * reference, and object storage is not rolled back), and keys a database moved away from must stay
 * usable this long.
 */
export const RESTORE_WINDOW_DAYS = 30;

export const RESTORE_WINDOW_MS = RESTORE_WINDOW_DAYS * 24 * 60 * 60_000;
