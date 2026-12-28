const MAX_RETRIES = 3;

/**
 * Calls `send` until it succeeds.
 * The first call is not a retry, so `send` runs at most MAX_RETRIES + 1 times.
 */
export async function retryRequest(send) {
  let lastError;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      return await send(attempt);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}
