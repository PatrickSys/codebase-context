import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GenericAnalyzer } from '../src/analyzers/generic/index.js';
import { CodebaseIndexer } from '../src/core/indexer.js';
import { resolveIndexArtifact } from '../src/core/index-generation.js';
import type { CodeChunk } from '../src/types/index.js';
import { detectFrontendFrameworkFromDeps } from '../src/utils/frontend-framework-metadata.js';
import { detectLanguage, isCodeFile } from '../src/utils/language-detection.js';

const vueSource = [
  '<template>',
  '  <button>Save</button>',
  '</template>',
  '',
  '<script lang="ts">',
  '',
  'import { ref } from "vue";',
  'export function buttonCount() { return ref(0); }',
  '</script>'
].join('\r\n');

const svelteSource = [
  '<script module>',
  'import { get } from "svelte/store";',
  'export const read = get;',
  '</script>',
  '<script lang="ts">',
  'import { tick } from "svelte";',
  'async function render(): Promise<void> { await tick(); }',
  'export { render };',
  '</script>',
  '<button onclick={render}>Refresh</button>'
].join('\n');

describe('frontend single-file components', () => {
  it('treats .vue and .svelte as code files', () => {
    expect(isCodeFile('src/Button.vue')).toBe(true);
    expect(isCodeFile('routes/+page.svelte')).toBe(true);
    expect(detectLanguage('App.vue')).toBe('vue');
    expect(detectLanguage('Page.svelte')).toBe('svelte');
  });

  it('keeps script positions relative to a template-first Vue file', async () => {
    const result = await new GenericAnalyzer().analyze('Button.vue', vueSource);
    expect(result.imports).toMatchObject([{ source: 'vue', line: 7 }]);
    expect(result.components).toMatchObject([{ name: 'buttonCount', startLine: 8, endLine: 8 }]);
    const declarationChunk = result.chunks.find(
      (chunk) => chunk.metadata.componentName === 'buttonCount'
    );
    expect(declarationChunk).toMatchObject({ startLine: 3, endLine: 9 });
    expect(declarationChunk?.content).toContain('export function buttonCount()');
  });

  it('parses Vue setup attributes with quoted angle brackets and skips an empty script', async () => {
    const source = [
      '<script>  </script>',
      '<script setup lang="ts" generic="T extends Foo<Bar>">',
      'const props = defineProps<T>();',
      '</script>'
    ].join('\n');
    const result = await new GenericAnalyzer().analyze('Button.vue', source);
    expect(result.components).toMatchObject([{ name: 'props', startLine: 3 }]);
  });

  it('keeps both Vue script blocks even when they declare the same local name', async () => {
    const source = [
      '<script>',
      'const local = 1;',
      'export { local as defaultValue };',
      '</script>',
      '<script setup lang="tsx">',
      'const local = () => <button>Save</button>;',
      '</script>'
    ].join('\n');
    const result = await new GenericAnalyzer().analyze('Button.vue', source);
    expect(result.exports.map((item) => item.name)).toEqual(['defaultValue']);
    expect(result.components).toMatchObject([
      { name: 'local', type: 'variable', startLine: 2 },
      { name: 'local', type: 'function', startLine: 6 }
    ]);
  });

  it('collects imports, exports and declarations from both Svelte script scopes', async () => {
    const result = await new GenericAnalyzer().analyze('+page.svelte', svelteSource);
    expect(result.imports).toMatchObject([
      { source: 'svelte/store', line: 2 },
      { source: 'svelte', line: 6 }
    ]);
    expect(result.exports.map((item) => item.name)).toEqual(['read', 'render']);
    expect(result.components).toMatchObject([
      { name: 'read', startLine: 3 },
      { name: 'render', startLine: 7 }
    ]);
  });

  it('indexes both component types and detects the framework from the temp repo manifest', async () => {
    const markupRows = Array.from({ length: 12 }, (_, row) => `<p>Row ${row + 1}</p>`);
    const indexedVueSource = [
      '<style>.vue-save { color: teal; }</style>',
      '<template>',
      '<button class="vue-save">Save draft</button>',
      ...markupRows,
      '</template>',
      vueSource.slice(vueSource.indexOf('<script'))
    ].join('\r\n');
    const indexedSvelteSource = [
      svelteSource,
      ...markupRows,
      '<button class="svelte-reload">Reload draft</button>',
      '<style>.svelte-reload { color: orange; }</style>'
    ].join('\n');
    const root = await mkdtemp(path.join(os.tmpdir(), 'cbc-frontend-'));
    try {
      await Promise.all([
        writeFile(path.join(root, 'Button.vue'), indexedVueSource),
        writeFile(path.join(root, '+page.svelte'), indexedSvelteSource),
        writeFile(
          path.join(root, 'package.json'),
          JSON.stringify({
            name: 'frontend-test',
            dependencies: { vue: '^3.5.0' },
            devDependencies: { '@vitejs/plugin-vue': '^6.0.0', vite: '^7.0.0' }
          })
        )
      ]);
      const indexer = new CodebaseIndexer({ rootPath: root, config: { skipEmbedding: true } });
      await indexer.index();
      const { chunks }: { chunks: CodeChunk[] } = JSON.parse(
        await readFile(await resolveIndexArtifact(root, 'index.json'), 'utf8')
      );
      expect(chunks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ relativePath: 'package.json', language: 'json' }),
          expect.objectContaining({
            relativePath: 'Button.vue',
            language: 'vue',
            content: expect.stringContaining('export function buttonCount()'),
            metadata: expect.objectContaining({ analyzer: 'generic', componentName: 'buttonCount' })
          }),
          expect.objectContaining({
            relativePath: '+page.svelte',
            language: 'svelte',
            content: expect.stringContaining('async function render()'),
            metadata: expect.objectContaining({ analyzer: 'generic', componentName: 'render' })
          })
        ])
      );
      expect((await indexer.detectMetadata()).framework).toMatchObject({
        name: 'Vue',
        type: 'vue'
      });
      for (const [file, source, markup, style] of [
        ['Button.vue', indexedVueSource, 'Save draft', '.vue-save { color: teal; }'],
        ['+page.svelte', indexedSvelteSource, 'Reload draft', '.svelte-reload { color: orange; }']
      ] as const) {
        const fileChunks = chunks.filter((item) => item.relativePath === file);
        const indexedText = fileChunks.map((chunk) => chunk.content).join('\n');
        expect.soft(indexedText, file).toContain(markup);
        expect.soft(indexedText, file).toContain(style);

        const lines = source.split(/\r?\n/);
        for (const chunk of fileChunks) {
          expect(chunk.content).toBe(lines.slice(chunk.startLine - 1, chunk.endLine).join('\n'));
        }
        const uncoveredLines = lines.flatMap((_, index) => {
          const line = index + 1;
          return fileChunks.some((chunk) => chunk.startLine <= line && line <= chunk.endLine)
            ? []
            : [line];
        });
        expect.soft(uncoveredLines, file).toEqual([]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('frontend framework dependency indicators', () => {
  it('uses only Nuxt or SvelteKit ecosystem indicators even in a mixed workspace', () => {
    const nuxt = detectFrontendFrameworkFromDeps({
      nuxt: '^4.0.0',
      '@nuxt/kit': 'catalog:',
      vue: '^3.5.0',
      svelte: '^5.0.0'
    });
    expect(nuxt).toMatchObject({
      type: 'vue',
      name: 'Nuxt',
      indicators: ['dep:nuxt', 'dep:@nuxt/kit', 'dep:vue']
    });

    const kit = detectFrontendFrameworkFromDeps({
      '@sveltejs/kit': '^2.0.0',
      svelte: '^5.0.0',
      vite: '^6.0.0',
      vue: '^3.5.0'
    });
    expect(kit).toMatchObject({
      type: 'svelte',
      name: 'SvelteKit',
      indicators: ['dep:@sveltejs/kit', 'dep:svelte', 'dep:vite']
    });
  });

  it('recognizes plain Vue with its Vite plugin and ignores a weak competing Nuxt claim', () => {
    const vue = detectFrontendFrameworkFromDeps({
      nuxt: '^4.0.0',
      vue: '^3.5.0',
      '@vitejs/plugin-vue': '^6.0.0',
      vite: '^7.0.0'
    });
    expect(vue).toMatchObject({
      type: 'vue',
      name: 'Vue',
      indicators: ['dep:vue', 'dep:@vitejs/plugin-vue', 'dep:vite']
    });
  });

  it('does not pool weak signals across ecosystems to meet the threshold', () => {
    expect(detectFrontendFrameworkFromDeps({ nuxt: '4', svelte: '5', vite: '6' })).toBeUndefined();
  });
});
