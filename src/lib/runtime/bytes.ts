/**
 * Joins `chunks` in order into a new array. A chunk that views part of a larger buffer adds
 * only its own bytes.
 */
export const concat_uint8 = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
	let total = 0;
	for (const chunk of chunks) total += chunk.length;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
};
