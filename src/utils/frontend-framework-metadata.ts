import type { FrameworkInfo } from '../types/index.js';
import { normalizeAnalyzerVersion } from '../analyzers/shared/metadata.js';

const FRONTEND_FRAMEWORKS = [
  {
    name: 'Nuxt',
    type: 'vue',
    anchors: ['nuxt', '@nuxt/kit'],
    dependencies: ['nuxt', '@nuxt/kit', '@nuxt/schema', 'vue']
  },
  {
    name: 'SvelteKit',
    type: 'svelte',
    anchors: ['@sveltejs/kit'],
    dependencies: ['@sveltejs/kit', 'svelte', '@sveltejs/vite-plugin-svelte', 'vite']
  },
  {
    name: 'Vue',
    type: 'vue',
    anchors: ['vue'],
    dependencies: ['vue', '@vitejs/plugin-vue', 'vue-router', 'pinia', 'vite']
  },
  {
    name: 'Svelte',
    type: 'svelte',
    anchors: ['svelte'],
    dependencies: ['svelte', '@sveltejs/vite-plugin-svelte', 'vite']
  }
] as const;

/** Use the same three-indicator threshold as indexer.selectFramework for each candidate. */
export function detectFrontendFrameworkFromDeps(
  deps: Record<string, string>
): FrameworkInfo | undefined {
  for (const { name, type, anchors, dependencies } of FRONTEND_FRAMEWORKS) {
    const anchor = anchors.find((dependency) => Object.hasOwn(deps, dependency));
    if (!anchor) continue;

    const indicators = dependencies
      .filter((dependency) => Object.hasOwn(deps, dependency))
      .map((dependency) => `dep:${dependency}`);
    if (indicators.length < 3) continue;

    return {
      name,
      type,
      version: normalizeAnalyzerVersion(deps[anchor]),
      indicators,
      ...(name === 'Nuxt' && { variant: 'nuxt' }),
      ...(name === 'Nuxt' && Object.hasOwn(deps, 'tailwindcss') && { uiLibraries: ['Tailwind'] })
    };
  }

  return undefined;
}

interface ComponentScript {
  body: string;
  lineOffset: number;
  jsx: boolean;
}

export function extractSingleFileComponentScripts(content: string): ComponentScript[] {
  // Match comments as a whole so examples inside them are skipped, and allow > inside quoted attributes.
  const tags =
    /<!--[\s\S]*?-->|<script(?=[\s>])((?:"[^"]*"|'[^']*'|[^"'<>])*)>([\s\S]*?)<\/script\s*>/gi;
  const scripts: ComponentScript[] = [];
  for (const { 1: attrs, 2: body, index } of content.matchAll(tags)) {
    if (!body?.trim()) continue;

    const bodyStart = index + '<script'.length + attrs.length + 1;
    const attributes = attrs.matchAll(/([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?/g);
    const lang = Array.from(attributes).find(([, name]) => name.toLowerCase() === 'lang');
    const language = (lang?.[2] ?? lang?.[3] ?? lang?.[4])?.toLowerCase();
    scripts.push({
      body,
      lineOffset: content.slice(0, bodyStart).split('\n').length - 1,
      jsx: language === 'tsx' || language === 'jsx'
    });
  }
  return scripts;
}
