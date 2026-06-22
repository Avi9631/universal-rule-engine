import cloneDeep from "lodash/cloneDeep.js";
import get from "lodash/get.js";
import has from "lodash/has.js";
import isEqual from "lodash/isEqual.js";
import isPlainObject from "lodash/isPlainObject.js";
import set from "lodash/set.js";
import unset from "lodash/unset.js";
import safeRegex from "safe-regex2";

const SUPPORTED_TYPES = new Set([
  "string",
  "number",
  "boolean",
  "array",
  "object",
]);
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_EXPRESSION_LENGTH = 2_048;
const MAX_EXPRESSION_TOKENS = 256;
const MAX_REGEX_LENGTH = 512;
const MAX_REGEX_INPUT_LENGTH = 10_000;

/**
 * Generates a rule-only JSON document from input data and validates it against
 * a compiled CSV rule matrix.
 */
class UniversalRuleEngine {
  /**
   * @param {Array<Object>} rules parsed CSV rule rows
   */
  constructor(rules) {
    if (!Array.isArray(rules)) {
      throw new TypeError("Rules must be an array.");
    }

    const keynames = new Set();
    const paths = new Set();

    this.rules = rules
      .map((rule, index) => compileRule(rule, index, keynames, paths))
      .sort(compareRules);
    this.maxIterations = Math.min(
      1_000,
      Math.max(16, this.rules.length * 2 + 8),
    );
  }

  /**
   * Generates and validates a new JSON object without mutating inputData.
   *
   * @param {Object} inputData raw or partial JSON-compatible input
   * @returns {{
   *   isValid: boolean,
   *   errors: Array<{path: string, message: string}>,
   *   nextRequiredFields: string[],
   *   processedData: Object
   * }}
   */
  evaluate(inputData) {
    const payloadError = validatePayload(inputData);
    if (payloadError) {
      return {
        isValid: false,
        errors: [payloadError],
        nextRequiredFields: [],
        processedData: {},
      };
    }

    const input = cloneDeep(inputData);
    const history = [{}];
    let processedData = {};
    let convergenceError = null;

    for (let iteration = 0; iteration < this.maxIterations; iteration += 1) {
      const snapshot = cloneDeep(processedData);
      const next = cloneDeep(snapshot);

      for (const rule of this.rules) {
        const occurrences = expandRulePaths(
          rule,
          input,
          snapshot,
          next,
        );

        for (const occurrence of occurrences) {
          const active = evaluateRuleCondition(
            rule,
            occurrence,
            snapshot,
            input,
          );

          if (!active) {
            unset(next, occurrence.path);
            continue;
          }

          const inputValue = has(input, occurrence.path)
            ? get(input, occurrence.path)
            : undefined;

          if (!isMissing(inputValue)) {
            const coerced = coerceRuntimeValue(inputValue, rule.type);
            set(
              next,
              occurrence.path,
              cloneDeep(coerced.ok ? coerced.value : inputValue),
            );
          } else if (rule.hasDefault) {
            set(next, occurrence.path, cloneDeep(rule.defaultValue));
          } else {
            unset(next, occurrence.path);
          }
        }
      }

      if (isEqual(next, snapshot)) {
        processedData = next;
        break;
      }

      if (history.some((previous) => isEqual(previous, next))) {
        processedData = next;
        convergenceError = {
          path: "$",
          message:
            "Rule evaluation did not converge. Check for cyclic conditions or defaults.",
        };
        break;
      }

      history.push(cloneDeep(next));
      processedData = next;

      if (iteration === this.maxIterations - 1) {
        convergenceError = {
          path: "$",
          message: `Rule evaluation did not stabilize within ${this.maxIterations} iterations.`,
        };
      }
    }

    const validation = validateGeneratedData(
      this.rules,
      input,
      processedData,
    );
    const errors = convergenceError
      ? [convergenceError, ...validation.errors]
      : validation.errors;

    return {
      isValid: errors.length === 0,
      errors,
      nextRequiredFields: validation.nextRequiredFields,
      processedData,
    };
  }
}

