// Runs a validated task graph. It decides order and concurrency without a model.

import { overlaps } from './paths.mjs';

const readScope = (task) => [...task.write_paths, ...(task.read_paths.length ? task.read_paths : ['.'])];

/** True when two tasks cannot touch the workspace at the same time. */
export function conflicts(a, b) {
  const aWrites = a.write_paths.length > 0;
  const bWrites = b.write_paths.length > 0;
  if (aWrites && bWrites) return true; // Writers share one workspace, so they never overlap in time.
  if (!aWrites && !bWrites) return false;
  const [writer, reader] = aWrites ? [a, b] : [b, a];
  return overlaps(writer.write_paths, readScope(reader));
}

/**
 * @param tasks    validated tasks in plan order
 * @param options  { maxParallel, completed, execute(task) -> boolean, onBlocked(task, dependency) }
 * @returns        Map of task id to "completed" | "failed" | "blocked" | "not_started"
 *
 * A thrown error stops new work. Running tasks finish first, then the error is rethrown.
 */
export async function runGraph(tasks, { maxParallel, completed = [], execute, onBlocked = () => {} }) {
  const status = new Map(completed.map((id) => [id, 'completed']));
  for (const task of tasks) if (!status.has(task.id)) status.set(task.id, 'not_started');
  const running = new Map();
  let fatal = null;

  const waiting = () => tasks.filter((task) => status.get(task.id) === 'not_started');

  const blockDependents = () => {
    for (let changed = true; changed;) {
      changed = false;
      for (const task of waiting()) {
        const failed = task.dependencies.find((id) => ['failed', 'blocked'].includes(status.get(id)));
        if (!failed) continue;
        status.set(task.id, 'blocked');
        onBlocked(task, failed);
        changed = true;
      }
    }
  };

  const start = () => {
    for (const task of waiting()) {
      if (running.size >= maxParallel) return;
      if (!task.dependencies.every((id) => status.get(id) === 'completed')) continue;
      if ([...running.values()].some((entry) => conflicts(entry.task, task))) continue;
      status.set(task.id, 'running');
      const done = Promise.resolve()
        .then(() => execute(task))
        .then((ok) => status.set(task.id, ok ? 'completed' : 'failed'), (error) => {
          status.set(task.id, 'failed');
          fatal ??= error;
        })
        .then(() => running.delete(task.id));
      running.set(task.id, { task, done });
    }
  };

  for (;;) {
    if (!fatal) {
      blockDependents();
      start();
    }
    if (running.size === 0) break;
    await Promise.race([...running.values()].map((entry) => entry.done));
  }
  if (fatal) throw fatal;
  return status;
}

/** Runs independent read-only jobs with a concurrency limit. Results keep their order. */
export async function runLimited(items, maxParallel, job) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await job(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(maxParallel, items.length) }, worker));
  return results;
}
