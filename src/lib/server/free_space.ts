/**
 * The free-space check on a file-store upload that declares its size, which answers
 * `507 storage_full` when the upload would leave the volume short of its margin. The
 * margin keeps room for the database and the logs.
 *
 * @module
 */

import { statfs } from 'node:fs/promises';

/**
 * The bytes an unprivileged process can still write to the volume that holds `path`, or
 * `null` when that can't be read, as for a missing `path`.
 *
 * On `null` the caller goes ahead with the upload: a disk that is really full still
 * fails the write with `ENOSPC`. Twin of `free_space_bytes` in the Rust `fuz_sys`
 * crate.
 */
export const free_space_bytes = async (path: string): Promise<number | null> => {
	try {
		const stats = await statfs(path);
		const bsize = stats.bsize;
		// `bfree` would count the blocks reserved for root.
		const bavail = stats.bavail;
		if (!Number.isFinite(bsize) || !Number.isFinite(bavail)) return null;
		return bsize * bavail;
	} catch {
		// No `statfs` (older runtime), unprobeable path, permission error — fail
		// open. The ENOSPC backstop still catches a real disk-full.
		return null;
	}
};

/**
 * Whether `free` bytes hold an upload of `declared` and leave at least `margin`. Twin
 * of `has_sufficient_free_space` in `files/disk_budget.rs`.
 */
export const has_sufficient_free_space = (
	free: number,
	declared: number,
	margin: number
): boolean => free >= declared + margin;