function compileRule(rule, index, keynames, paths) {
  const label = `Rule at index ${index}`;

  if (!isPlainObject(rule)) {
    throw new TypeError(`${label} must be an object.`);
  }

  const keyname =
    typeof rule.keyname === "string" ? rule.keyname.trim() : "";
  if (!keyname) {
    throw new TypeError(`${label} must define a non-empty keyname.`);
  }
  if (keynames.has(keyname)) {
    throw new TypeError(`Duplicate rule keyname '${keyname}'.`);
  }
  keynames.add(keyname);

  const pathTokens = parseRulePath(rule.path, label);
  const normalizedPath = formatRulePath(pathTokens);
  if (paths.has(normalizedPath)) {
    throw new TypeError(`Duplicate rule path '${normalizedPath}'.`);
  }
  paths.add(normalizedPath);

  const type =
    typeof rule.type === "string" ? rule.type.trim().toLowerCase() : "";
  if (!SUPPORTED_TYPES.has(type)) {
    throw new TypeError(
      `${label} has unsupported type '${String(rule.type)}'.`,
    );
  }

  const conditionSource = normalizeOptionalString(
    rule.condition,
    `${label} condition`,
  );
  const conditionAst = conditionSource
    ? parseCondition(conditionSource, label)
    : null;
  const required = parseBooleanFlag(rule.isrequired, `${label} isrequired`);

  const hasDefault =
    rule.defaultvalue !== undefined &&
    rule.defaultvalue !== null &&
    !(
      typeof rule.defaultvalue === "string" &&
      rule.defaultvalue.trim() === ""
    );
  let defaultValue;

  if (hasDefault) {
    const converted = coerceConfigurationValue(rule.defaultvalue, type);
    if (!converted.ok) {
      throw new TypeError(
        `${label} defaultvalue cannot be converted to type '${type}'.`,
      );
    }
    const safetyError = findJsonSafetyError(
      converted.value,
      `${normalizedPath} defaultvalue`,
    );
    if (safetyError) {
      throw new TypeError(`${label} ${safetyError.message}`);
    }
    defaultValue = cloneDeep(converted.value);
  }

  const allowedValues = compileAllowedValues(
    rule.allowedvalue,
    type,
    label,
  );
  const regexSource = normalizeOptionalString(
    rule.regex,
    `${label} regex`,
  );
  let regex = null;

  if (regexSource) {
    if (type !== "string") {
      throw new TypeError(`${label} regex is only valid for string rules.`);
    }
    if (regexSource.length > MAX_REGEX_LENGTH) {
      throw new TypeError(
        `${label} regex exceeds ${MAX_REGEX_LENGTH} characters.`,
      );
    }
    if (!safeRegex(regexSource)) {
      throw new TypeError(`${label} contains a potentially unsafe regex.`);
    }
    try {
      regex = new RegExp(regexSource);
    } catch (error) {
      throw new TypeError(`${label} contains an invalid regex: ${error.message}`);
    }
  }

  return Object.freeze({
    keyname,
    pathTokens,
    normalizedPath,
    type,
    conditionAst,
    conditionSource,
    required,
    hasDefault,
    defaultValue,
    allowedValues,
    regex,
    regexSource,
  });
}

function compareRules(left, right) {
  return (
    left.pathTokens.length - right.pathTokens.length ||
    left.normalizedPath.localeCompare(right.normalizedPath) ||
    left.keyname.localeCompare(right.keyname)
  );
}

function normalizeOptionalString(value, label) {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string") {
    throw new TypeError(`${label} must be a string when provided.`);
  }
  return value.trim();
}

function parseBooleanFlag(value, label) {
  if (value === undefined || value === null || value === "") {
    return false;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") {
      return true;
    }
    if (normalized === "false") {
      return false;
    }
  }
  throw new TypeError(`${label} must be true or false.`);
}

function compileAllowedValues(value, type, label) {
  if (
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.trim() === "")
  ) {
    return Object.freeze([]);
  }

  if (type === "array" || type === "object") {
    throw new TypeError(
      `${label} allowedvalue is supported only for primitive rule types.`,
    );
  }

  const values = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : null;

  if (!values) {
    throw new TypeError(
      `${label} allowedvalue must be a comma-separated string or array.`,
    );
  }

  const converted = [];
  for (const candidate of values) {
    const raw =
      typeof candidate === "string" ? candidate.trim() : candidate;
    if (raw === "") {
      continue;
    }
    const result = coerceConfigurationValue(raw, type);
    if (!result.ok) {
      throw new TypeError(
        `${label} allowedvalue '${String(candidate)}' cannot be converted to '${type}'.`,
      );
    }
    if (!converted.some((existing) => Object.is(existing, result.value))) {
      converted.push(result.value);
    }
  }

  return Object.freeze(converted);
}

