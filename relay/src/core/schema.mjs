// Validates a value against the JSON Schema subset that Relay's schemas use.
// The workflow runtime has no module loading, so a library is not an option.

const typeOf = (value) => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
};

const matchesType = (value, type) => {
  const actual = typeOf(value);
  return actual === type || (type === 'number' && actual === 'integer');
};

/** Returns a list of problems. An empty list means the value is valid. */
export function validate(value, schema, at = 'value', root = schema) {
  if (schema.$ref) return validate(value, root.definitions[schema.$ref.replace('#/definitions/', '')], at, root);
  const types = schema.type === undefined ? null : [].concat(schema.type);
  if (types && !types.some((type) => matchesType(value, type))) {
    return [`${at} must be ${types.join(' or ')}, but it is ${typeOf(value)}.`];
  }
  const problems = [];
  if (schema.enum && !schema.enum.includes(value)) {
    problems.push(`${at} must be one of: ${schema.enum.join(', ')}. It is "${value}".`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.trim().length < schema.minLength) {
      problems.push(`${at} must have at least ${schema.minLength} characters.`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      problems.push(`${at} must match ${schema.pattern}. It is "${value}".`);
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) problems.push(`${at} must be at least ${schema.minimum}.`);
    if (schema.maximum !== undefined && value > schema.maximum) problems.push(`${at} must be at most ${schema.maximum}.`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      problems.push(`${at} must have at least ${schema.minItems} item(s).`);
    }
    if (schema.items) value.forEach((item, i) => problems.push(...validate(item, schema.items, `${at}[${i}]`, root)));
  } else if (value !== null && typeof value === 'object') {
    const known = schema.properties || {};
    for (const key of schema.required || []) {
      if (value[key] === undefined) problems.push(`${at}.${key} is missing.`);
    }
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      if (Object.hasOwn(known, key)) problems.push(...validate(item, known[key], `${at}.${key}`, root));
      else if (schema.additionalProperties === false) problems.push(`${at}.${key} is not a known field.`);
    }
  }
  return problems;
}
