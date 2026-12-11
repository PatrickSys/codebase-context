import { describe, expect, it } from 'vitest';
import { maskComments } from '../src/utils/tree-sitter';

/** The source with the single occurrence of `comment` blanked to spaces, or unchanged. */
function blanked(source: string, comment: string | null): string {
  if (comment === null) return source;
  expect(source.split(comment)).toHaveLength(2);
  return source.replace(comment, ' '.repeat(comment.length));
}
const RETRY_COMMENT = '# WIDGET_RETRY_LIMIT';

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

  it('masks the comment after a folded-header lookalike in a CRLF plain scalar', async () => {
    const source = 'note: first\r\n  >+\r\n  # WIDGET_RETRY_LIMIT\r\nnext: 1\r\n';
    expect(await maskComments(source, 'yaml')).toBe(blanked(source, RETRY_COMMENT));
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
    [
      'a literal body with a quoted hash',
      'mode: throttling\nnote: |\n  "value # WIDGET_RETRY_LIMIT"\n',
      null
    ],
    [
      'a folded body with a plain hash',
      'mode: throttling\nnote: >\n  value # WIDGET_RETRY_LIMIT\n',
      null
    ],
    [
      'an indentation indicator before chomping',
      'mode: throttling\nnote: |2-\n  "value # WIDGET_RETRY_LIMIT"\n',
      null
    ],
    [
      'chomping before an indentation indicator',
      'a: |-2\n    "x # WIDGET_RETRY_LIMIT"\nb: 1\n',
      null
    ],
    ['text indented past the indicator', 'a: |1\n  "x # WIDGET_RETRY_LIMIT"\nb: 1\n', null],
    [
      'a folded keep body with CRLF',
      'mode: throttling\r\nnote: >+\r\n  "value # WIDGET_RETRY_LIMIT"\r\n\r\n',
      null
    ],
    [
      'a literal body in a sequence mapping',
      'steps:\n  - run: |2-\n      "value # WIDGET_RETRY_LIMIT"\n    env: "valid"\n',
      null
    ],
    [
      'a body line that starts with a hash',
      'mode: throttling\nnote: |-\n  # WIDGET_RETRY_LIMIT\n',
      null
    ],
    [
      'a hash line at the content indentation',
      'note: |\n  text\n  # WIDGET_RETRY_LIMIT\nnext: ready\n',
      null
    ],
    ['a folded strip body', 'mode: throttling\nnote: >-\n  sample # WIDGET_RETRY_LIMIT\n', null],
    ['blank lines inside the body', 'note: |\n\n  a\n\n  b # WIDGET_RETRY_LIMIT\nnext: 1\n', null],
    ['a sequence entry body', '- |\n  "x # WIDGET_RETRY_LIMIT"\n- y\n', null],
    [
      'a header after a tag and an anchor',
      'a: !!str &x |\n  "x # WIDGET_RETRY_LIMIT"\nb: 1\n',
      null
    ],
    ['an explicit mapping value', '? key\n: |\n  "x # WIDGET_RETRY_LIMIT"\nb: 1\n', null],
    ['a compact nested sequence', '- - key: |\n      "x # WIDGET_RETRY_LIMIT"\n  - y\n', null],
    [
      'a CRLF body before a quoted sibling',
      'a: |\r\n  "x # WIDGET_RETRY_LIMIT"\r\nb: "y # z"\r\n',
      null
    ],
    ['a tab after the indentation', 'a: |\n  \t"x # WIDGET_RETRY_LIMIT"\nb: 1\n', null],
    ['a bare root header', '|\n  "x # WIDGET_RETRY_LIMIT"\n', null],
    [
      'a quoted sibling after a body',
      'steps:\n  - run: >+\n      [\n    env: "valid # WIDGET_RETRY_LIMIT"\n',
      null
    ],
    [
      'a flow value in the next document',
      '---\nnote: |\n  [\n...\n---\nobj: {\n  "a # kept" : "value # WIDGET_RETRY_LIMIT"\n}\n',
      null
    ],
    [
      'a comment dedented below the indicator',
      'note: |2-\n  text\n # WIDGET_RETRY_LIMIT\nnext: ready\n',
      RETRY_COMMENT
    ],
    [
      'a comment dedented below the detected indentation',
      'note: |\n    text\n  # WIDGET_RETRY_LIMIT\nnext: ready\n',
      RETRY_COMMENT
    ],
    [
      'a comment after a sequence entry body',
      '- |\n  text\n# WIDGET_RETRY_LIMIT\n- y\n',
      RETRY_COMMENT
    ],
    [
      'a CRLF comment after a body',
      'a: |\r\n  text\r\n# WIDGET_RETRY_LIMIT\r\nb: 1\r\n',
      RETRY_COMMENT
    ],
    [
      'a comment after a document end marker',
      'a: |\n  text\n...\n# WIDGET_RETRY_LIMIT\n',
      RETRY_COMMENT
    ],
    ['a comment after an empty body', 'key: >\n# WIDGET_RETRY_LIMIT\nother: 1\n', RETRY_COMMENT],
    ['a comment on the header line', 'note: | # WIDGET_RETRY_LIMIT\n  text\n', RETRY_COMMENT],
    [
      'a comment dedented below a bare root indicator',
      '|2\n  text\n # WIDGET_RETRY_LIMIT\n',
      RETRY_COMMENT
    ],
    ['a pipe inside a plain value', 'cmd: a | b # WIDGET_RETRY_LIMIT\n', RETRY_COMMENT],
    [
      'a body bracket before a sibling',
      'mode: throttling\nnote: |-\n  [\nvalue: value#kept,"text # WIDGET_RETRY_LIMIT\n',
      RETRY_COMMENT
    ],
    [
      'an indicator body bracket before a sibling',
      'note: |2-\n  [\nvalue: value#kept,"text # WIDGET_RETRY_LIMIT\n',
      RETRY_COMMENT
    ],
    [
      'a folded keep brace with CRLF before a sibling',
      'note: >+\r\n  {\r\n\r\nvalue: value#kept,"text # WIDGET_RETRY_LIMIT\r\n',
      RETRY_COMMENT
    ],
    [
      'a sequence body bracket before a sibling',
      'steps:\n  - run: >+\n      [\n    env: value#kept,"text # WIDGET_RETRY_LIMIT\n',
      RETRY_COMMENT
    ],
    [
      'a sequence scalar bracket before a dedented key',
      'steps:\n  - >\n    [\nother: value#kept,"text # WIDGET_RETRY_LIMIT\n',
      RETRY_COMMENT
    ],
    [
      'a bracket body before the next document',
      '---\nnote: |\n  [\n...\n---\nvalue: value#kept,"text # WIDGET_RETRY_LIMIT\n',
      RETRY_COMMENT
    ]
  ])(
    'keeps block scalar body text and masks only real comments: %s',
    async (_name, source, masked) => {
      expect(await maskComments(source, 'yaml')).toBe(blanked(source, masked));
    }
  );

  it.each([
    [
      'a block scalar after a document marker',
      '--- |-\n  [\n...\n---\nvalue: value#kept,"text # WIDGET_RETRY_LIMIT\n',
      RETRY_COMMENT
    ],
    [
      'a CRLF block scalar after a document marker',
      '--- |-\r\n  [\r\n...\r\n---\r\nvalue: value#kept,"text # WIDGET_RETRY_LIMIT\r\n',
      RETRY_COMMENT
    ],
    ['a folded root body with a plain hash', '--- >\n  value # WIDGET_RETRY_LIMIT\n', null],
    ['a quoted root after a document marker', '--- "value # WIDGET_RETRY_LIMIT"\n', null],
    ['a flow root after a document marker', '--- ["x # WIDGET_RETRY_LIMIT"]\n', null],
    ['a tagged root after a document marker', '--- !!str "x # WIDGET_RETRY_LIMIT"\n', null],
    ['a root body with a quoted hash', '--- |\n  "x # WIDGET_RETRY_LIMIT"\n', null],
    ['a root indentation indicator', '--- >2\n   "x # WIDGET_RETRY_LIMIT"\n', null],
    [
      'a comment dedented below a root indentation indicator',
      '--- |2\n  text\n # WIDGET_RETRY_LIMIT\n',
      RETRY_COMMENT
    ],
    [
      'a document marker after a byte-order mark',
      '\uFEFF--- |\n  "x # WIDGET_RETRY_LIMIT"\n',
      null
    ],
    ['a comment after a root body', '--- |\n  text\n...\n# WIDGET_RETRY_LIMIT\n', RETRY_COMMENT],
    [
      'a header comment after a document marker',
      '--- | # WIDGET_RETRY_LIMIT\n  text\n',
      RETRY_COMMENT
    ],
    ['a plain hash after a document marker', '--- a#b "x # WIDGET_RETRY_LIMIT\n', RETRY_COMMENT],
    ['marker text inside a value', 'key: --- "x # WIDGET_RETRY_LIMIT"\n', '# WIDGET_RETRY_LIMIT"']
  ])('recognises a document marker before a same-line node: %s', async (_name, source, masked) => {
    expect(await maskComments(source, 'yaml')).toBe(blanked(source, masked));
  });

  it.each([
    [
      'a spaced quoted flow key',
      'mode: throttling\nobj: {"a" :"value # WIDGET_RETRY_LIMIT"}\n',
      null
    ],
    [
      'an adjacent quoted flow key',
      'mode: throttling\nobj: {"a":"value # WIDGET_RETRY_LIMIT"}\n',
      null
    ],
    [
      'a multi-line flow quoted hash key',
      'obj: {\n  "a # WIDGET_RETRY_LIMIT" :"kept",\n  "b" :">"\n}\n',
      null
    ],
    [
      'a multi-line CRLF flow quoted hash value',
      'obj: {\r\n  "a # kept" :"value # WIDGET_RETRY_LIMIT",\r\n  "b" :">"\r\n}\r\n',
      null
    ],
    [
      'a quoted hash key with CRLF',
      'mode: throttling\r\n"# WIDGET_RETRY_LIMIT": value # unrelated comment\r\n',
      '# unrelated comment'
    ],
    [
      'a nested CRLF flow list',
      'mode: throttling\r\nitems: [config#kept, {"a":"value # WIDGET_RETRY_LIMIT"}]\r\n',
      null
    ],
    [
      'a CRLF separate document',
      '---\r\nmode: throttling # old comment\r\n...\r\n---\r\n"# WIDGET_RETRY_LIMIT": enabled\r\n',
      '# old comment'
    ],
    [
      'plain punctuation before a quote',
      'mode: throttling\nvalue: a,"b # WIDGET_RETRY_LIMIT\n',
      RETRY_COMMENT
    ],
    [
      'a tagged and anchored flow list',
      'mode: throttling\nitems: !!seq &a ["value # WIDGET_RETRY_LIMIT"]\n',
      null
    ],
    ['a flow list after a byte-order mark', '\uFEFF["value # WIDGET_RETRY_LIMIT"]\n', null]
  ])(
    'keeps YAML data and masks comments for earlier review inputs: %s',
    async (_name, source, masked) => {
      expect(await maskComments(source, 'yaml')).toBe(blanked(source, masked));
    }
  );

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