function parseRulePath(path, label) {
  if (typeof path !== "string" || path.trim() === "") {
    throw new TypeError(`${label} must define a non-empty path.`);
  }

  const source = path.trim();
  const tokens = [];
  let index = 0;

  while (index < source.length) {
    const start = index;
    if (!/[A-Za-z_$]/u.test(source[index])) {
      throw new TypeError(`${label} has invalid path '${source}'.`);
    }
    index += 1;
    while (
      index < source.length &&
      /[A-Za-z0-9_$]/u.test(source[index])
    ) {
      index += 1;
    }

    const key = source.slice(start, index);
    assertSafeKey(key, `${label} path`);
    tokens.push(Object.freeze({ type: "property", key }));

    while (source.slice(index, index + 3) === "[*]") {
      tokens.push(Object.freeze({ type: "wildcard" }));
      index += 3;
    }

    if (index === source.length) {
      break;
    }
    if (source[index] !== "." || index === source.length - 1) {
      throw new TypeError(`${label} has invalid path '${source}'.`);
    }
    index += 1;
  }

  return Object.freeze(tokens);
}

function formatRulePath(tokens) {
  let result = "";
  for (const token of tokens) {
    if (token.type === "property") {
      result += result ? `.${token.key}` : token.key;
    } else {
      result += "[*]";
    }
  }
  return result;
}

function formatConcretePath(path) {
  let result = "";
  for (const segment of path) {
    if (typeof segment === "number") {
      result += `[${segment}]`;
    } else {
      result += result ? `.${segment}` : segment;
    }
  }
  return result || "$";
}

function assertSafeKey(key, label) {
  if (UNSAFE_KEYS.has(key)) {
    throw new TypeError(`${label} contains unsafe key '${key}'.`);
  }
}

function expandRulePaths(rule, input, generated, target = null) {
  const results = [];

  function visit(
    tokenIndex,
    concretePath,
    inputNode,
    generatedNode,
    lastWildcardBase,
  ) {
    if (tokenIndex === rule.pathTokens.length) {
      results.push({
        path: concretePath,
        pathString: formatConcretePath(concretePath),
        localBase:
          lastWildcardBase ?? concretePath.slice(0, Math.max(0, concretePath.length - 1)),
      });
      return;
    }

    const token = rule.pathTokens[tokenIndex];

    if (token.type === "property") {
      visit(
        tokenIndex + 1,
        [...concretePath, token.key],
        readChild(inputNode, token.key),
        readChild(generatedNode, token.key),
        lastWildcardBase,
      );
      return;
    }

    const inputArray = Array.isArray(inputNode) ? inputNode : null;
    const generatedArray = Array.isArray(generatedNode)
      ? generatedNode
      : null;
    const cardinalitySource = inputArray ?? generatedArray;

    if (!cardinalitySource) {
      return;
    }

    if (target) {
      ensureArrayShape(
        target,
        concretePath,
        cardinalitySource.length,
        rule.pathTokens[tokenIndex + 1],
      );
    }

    for (let arrayIndex = 0; arrayIndex < cardinalitySource.length; arrayIndex += 1) {
      const indexedPath = [...concretePath, arrayIndex];
      visit(
        tokenIndex + 1,
        indexedPath,
        inputArray?.[arrayIndex],
        generatedArray?.[arrayIndex],
        indexedPath,
      );
    }
  }

  visit(0, [], input, generated, null);
  return results;
}

function ensureArrayShape(target, path, length, nextToken) {
  let array = get(target, path);
  if (!Array.isArray(array)) {
    array = [];
    set(target, path, array);
  }
  array.length = length;

  for (let index = 0; index < length; index += 1) {
    if (array[index] !== undefined) {
      continue;
    }
    if (nextToken?.type === "property") {
      array[index] = {};
    } else if (nextToken?.type === "wildcard") {
      array[index] = [];
    } else {
      array[index] = null;
    }
  }
}

function readChild(value, key) {
  if (
    value === null ||
    value === undefined ||
    (typeof value !== "object" && typeof value !== "function") ||
    !Object.prototype.hasOwnProperty.call(value, key)
  ) {
    return undefined;
  }
  return value[key];
}

function evaluateRuleCondition(rule, occurrence, generated, input) {
  if (!rule.conditionAst) {
    return true;
  }

  return Boolean(
    evaluateAst(rule.conditionAst, (identifier) =>
      resolveIdentifier(
        identifier,
        occurrence.localBase,
        generated,
        input,
      ),
    ),
  );
}

