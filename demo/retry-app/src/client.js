import { resolveConfig } from './config.js';
import { retryRequest } from './retry.js';

/** Creates a client. `transport` performs one request and can be replaced in tests. */
export function createClient(options, transport = fetchTransport) {
  const config = resolveConfig(options);
  return {
    get: (path) => retryRequest(() => transport(`${config.baseUrl}${path}`, { timeoutMs: config.timeoutMs })),
  };
}

async function fetchTransport(url, { timeoutMs }) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new Error(`Request failed with status ${response.status}`);
  }
  return response.json();
}
