import { promises as fs } from 'fs';

export async function rmWithRetries(targetPath: string): Promise<void> {
  const maxAttempts = 8;
  let delayMs = 25;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.rm(targetPath, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as { code?: string }).code;
      const retryable = code === 'ENOTEMPTY' || code === 'EPERM' || code === 'EBUSY';
      if (!retryable || attempt === maxAttempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs *= 2;
    }
  }
}

type ToolCallRequest = {
  jsonrpc: '2.0';
  id: number;
  method: 'tools/call';
  params: { name: string; arguments: Record<string, unknown> };
};

type ToolCallResponse = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

export function getToolCallHandler(
  server: unknown
): (request: ToolCallRequest) => Promise<ToolCallResponse> {
  const handlers = (server as { _requestHandlers?: unknown })._requestHandlers;
  if (!(handlers instanceof Map)) {
    throw new Error('Expected server._requestHandlers to be a Map');
  }
  const handler = handlers.get('tools/call');
  if (typeof handler !== 'function') {
    throw new Error('Expected tools/call handler to be registered');
  }
  return handler as (request: ToolCallRequest) => Promise<ToolCallResponse>;
}