function resolveIdentifier(identifier, localBase, generated, input) {
  const generatedLocal = get(generated, localBase);
  if (has(generatedLocal, identifier)) {
    return get(generatedLocal, identifier);
  }

  const inputLocal = get(input, localBase);
  if (has(inputLocal, identifier)) {
    return get(inputLocal, identifier);
  }

  if (has(generated, identifier)) {
    return get(generated, identifier);
  }
  if (has(input, identifier)) {
    return get(input, identifier);
  }
  return undefined;
}

function coerceConfigurationValue(value, type) {
  if ((type === "array" || type === "object") && typeof value === "string") {
    try {
      return coerceRuntimeValue(JSON.parse(value), type);
    } catch {
      return { ok: false };
    }
  }
  return coerceRuntimeValue(value, type);
}

function coerceRuntimeValue(value, type) {
  switch (type) {
    case "string":
      return typeof value === "string"
        ? { ok: true, value }
        : { ok: false };
    case "number": {
      if (typeof value === "number" && Number.isFinite(value)) {
        return { ok: true, value };
      }
      if (typeof value === "string" && value.trim() !== "") {
        const converted = Number(value.trim());
        if (Number.isFinite(converted)) {
          return { ok: true, value: converted };
        }
      }
      return { ok: false };
    }
    case "boolean":
      if (typeof value === "boolean") {
        return { ok: true, value };
      }
      if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();
        if (normalized === "true") {
          return { ok: true, value: true };
        }
        if (normalized === "false") {
          return { ok: true, value: false };
        }
      }
      return { ok: false };
    case "array":
      return Array.isArray(value)
        ? { ok: true, value: cloneDeep(value) }
        : { ok: false };
    case "object":
      return isPlainObject(value)
        ? { ok: true, value: cloneDeep(value) }
        : { ok: false };
    default:
      return { ok: false };
  }
}

function isMissing(value) {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.trim() === "")
  );
}

function validateGeneratedData(rules, input, generated) {
  const errors = [];
  const requiredFields = [];
  const requiredSet = new Set();

  for (const rule of rules) {
    const occurrences = expandRulePaths(rule, input, generated);

    for (const occurrence of occurrences) {
      if (!evaluateRuleCondition(rule, occurrence, generated, input)) {
        continue;
      }

      const value = get(generated, occurrence.path);
      if (isMissing(value)) {
        if (rule.required) {
          errors.push({
            path: occurrence.pathString,
            message: "Field is required.",
          });
          if (!requiredSet.has(occurrence.pathString)) {
            requiredSet.add(occurrence.pathString);
            requiredFields.push(occurrence.pathString);
          }
        }
        continue;
      }

      const typeResult = coerceRuntimeValue(value, rule.type);
      if (!typeResult.ok || !isEqual(typeResult.value, value)) {
        errors.push({
          path: occurrence.pathString,
          message: `Expected type '${rule.type}' but received '${describeType(value)}'.`,
        });
        continue;
      }

      if (
        rule.allowedValues.length > 0 &&
        !rule.allowedValues.some((allowed) => Object.is(allowed, value))
      ) {
        errors.push({
          path: occurrence.pathString,
          message: `Value '${formatValue(value)}' not allowed. Expected one of: [${rule.allowedValues
            .map(formatValue)
            .join(", ")}]`,
        });
      }

      if (rule.regex) {
        if (value.length > MAX_REGEX_INPUT_LENGTH) {
          errors.push({
            path: occurrence.pathString,
            message: `Value exceeds the ${MAX_REGEX_INPUT_LENGTH}-character regex validation limit.`,
          });
        } else {
          rule.regex.lastIndex = 0;
          if (!rule.regex.test(value)) {
            errors.push({
              path: occurrence.pathString,
              message: `Value '${formatValue(value)}' does not match required pattern.`,
            });
          }
        }
      }
    }
  }

  return { errors, nextRequiredFields: requiredFields };
}

