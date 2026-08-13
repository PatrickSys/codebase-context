import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '..');
const checkedDate = '2026-08-11';
const lockedReadmeHeadline = "Your coding agent doesn't understand your codebase.";

type SetupContract = {
  client: string;
  proofClass: string;
  publicStatus: string;
  officialSource: string;
  fragments: readonly string[];
  limitationFragments: readonly string[];
};

const setupContracts: readonly SetupContract[] = [
  {
    client: 'Claude Code',
    proofClass: 'local_config_written',
    publicStatus: 'Config written locally',
    officialSource: 'https://code.claude.com/docs/en/mcp',
    fragments: [
      'claude mcp add --scope project codebase-context -- npx -y codebase-context',
      '.mcp.json',
      'mcpServers'
    ],
    limitationFragments: ['approval', 'HTTP']
  },
  {
    client: 'Codex CLI',
    proofClass: 'local_config_written',
    publicStatus: 'Config written locally',
    officialSource: 'https://developers.openai.com/codex/mcp/',
    fragments: ['codex mcp add codebase-context -- npx -y codebase-context', 'mcp_servers', 'user'],
    limitationFragments: ['double dash', 'user']
  },
  {
    client: 'Gemini CLI',
    proofClass: 'local_config_written',
    publicStatus: 'Config written locally',
    officialSource: 'https://geminicli.com/docs/tools/mcp-server/',
    fragments: [
      'gemini mcp add --scope user codebase-context npx -y codebase-context',
      'gemini mcp add --scope project codebase-context npx -y codebase-context',
      'mcpServers'
    ],
    limitationFragments: ['double-dash', 'project-scoped']
  },
  {
    client: 'Cursor',
    proofClass: 'local_config_recognized',
    publicStatus: 'Config recognized locally',
    officialSource: 'https://docs.cursor.com/context/model-context-protocol',
    fragments: [
      '.cursor/mcp.json',
      'mcpServers',
      '"command": "npx"',
      '"args": ["-y", "codebase-context"]'
    ],
    limitationFragments: ['approval']
  },
  {
    client: 'VS Code with GitHub Copilot',
    proofClass: 'official_only',
    publicStatus: 'Official instructions only',
    officialSource: 'https://code.visualstudio.com/docs/agent-customization/mcp-servers',
    fragments: [
      'code --add-mcp',
      '.vscode/mcp.json',
      'servers',
      '"command": "npx"',
      '"args": ["-y", "codebase-context"]'
    ],
    limitationFragments: ['not locally runtime-tested']
  },
  {
    client: 'GitHub Copilot CLI',
    proofClass: 'local_config_written',
    publicStatus: 'Config written locally',
    officialSource:
      'https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers',
    fragments: ['copilot mcp add codebase-context -- npx -y codebase-context'],
    limitationFragments: ['user configuration']
  },
  {
    client: 'OpenCode',
    proofClass: 'local_connected',
    publicStatus: 'Connected locally',
    officialSource: 'https://opencode.ai/docs/mcp-servers/',
    fragments: [
      'opencode.json',
      'mcp',
      '"type": "local"',
      '"command": ["npx", "-y", "codebase-context"]',
      '"enabled": true',
      '"timeout": 120000',
      '1.18.5'
    ],
    limitationFragments: ['stable', 'beta']
  },
  {
    client: 'Windsurf',
    proofClass: 'official_only',
    publicStatus: 'Official instructions only',
    officialSource: 'https://docs.windsurf.com/windsurf/cascade/mcp',
    fragments: [
      '~/.codeium/windsurf/mcp_config.json',
      'mcpServers',
      '"command": "npx"',
      '"args": ["-y", "codebase-context"]'
    ],
    limitationFragments: ['not locally']
  }
];

const bannedPublicCopy: readonly RegExp[] = [
  /pending_evidence/i,
  /claimAllowed/i,
  /local_config_(?:written|recognized)|local_connected|official_only/i,
  /\binternal\b/i,
  /\binternal (?:phase|plan|audit|gate|claim)\b/i,
  /\b(?:phase|plan)\s*\d+\b/i,
  /\b(?:audit gate|claim ledger)\b/i,
  /\bgate\b/i,
  /\bperformance\b/i,
  /\boutcome(s)?\b/i,
  /\bwinner\b/i,
  /\bproductivity\b/i,
  /token savings?/i,
  /time savings?/i,
  /better code/i,
  /output quality/i,
  /2-5 minutes/i,
  /first indexing/i,
  /subsequent queries/i,
  /incremental updates/i,
  /\b10 languages\b/i,
  /\b30\+ languages\b/i,
  /stdio only/i,
  /not documented yet/i
];

