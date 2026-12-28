// Execution states and the transitions between them.

const TRANSITIONS = {
  CREATED: ['DISCOVERING', 'PLANNING', 'READY', 'REVIEWING', 'BLOCKED', 'FAILED', 'CANCELLED'],
  DISCOVERING: ['PLANNING', 'READY', 'RUNNING', 'REVIEWING', 'COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'],
  PLANNING: ['WAITING_FOR_CONTEXT', 'REPLANNING', 'READY', 'COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'],
  READY: ['RUNNING', 'COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'],
  RUNNING: ['WAITING_FOR_CONTEXT', 'RETRYING', 'VERIFYING', 'REVIEWING', 'REPLANNING', 'COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'],
  WAITING_FOR_CONTEXT: ['PLANNING', 'REPLANNING', 'RUNNING', 'REVIEWING', 'BLOCKED', 'FAILED', 'CANCELLED'],
  RETRYING: ['RUNNING', 'WAITING_FOR_CONTEXT', 'BLOCKED', 'FAILED', 'CANCELLED'],
  VERIFYING: ['REVIEWING', 'RETRYING', 'REPLANNING', 'COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'],
  REVIEWING: ['WAITING_FOR_CONTEXT', 'RETRYING', 'REPLANNING', 'COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'],
  REPLANNING: ['WAITING_FOR_CONTEXT', 'READY', 'COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'],
  // Terminal. Resuming a run starts a new machine from its checkpoint.
  BLOCKED: [],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

export const STATES = Object.keys(TRANSITIONS);
export const TERMINAL_STATES = STATES.filter((state) => TRANSITIONS[state].length === 0);

export function createMachine(onChange = () => {}) {
  let state = 'CREATED';
  const history = [state];
  return {
    get state() { return state; },
    get history() { return [...history]; },
    get finished() { return TERMINAL_STATES.includes(state); },
    to(next, reason = '') {
      if (next === state) return state;
      if (!TRANSITIONS[state].includes(next)) {
        throw new Error(`Relay cannot move from ${state} to ${next}. Allowed next states: ${TRANSITIONS[state].join(', ') || 'none'}.`);
      }
      state = next;
      history.push(next);
      onChange(next, reason);
      return state;
    },
  };
}
