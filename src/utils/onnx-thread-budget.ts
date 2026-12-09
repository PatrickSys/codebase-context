import os from 'os';

const MAX_ONNX_THREADS = 4;

/**
 * Returns the number of ONNX intra-op threads to use for local models.
 * Defaults to at most half of available CPU cores, capped to prevent local model
 * work from multiplying CPU and memory pressure on larger hosts. Positive env
 * overrides can lower the cap but cannot raise it.
 */
export function getOnnxThreadCount(): number {
  const envVal = process.env.CODEBASE_CONTEXT_ONNX_THREADS;
  if (envVal) {
    const parsed = parseInt(envVal, 10);
    if (!isNaN(parsed) && parsed > 0) return Math.min(parsed, MAX_ONNX_THREADS);
  }
  return Math.min(MAX_ONNX_THREADS, Math.max(1, Math.floor(os.cpus().length / 2)));
}
