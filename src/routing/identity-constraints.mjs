const EXTERNAL_PROVIDERS = new Set(["claude-code", "grok-build"]);
const CONSTRAINT_KEYS = new Set(["required_identity", "excluded_identities"]);
const IDENTITY_KEYS = new Set(["provider", "model"]);

const identitySchema = {
  type: "object",
  additionalProperties: false,
  required: ["provider"],
  properties: {
    provider: {enum: ["claude-code", "grok-build"]},
    model: {type: ["string", "null"], minLength: 1, maxLength: 256}
  }
};

export const IDENTITY_CONSTRAINTS_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    required_identity: {...identitySchema, type: ["object", "null"]},
    excluded_identities: {
      type: "array",
      maxItems: 16,
      items: identitySchema
    }
  }
});

export class IdentityConstraintError extends Error {
  constructor(code, parameterKeys) {
    super("Identity constraints do not match the bounded routing contract.");
    this.name = "IdentityConstraintError";
    this.kind = "configuration";
    this.code = code;
    this.parameterKeys = parameterKeys;
    this.remediation = "Provide bounded exact provider/model constraints and resolve a fresh route.";
  }
}

const fail = (code, parameterKeys) => {
  throw new IdentityConstraintError(code, parameterKeys);
};

const exactModel = (value, path) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string"
    || value.length === 0
    || value.length > 256
    || value !== value.trim()
    || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    fail("identity_constraint_invalid", [path]);
  }
  return value;
};

const normalizeIdentity = (value, path, invalidKeyPath = path) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("identity_constraint_invalid", [path]);
  }
  const invalidKey = Object.keys(value).find((key) => !IDENTITY_KEYS.has(key));
  if (invalidKey) fail("identity_constraint_invalid", [invalidKeyPath]);
  if (!EXTERNAL_PROVIDERS.has(value.provider)) {
    fail("identity_constraint_invalid", [`${path}.provider`]);
  }
  return Object.freeze({
    provider: value.provider,
    model: exactModel(value.model, `${path}.model`)
  });
};

const identityKey = ({provider, model}) => `${provider}\0${model ?? ""}`;

const conflicts = (required, excluded) => required !== null && excluded.some((identity) =>
  identity.provider === required.provider
  && (identity.model === null || required.model !== null && identity.model === required.model));

export function normalizeIdentityConstraints(value) {
  if (value === undefined) return null;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail("identity_constraint_invalid", ["identity_constraints"]);
  }
  const invalidKey = Object.keys(value).find((key) => !CONSTRAINT_KEYS.has(key));
  if (invalidKey) fail("identity_constraint_invalid", ["identity_constraints"]);
  const required = value.required_identity === undefined || value.required_identity === null
    ? null
    : normalizeIdentity(value.required_identity, "identity_constraints.required_identity");
  if (value.excluded_identities !== undefined && !Array.isArray(value.excluded_identities)) {
    fail("identity_constraint_invalid", ["identity_constraints.excluded_identities"]);
  }
  const rawExcluded = value.excluded_identities ?? [];
  if (rawExcluded.length > 16) {
    fail("identity_constraint_invalid", ["identity_constraints.excluded_identities"]);
  }
  const excluded = rawExcluded.map((identity, index) => normalizeIdentity(
    identity,
    `identity_constraints.excluded_identities.${index}`,
    "identity_constraints.excluded_identities"
  )).sort((left, right) => left.provider.localeCompare(right.provider)
    || (left.model === right.model ? 0
      : left.model === null ? -1
        : right.model === null ? 1
          : left.model.localeCompare(right.model)));
  const keys = excluded.map(identityKey);
  if (new Set(keys).size !== keys.length) {
    fail("identity_constraint_duplicate", ["identity_constraints.excluded_identities"]);
  }
  if (conflicts(required, excluded)) {
    fail("identity_constraint_conflict", [
      "identity_constraints.required_identity",
      "identity_constraints.excluded_identities"
    ]);
  }
  if (required === null && excluded.length === 0) return null;
  return Object.freeze({
    required_identity: required,
    excluded_identities: Object.freeze(excluded)
  });
}

export function identityAllowed(identity, constraints) {
  if (constraints === null) return true;
  const required = constraints.required_identity;
  if (required !== null && (identity.provider !== required.provider
    || required.model !== null && identity.model !== required.model)) return false;
  return !constraints.excluded_identities.some((excluded) => excluded.provider === identity.provider
    && (excluded.model === null || excluded.model === identity.model));
}
