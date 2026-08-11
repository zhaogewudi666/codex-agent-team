export const PROVIDER_KEYS = Object.freeze(["claude-code", "grok-build"]);

const PROVIDER_KEY_SET = new Set(PROVIDER_KEYS);

export function assertProviderKey(provider) {
  if (!PROVIDER_KEY_SET.has(provider)) {
    const error = new Error("Provider updates require a canonical provider key.");
    error.name = "ProviderKeyError";
    error.code = "invalid_provider";
    throw error;
  }
  return provider;
}

export function normalizeProviderKeys(providers = PROVIDER_KEYS) {
  if (!Array.isArray(providers) || providers.length === 0) {
    const error = new Error("At least one canonical provider key is required.");
    error.name = "ProviderKeyError";
    error.code = "invalid_providers";
    throw error;
  }
  return [...new Set(providers.map(assertProviderKey))].sort();
}