function describeType(value) {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

function formatValue(value) {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined) {
    return "undefined";
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function validatePayload(inputData) {
  if (!isPlainObject(inputData)) {
    return {
      path: "$",
      message: "Input data must be a plain JSON object.",
    };
  }
  return findJsonSafetyError(inputData, "$");
}

function findJsonSafetyError(value, path, visited = new WeakSet(), stack = new WeakSet()) {
  if (value === undefined || value === null) {
    return null;
  }

  const primitiveType = typeof value;
  if (primitiveType === "string" || primitiveType === "boolean") {
    return null;
  }
  if (primitiveType === "number") {
    return Number.isFinite(value)
      ? null
      : { path, message: "JSON numeric values must be finite." };
  }
  if (primitiveType !== "object") {
    return {
      path,
      message: `Input data contains non-JSON value of type '${primitiveType}'.`,
    };
  }

  if (!Array.isArray(value) && !isPlainObject(value)) {
    return {
      path,
      message: "Input data must contain only plain objects and arrays.",
    };
  }
  if (stack.has(value)) {
    return {
      path,
      message: "Input data must not contain circular references.",
    };
  }
  if (visited.has(value)) {
    return null;
  }

  visited.add(value);
  stack.add(value);

  for (const key of Object.keys(value)) {
    if (UNSAFE_KEYS.has(key)) {
      return {
        path: appendDisplayPath(path, key),
        message: `Input data contains unsafe key '${key}'.`,
      };
    }
    const childError = findJsonSafetyError(
      value[key],
      appendDisplayPath(path, key),
      visited,
      stack,
    );
    if (childError) {
      return childError;
    }
  }

  stack.delete(value);
  return null;
}

function appendDisplayPath(path, key) {
  if (/^\d+$/u.test(key)) {
    return `${path}[${key}]`;
  }
  return path === "$" ? key : `${path}.${key}`;
}

function parseCondition(source, label) {
  if (source.length > MAX_EXPRESSION_LENGTH) {
    throw new TypeError(
      `${label} condition exceeds ${MAX_EXPRESSION_LENGTH} characters.`,
    );
  }
  const tokens = tokenizeCondition(source, label);
  return new ConditionParser(tokens, label).parse();
}

function tokenizeCondition(source, label) {
  const tokens = [];
  let index = 0;

  const push = (token) => {
    tokens.push(token);
    if (tokens.length > MAX_EXPRESSION_TOKENS) {
      throw new TypeError(
        `${label} condition exceeds ${MAX_EXPRESSION_TOKENS} tokens.`,
      );
    }
  };

  while (index < source.length) {
    const character = source[index];
    if (/\s/u.test(character)) {
      index += 1;
      continue;
    }

    const operator = [
      "===",
      "!==",
      ">=",
      "<=",
      "&&",
      "||",
      "==",
      "!=",
      ">",
      "<",
      "!",
      "(",
      ")",
    ].find((candidate) => source.startsWith(candidate, index));
    if (operator) {
      push({
        type:
          operator === "(" || operator === ")"
            ? "punctuation"
            : "operator",
        value: operator,
      });
      index += operator.length;
      continue;
    }

    if (character === "'" || character === '"') {
      const stringResult = readStringLiteral(source, index, character, label);
      push({ type: "literal", value: stringResult.value });
      index = stringResult.nextIndex;
      continue;
    }

    const numberMatch = source
      .slice(index)
      .match(/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/u);
    if (numberMatch) {
      const numericValue = Number(numberMatch[0]);
      if (!Number.isFinite(numericValue)) {
        throw new TypeError(`${label} condition contains an invalid number.`);
      }
      push({ type: "literal", value: numericValue });
      index += numberMatch[0].length;
      continue;
    }

    const identifierMatch = source
      .slice(index)
      .match(/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*/u);
    if (identifierMatch) {
      const identifier = identifierMatch[0];
      if (identifier === "true") {
        push({ type: "literal", value: true });
      } else if (identifier === "false") {
        push({ type: "literal", value: false });
      } else if (identifier === "null") {
        push({ type: "literal", value: null });
      } else if (identifier === "undefined") {
        push({ type: "literal", value: undefined });
      } else {
        for (const segment of identifier.split(".")) {
          assertSafeKey(segment, `${label} condition`);
        }
        push({ type: "identifier", value: identifier });
      }
      index += identifier.length;
      continue;
    }

    throw new TypeError(
      `${label} condition contains unsupported syntax near '${source.slice(index, index + 16)}'.`,
    );
  }

  push({ type: "eof", value: "" });
  return tokens;
}

function readStringLiteral(source, startIndex, quote, label) {
  let index = startIndex + 1;
  let value = "";

  while (index < source.length) {
    const character = source[index];
    if (character === quote) {
      return { value, nextIndex: index + 1 };
    }
    if (character !== "\\") {
      value += character;
      index += 1;
      continue;
    }

    index += 1;
    if (index >= source.length) {
      break;
    }
    const escaped = source[index];
    const escapes = {
      "\\": "\\",
      "'": "'",
      '"': '"',
      n: "\n",
      r: "\r",
      t: "\t",
      b: "\b",
      f: "\f",
    };
    if (escaped === "u") {
      const hexadecimal = source.slice(index + 1, index + 5);
      if (!/^[0-9A-Fa-f]{4}$/u.test(hexadecimal)) {
        throw new TypeError(`${label} condition contains an invalid Unicode escape.`);
      }
      value += String.fromCharCode(Number.parseInt(hexadecimal, 16));
      index += 5;
      continue;
    }
    if (!Object.hasOwn(escapes, escaped)) {
      throw new TypeError(`${label} condition contains an invalid escape.`);
    }
    value += escapes[escaped];
    index += 1;
  }

  throw new TypeError(`${label} condition contains an unterminated string.`);
}

class ConditionParser {
  constructor(tokens, label) {
    this.tokens = tokens;
    this.label = label;
    this.index = 0;
  }

  parse() {
    const expression = this.parseOr();
    this.expect("eof");
    return expression;
  }

  parseOr() {
    let left = this.parseAnd();
    while (this.matchValue("||")) {
      left = {
        type: "binary",
        operator: "||",
        left,
        right: this.parseAnd(),
      };
    }
    return left;
  }

  parseAnd() {
    let left = this.parseEquality();
    while (this.matchValue("&&")) {
      left = {
        type: "binary",
        operator: "&&",
        left,
        right: this.parseEquality(),
      };
    }
    return left;
  }

  parseEquality() {
    let left = this.parseComparison();
    while (["===", "!==", "==", "!="].includes(this.current().value)) {
      const operator = this.advance().value;
      left = {
        type: "binary",
        operator,
        left,
        right: this.parseComparison(),
      };
    }
    return left;
  }

  parseComparison() {
    let left = this.parseUnary();
    while ([">", ">=", "<", "<="].includes(this.current().value)) {
      const operator = this.advance().value;
      left = {
        type: "binary",
        operator,
        left,
        right: this.parseUnary(),
      };
    }
    return left;
  }

  parseUnary() {
    if (this.matchValue("!")) {
      return { type: "unary", operator: "!", value: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  parsePrimary() {
    const token = this.current();
    if (token.type === "literal") {
      this.advance();
      return { type: "literal", value: token.value };
    }
    if (token.type === "identifier") {
      this.advance();
      return { type: "identifier", value: token.value };
    }
    if (this.matchValue("(")) {
      const expression = this.parseOr();
      this.expectValue(")");
      return expression;
    }
    throw new TypeError(
      `${this.label} condition has an unexpected token '${token.value}'.`,
    );
  }

  current() {
    return this.tokens[this.index];
  }

  advance() {
    const token = this.current();
    this.index += 1;
    return token;
  }

  matchValue(value) {
    if (this.current().value !== value) {
      return false;
    }
    this.advance();
    return true;
  }

  expectValue(value) {
    if (!this.matchValue(value)) {
      throw new TypeError(
        `${this.label} condition expected '${value}' but found '${this.current().value}'.`,
      );
    }
  }

  expect(type) {
    const token = this.current();
    if (token.type !== type) {
      throw new TypeError(
        `${this.label} condition has unexpected token '${token.value}'.`,
      );
    }
    this.advance();
  }
}

function evaluateAst(node, resolve) {
  switch (node.type) {
    case "literal":
      return node.value;
    case "identifier":
      return resolve(node.value);
    case "unary":
      return !evaluateAst(node.value, resolve);
    case "binary":
      return evaluateBinary(node, resolve);
    default:
      return undefined;
  }
}

function evaluateBinary(node, resolve) {
  if (node.operator === "&&") {
    return evaluateAst(node.left, resolve) && evaluateAst(node.right, resolve);
  }
  if (node.operator === "||") {
    return evaluateAst(node.left, resolve) || evaluateAst(node.right, resolve);
  }

  const left = evaluateAst(node.left, resolve);
  const right = evaluateAst(node.right, resolve);

  switch (node.operator) {
    case "===":
      return left === right;
    case "!==":
      return left !== right;
    case "==":
      return left == right; // Intentional support for CSV-authored loose comparisons.
    case "!=":
      return left != right; // Intentional support for CSV-authored loose comparisons.
    case ">":
      return left > right;
    case ">=":
      return left >= right;
    case "<":
      return left < right;
    case "<=":
      return left <= right;
    default:
      return false;
  }
}

export { UniversalRuleEngine };
export default UniversalRuleEngine;