function readJson(relPath: string): unknown {
  const content = readFileSync(resolve(root, relPath), 'utf8');
  return JSON.parse(content);
}

function readText(relPath: string): string {
  return readFileSync(resolve(root, relPath), 'utf8');
}

function markdownSection(markdown: string, heading: string): string {
  const marker = `## ${heading}`;
  const start = markdown.indexOf(marker);
  if (start < 0) return '';

  const body = markdown.slice(start + marker.length);
  const nextHeading = body.search(/\r?\n##\s/);
  return nextHeading < 0 ? body : body.slice(0, nextHeading);
}

// ---------------------------------------------------------------------------
// Template JSON validity
// ---------------------------------------------------------------------------

describe('templates/mcp/stdio/.mcp.json', () => {
  it('parses as valid JSON', () => {
    expect(() => readJson('templates/mcp/stdio/.mcp.json')).not.toThrow();
  });

  it('has an mcpServers key at the top level', () => {
    const config = readJson('templates/mcp/stdio/.mcp.json') as Record<string, unknown>;
    expect(config).toHaveProperty('mcpServers');
    expect(typeof config.mcpServers).toBe('object');
  });

  it('contains the codebase-context server entry', () => {
    const config = readJson('templates/mcp/stdio/.mcp.json') as {
      mcpServers: Record<string, unknown>;
    };
    expect(config.mcpServers).toHaveProperty('codebase-context');
  });

  it('server entry uses the exact npx stdio command and args', () => {
    const config = readJson('templates/mcp/stdio/.mcp.json') as {
      mcpServers: Record<string, unknown>;
    };
    expect(config.mcpServers['codebase-context']).toEqual({
      command: 'npx',
      args: ['-y', 'codebase-context']
    });
  });
});

describe('templates/mcp/http/.mcp.json', () => {
  it('parses as valid JSON', () => {
    expect(() => readJson('templates/mcp/http/.mcp.json')).not.toThrow();
  });

  it('has an mcpServers key at the top level', () => {
    const config = readJson('templates/mcp/http/.mcp.json') as Record<string, unknown>;
    expect(config).toHaveProperty('mcpServers');
  });

  it('contains the codebase-context server entry', () => {
    const config = readJson('templates/mcp/http/.mcp.json') as {
      mcpServers: Record<string, unknown>;
    };
    expect(config.mcpServers).toHaveProperty('codebase-context');
  });

  it('server entry points to the optional loopback HTTP endpoint', () => {
    const config = readJson('templates/mcp/http/.mcp.json') as {
      mcpServers: Record<string, { url?: string; type?: string }>;
    };
    const entry = config.mcpServers['codebase-context'];
    expect(entry.url).toBe('http://127.0.0.1:3100/mcp');
    expect(entry.type).toBe('http');
  });
});

// ---------------------------------------------------------------------------
// README and detailed setup contract
// ---------------------------------------------------------------------------

describe('README.md and docs/client-setup.md public setup contract', () => {
  const readme = readText('README.md');
  const clientSetup = readText('docs/client-setup.md');

  it('keeps the locked product headline in the first-read README copy', () => {
    const headlineIndex = readme.indexOf(lockedReadmeHeadline);
    expect(headlineIndex).toBeGreaterThanOrEqual(0);
    expect(headlineIndex).toBeLessThan(1200);
  });

  it('names all eight supported clients in both the chooser and detailed guide', () => {
    for (const contract of setupContracts) {
      expect(readme).toContain(contract.client);
      expect(clientSetup).toContain(contract.client);
    }
  });

  it('links to exactly one detailed setup guide', () => {
    const guideLink = '](./docs/client-setup.md)';
    expect(readme.split(guideLink).length - 1).toBe(1);
    expect(readme).toContain('stdio');
    expect(readme).toContain('127.0.0.1:3100/mcp');
  });

  it('keeps every client section aligned with its exact command, config, proof, date, source, and limitation', () => {
    for (const contract of setupContracts) {
      const section = markdownSection(clientSetup, contract.client);
      expect(section, `${contract.client} section`).not.toBe('');
      for (const fragment of contract.fragments) {
        expect(section, `${contract.client} missing ${fragment}`).toContain(fragment);
      }
      expect(section, `${contract.client} public proof status`).toContain(contract.publicStatus);
      expect(section, `${contract.client} checked date`).toContain(checkedDate);
      expect(section, `${contract.client} official source`).toContain(contract.officialSource);
      for (const fragment of contract.limitationFragments) {
        expect(section, `${contract.client} missing limitation ${fragment}`).toContain(fragment);
      }
    }
  });

  it('does not promote official-only or config-recognized proof into a stronger class', () => {
    const officialOnlyClients = setupContracts.filter(
      (contract) => contract.proofClass === 'official_only'
    );
    for (const contract of officialOnlyClients) {
      const section = markdownSection(clientSetup, contract.client);
      expect(section).not.toMatch(
        /Config written locally|Config recognized locally|Connected locally/
      );
    }

    const cursorSection = markdownSection(clientSetup, 'Cursor');
    expect(cursorSection).not.toContain('Connected locally');
  });

  it('does not retain stale internal, outcome, or unsupported performance wording', () => {
    for (const publicDoc of [readme, clientSetup]) {
      for (const bannedPhrase of bannedPublicCopy) {
        expect(publicDoc, `banned public wording: ${bannedPhrase}`).not.toMatch(bannedPhrase);
      }
    }
  });

  it.runIf(process.platform === 'win32')(
    'passes the VS Code JSON as one parseable PowerShell argument',
    () => {
      const commandMatch = clientSetup.match(/code --add-mcp '(\{[^\r\n]+\})'/);
      expect(commandMatch).not.toBeNull();

      const payload = commandMatch?.[1] ?? '';
      expect(JSON.parse(payload)).toEqual({
        name: 'codebase-context',
        command: 'npx',
        args: ['-y', 'codebase-context']
      });

      const script = [
        '$captured = @()',
        'function code { $script:captured = @($args) }',
        `code --add-mcp '${payload}'`,
        '[pscustomobject]@{ count = $captured.Count; flag = $captured[0]; payload = $captured[1] } | ConvertTo-Json -Compress'
      ].join('; ');

      const result = JSON.parse(
        execFileSync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', script],
          { encoding: 'utf8' }
        ).trim()
      ) as { count: number; flag: string; payload: string };

      expect(result).toEqual({ count: 2, flag: '--add-mcp', payload });
    }
  );
});

