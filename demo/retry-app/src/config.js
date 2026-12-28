const DEFAULTS = {
  timeoutMs: 5000,
};

/** Checks the options of a client and fills in defaults. */
export function resolveConfig(options = {}) {
  if (!options.baseUrl) {
    throw new TypeError('baseUrl is required');
  }
  return {
    baseUrl: options.baseUrl.replace(/\/$/, ''),
    timeoutMs: options.timeoutMs || DEFAULTS.timeoutMs,
  };
}
