// Measures an agent's real token use from the transcript that Claude Code writes.
// Cost is an estimate: tokens multiplied by published list prices.

import { readFileSync } from 'node:fs';
import pricing from '../../config/pricing.json' with { type: 'json' };

export const PRICING_DATE = pricing.retrieved;

function readLines(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').flatMap((line) => {
    try {
      return line ? [JSON.parse(line)] : [];
    } catch {
      return []; // The last line can be incomplete while the agent runs.
    }
  });
}

/** Prices for a model ID. Dated or suffixed IDs match their base model. Unknown models have none. */
export function pricesFor(model) {
  const key = Object.keys(pricing.models).find((id) => model === id || model.startsWith(`${id}-`) || model.startsWith(`${id}[`));
  return key ? pricing.models[key] : null;
}

function costOf(model, usage) {
  let price = pricesFor(model);
  if (!price) return null;
  const prompt = usage.input + usage.cache_write + usage.cache_read;
  if (price.above_100k_prompt && prompt > 100_000) price = price.above_100k_prompt;
  return (usage.input * price.input + usage.cache_write_5m * price.cache_write_5m + usage.cache_write_1h * price.cache_write_1h
    + usage.cache_read * price.cache_read + usage.output * price.output) / 1e6;
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Measures usage including the response that made the tool call `toolUseId`.
 * Claude Code writes transcripts with a short delay, so this waits for that response.
 * `complete` is false when it did not arrive in time and the numbers are too low.
 */
export function measureUpTo(path, toolUseId, waitMs = 3000) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let text = '';
    try {
      text = readFileSync(path, 'utf8');
    } catch { /* Not written yet. */ }
    const complete = text.includes(`"id":"${toolUseId}"`);
    if (complete || Date.now() >= deadline) {
      const usage = measure(path);
      return usage && { ...usage, complete };
    }
    pause(50);
  }
}

/** Returns measured usage, or null when the transcript holds no model response. */
export function measure(path) {
  const requests = new Map(); // One response spans several lines that repeat its usage.
  let toolCalls = 0;
  for (const line of readLines(path)) {
    if (line.type !== 'assistant' || !line.message) continue;
    toolCalls += (line.message.content || []).filter((c) => c.type === 'tool_use' && c.name !== 'StructuredOutput').length;
    if (line.message.usage) requests.set(line.message.id, line.message);
  }
  if (!requests.size) return null;
  const total = { model: null, input: 0, output: 0, cache_write: 0, cache_read: 0, tool_calls: toolCalls, cost_usd: 0 };
  for (const { model, usage } of requests.values()) {
    const split = usage.cache_creation || {};
    const write = usage.cache_creation_input_tokens || 0;
    const oneHour = split.ephemeral_1h_input_tokens || 0;
    const request = {
      input: usage.input_tokens || 0, output: usage.output_tokens || 0, cache_write: write,
      cache_read: usage.cache_read_input_tokens || 0, cache_write_1h: oneHour, cache_write_5m: write - oneHour,
    };
    total.model = model;
    for (const key of ['input', 'output', 'cache_write', 'cache_read']) total[key] += request[key];
    const cost = costOf(model, request);
    total.cost_usd = cost === null || total.cost_usd === null ? null : total.cost_usd + cost;
  }
  return total;
}

export const newTokens = (usage) => (usage ? usage.input + usage.cache_write + usage.output : 0);

/** The task text and start time that Claude Code recorded for an agent. The agent cannot change them. */
export function firstMessage(path) {
  const line = readLines(path).find((entry) => entry.type === 'user');
  if (!line) return null;
  const { content } = line.message;
  return {
    text: typeof content === 'string' ? content : content.filter((c) => c.type === 'text').map((c) => c.text).join('\n'),
    started: Date.parse(line.timestamp) || Date.now(),
  };
}

/** The error text of a tool call, or null. */
export function toolError(path, toolUseId) {
  for (const line of readLines(path)) {
    if (line.type !== 'user' || !Array.isArray(line.message?.content)) continue;
    const result = line.message.content.find((c) => c.type === 'tool_result' && c.tool_use_id === toolUseId);
    if (!result) continue;
    if (!result.is_error) return null;
    return typeof result.content === 'string' ? result.content : (result.content || []).map((c) => c.text || '').join('\n');
  }
  return null;
}
