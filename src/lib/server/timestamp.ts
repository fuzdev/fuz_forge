/**
 * The shape `to_iso8601_seconds` renders. Only the shape is checked, so an impossible date
 * matches.
 */
export const ISO8601_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * Render a `Date` as the wire timestamp for a stamp the server mints: second-precision UTC,
 * `YYYY-MM-DDTHH:MM:SSZ`. A stamp read from a row already has this shape.
 *
 * It truncates and never rounds, so an instant reads the same here, from Postgres
 * (`iso8601_timestamp_column`), and from the Rust `fuz_sys::rfc3339_now`.
 */
export const to_iso8601_seconds = (date: Date): string => `${date.toISOString().slice(0, 19)}Z`;
