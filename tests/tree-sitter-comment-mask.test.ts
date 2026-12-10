import { describe, expect, it } from 'vitest';
import { maskComments } from '../src/utils/tree-sitter';

/**
 * YAML 1.2.2 treats `#` as a comment only at the start of a line or after white space.
 * Inside a plain scalar such as `setting: config#WIDGET_RETRY_LIMIT` the `#` belongs to
 * the value, so masking must not erase it.
 */
describe('YAML comment masking', () => {
  it('keeps a hash inside a plain scalar', async () => {
    await expect(maskComments('setting: config#WIDGET_RETRY_LIMIT\n', 'yaml')).resolves.toBe(
      'setting: config#WIDGET_RETRY_LIMIT\n'
    );
  });

  it('keeps a hash inside an unquoted URL fragment', async () => {
    await expect(maskComments('url: http://x/#anchor\n', 'yaml')).resolves.toBe(
      'url: http://x/#anchor\n'
    );
  });

  it('still masks a comment separated from the value by a space', async () => {
    const masked = await maskComments('key: value # real comment\n', 'yaml');
    expect(masked).toBe('key: value               \n');
    expect(masked).not.toContain('real comment');
  });

  it('still masks a comment separated from the value by a tab', async () => {
    const masked = await maskComments('key:\tvalue\t# real comment\n', 'yaml');
    expect(masked).not.toContain('real comment');
  });

  it('still masks a full-line comment', async () => {
    const masked = await maskComments('# comment\nsetting: 1\n', 'yaml');
    expect(masked).toBe('         \nsetting: 1\n');
  });

  it('still masks an indented comment', async () => {
    const masked = await maskComments('steps:\n  # comment\n  - run: echo hi\n', 'yaml');
    expect(masked).not.toContain('comment');
    expect(masked).toContain('  - run: echo hi');
  });

  it('keeps offsets and line count unchanged', async () => {
    const source = 'setting: config#WIDGET_RETRY_LIMIT # real comment\nurl: http://x/#anchor\n';
    const masked = await maskComments(source, 'yaml');
    expect(masked).not.toBeNull();
    expect(masked!.length).toBe(source.length);
    expect(masked!.split('\n').length).toBe(source.split('\n').length);
    expect(masked!.split('\n')[0]).toBe('setting: config#WIDGET_RETRY_LIMIT               ');
    expect(masked!.split('\n')[1]).toBe('url: http://x/#anchor');
  });

  it('masks a full-line comment after a leading byte-order mark', async () => {
    const masked = await maskComments('\uFEFF# mentions WIDGET_RETRY_LIMIT\nkey: 1\n', 'yaml');
    expect(masked).not.toContain('WIDGET_RETRY_LIMIT');
    expect(masked!.length).toBe('\uFEFF# mentions WIDGET_RETRY_LIMIT\nkey: 1\n'.length);
    expect(masked).toContain('key: 1');
  });

  it('keeps a hash inside a quoted YAML value', async () => {
    const masked = await maskComments("limits:\n  - '# WIDGET_RETRY_LIMIT'\n", 'yaml');
    expect(masked).toContain("'# WIDGET_RETRY_LIMIT'");
  });

  it.each([
    'items: [config#keep, "value # WIDGET_RETRY_LIMIT"]\n',
    'items: [config#keep, "value\n  # WIDGET_RETRY_LIMIT"]\n',
    'items: [config#keep, {"a":"x # WIDGET_RETRY_LIMIT"}]\n',
    'obj: {"a":"x # WIDGET_RETRY_LIMIT"}\n',
    "obj: {'it''s':\"x # WIDGET_RETRY_LIMIT\"}\n"
  ])('keeps a quoted hash in a flow collection: %j', async (source) => {
    await expect(maskComments(source, 'yaml')).resolves.toBe(source);
  });

  it.each([
    'mode: throttling\nobj: {"a" :"value # WIDGET_RETRY_LIMIT"}\n',
    'obj: {\'a\'\t:"value # WIDGET_RETRY_LIMIT"}\n'
  ])(
    'keeps a quoted flow value after white space between a quoted key and its colon: %j',
    async (source) => {
      await expect(maskComments(source, 'yaml')).resolves.toBe(source);
    }
  );

  it('does not open a flow collection or string inside a block scalar body', async () => {
    const comment = '# WIDGET_RETRY_LIMIT';
    for (const prefix of [
      'mode: throttling\nnote: |-\n  [\nvalue: value#kept,"text ',
      'note: >\n  {\nvalue: value#kept,"text ',
      'note: |\n  "open\nvalue: x '
    ]) {
      await expect(maskComments(`${prefix}${comment}\n`, 'yaml')).resolves.toBe(
        `${prefix}${' '.repeat(comment.length)}\n`
      );
    }
    const crlf = 'note: |-\r\n  [\r\nvalue: value#kept,"text ';
    await expect(maskComments(`${crlf}${comment}\r\n`, 'yaml')).resolves.toBe(
      `${crlf}${' '.repeat(comment.length)}\r\n`
    );

    const nested = 'steps:\n  - run: |\n      echo hi\n    env: "x # WIDGET_RETRY_LIMIT"\n';
    await expect(maskComments(nested, 'yaml')).resolves.toBe(nested);
    await expect(maskComments(`note: | ${comment}\n  text\n`, 'yaml')).resolves.toBe(
      `note: | ${' '.repeat(comment.length)}\n  text\n`
    );
  });

  it.each([
    'items: &defaults ["value # WIDGET_RETRY_LIMIT"]\n',
    'items: !!seq ["value # WIDGET_RETRY_LIMIT"]\n',
    '- &a ["value # WIDGET_RETRY_LIMIT"]\n',
    'items: !!seq &a ["value # WIDGET_RETRY_LIMIT"]\n',
    'items: &a "value # WIDGET_RETRY_LIMIT"\n',
    'items: !!str "value # WIDGET_RETRY_LIMIT"\n',
    'items: [&a "value # WIDGET_RETRY_LIMIT"]\n',
    '\uFEFF[config, "value # WIDGET_RETRY_LIMIT"]\n',
    '\uFEFF{"a":"value # WIDGET_RETRY_LIMIT"}\n',
    '\uFEFF"value # WIDGET_RETRY_LIMIT"\n'
  ])('keeps a quoted hash after a node property or leading byte-order mark: %j', async (source) => {
    await expect(maskComments(source, 'yaml')).resolves.toBe(source);
  });

  it.each([
    "key: prefix:'text",
    "key: a,'b",
    'key: a["b',
    'key: a{"b',
    'items: [a\':"b',
    'items: a &b "c',
    'items: a!b "c',
    'items: *a "c'
  ])('masks a comment after a quote inside a plain value: %s', async (value) => {
    const comment = '# WIDGET_RETRY_LIMIT';
    await expect(maskComments(`${value} ${comment}\n`, 'yaml')).resolves.toBe(
      `${value} ${' '.repeat(comment.length)}\n`
    );
  });
});