// ---------------------------------------------------------------------------
// docs/capabilities.md transport notes
// ---------------------------------------------------------------------------

describe('docs/capabilities.md transport documentation', () => {
  const caps = readText('docs/capabilities.md');

  it('references the stdio template path', () => {
    expect(caps).toContain('templates/mcp/stdio/.mcp.json');
  });

  it('references the HTTP template path', () => {
    expect(caps).toContain('templates/mcp/http/.mcp.json');
  });

  it('mentions the HTTP endpoint URL', () => {
    expect(caps).toContain('127.0.0.1:3100/mcp');
  });

  it('covers all four init-wizard clients', () => {
    expect(caps).toContain('Claude Code');
    expect(caps).toContain('Cursor');
    expect(caps).toContain('Codex');
    expect(caps).toContain('Windsurf');
  });

  it('states the roots-first routing fallback explicitly', () => {
    expect(caps).toContain('roots-capable hosts');
    expect(caps).toContain('explicit fallback is still required');
  });
});

describe('docs/client-setup.md multi-project guidance', () => {
  const clientSetup = readText('docs/client-setup.md');

  it('documents the project routing contract', () => {
    expect(clientSetup).toContain(
      'Automatic multi-project routing is evidence-backed only when the MCP host announces workspace roots.'
    );
    expect(clientSetup).toContain('the server returns `selection_required` instead of guessing');
  });

  it('keeps the three verification flows aligned with the roots-first contract', () => {
    expect(clientSetup).toContain('Multiple projects on a roots-capable host');
    expect(clientSetup).toContain('Ambiguous or no-roots selection');
  });
});
