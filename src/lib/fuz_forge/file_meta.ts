/**
 * One stored file's metadata, as the file store serves it: the body of
 * `GET /api/fuz_forge/files/<filename>?meta`, and each element of `files` in the body
 * of `GET /api/fuz_forge/files`.
 *
 * An upload answers a different shape, with a `status` and no `uploaded_at`. The Rust
 * twin is `FileMetaOutput` in the `fuz_forge_wire` crate.
 */
export interface FileMetaOutput {
	filename: string;
	/** Bare hex, without the `blake3:` prefix. */
	blake3_hash: string;
	size_bytes: number;
	content_type: string;
	/** UTC ISO 8601 with second precision. An upload of identical bytes leaves it unchanged. */
	uploaded_at: string;
}