describe('plaintext comment masking', () => {
  it.each([
    ['# WIDGET_RETRY_LIMIT was removed', '\n'],
    [' \t// WIDGET_RETRY_LIMIT was removed', '\r\n']
  ])('masks a whole comment line: %s', async (line, newline) => {
    const source = `${line}${newline}key = 1${newline}`;
    await expect(maskComments(source, 'plaintext')).resolves.toBe(
      `${' '.repeat(line.length)}${newline}key = 1${newline}`
    );
  });

  it.each([
    ['# WIDGET_RETRY_LIMIT was removed', '\n'],
    ['// WIDGET_RETRY_LIMIT was removed', '\n'],
    [' \t// WIDGET_RETRY_LIMIT was removed', '\r\n']
  ])('masks a whole comment line after a leading byte-order mark: %s', async (line, newline) => {
    const source = `\uFEFF${line}${newline}key = 1${newline}`;
    await expect(maskComments(source, 'plaintext')).resolves.toBe(
      `\uFEFF${' '.repeat(line.length)}${newline}key = 1${newline}`
    );
  });

  it.each([
    'key = WIDGET_RETRY_LIMIT\n',
    'key = WIDGET_RETRY_LIMIT # keep // keep\n',
    'key = 1\n\uFEFF# WIDGET_RETRY_LIMIT\n'
  ])('keeps plaintext content: %j', async (source) => {
    await expect(maskComments(source, 'plaintext')).resolves.toBe(source);
  });
});

/** The YAML white-space rule must not relax comment starts in other fallback languages. */
describe('non-YAML comment masking', () => {
  it.each([
    ['toml', 'value#fragment\n'],
    ['ruby', 'value#fragment\n'],
    ['shellscript', 'value#fragment\n'],
    ['powershell', 'value#fragment\n']
  ])('still starts a %s comment at any hash', async (language, source) => {
    const masked = await maskComments(source, language);
    expect(masked).toBe(`value${' '.repeat('#fragment'.length)}\n`);
  });
});

describe('YAML quote after a kept hash', () => {
  const leaking = [
    'pattern: prefix#["',
    'a#{"',
    'a#b,"',
    'a#b:"'
  ];
  for (const line of leaking) {
    it(`does not let a quote after a kept hash open a string: ${JSON.stringify(line)}`, async () => {
      const source = `${line}\n# WIDGET_RETRY_LIMIT\n`;
      const masked = await maskComments(source, 'yaml');
      expect(masked).not.toBeNull();
      expect(masked!.length).toBe(source.length);
      expect(masked).not.toContain('WIDGET_RETRY_LIMIT');
    });
  }
});
