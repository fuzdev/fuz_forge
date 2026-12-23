import { assert, describe, test } from 'vitest';

import { parse_template_filenames } from '#lib/ui/AccountTokenTemplate.svelte';

describe('parse_template_filenames', () => {
	test.each([
		['blank is any file', '', '*'],
		['whitespace is any file', '  ', '*'],
		['a typed star is any file, as the placeholder says', '*', '*'],
		['a padded star is any file', ' * ', '*'],
		['a star with a trailing comma is any file', '*,', '*'],
		['only commas name nothing', ',', []],
		['a star beside a name is not any file', '*, a.tar.xz', ['*', 'a.tar.xz']],
		['names are trimmed, and empty ones dropped', 'a.tar.xz, b.tar.xz,', ['a.tar.xz', 'b.tar.xz']],
		['a star inside a name is part of the name', '*.tar.xz', ['*.tar.xz']]
	])('%s', (_title, raw, expected) => {
		assert.deepStrictEqual(parse_template_filenames(raw), expected);
	});
});
