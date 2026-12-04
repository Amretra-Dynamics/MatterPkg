export const LOCK_SCHEMA = "matterpkg.fixture-lock/1";
export const RESOLVER_VERSION = "0.1.0";

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

async function digest(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(canonical(value)));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function createFixtureLock(pkg, profile, scene, resolution) {
  if (resolution.status !== "ready" || profile.mode !== "fixture") {
    throw new Error("A lock requires an eligible fixture configuration.");
  }
  const inputs = [pkg, profile, scene, resolution.bindings];
  const [packageDigest, profileDigest, sceneDigest, bindingsDigest] = await Promise.all(inputs.map(digest));
  return {
    schema: LOCK_SCHEMA, resolver: RESOLVER_VERSION,
    application: pkg.id, workcell: profile.id,
    packageDigest, profileDigest, sceneDigest, bindingsDigest,
    bindings: canonical(resolution.bindings)
  };
}

export function verifyFixtureLock(candidate, expected) {
  if (!expected || !candidate || candidate.schema !== LOCK_SCHEMA) return false;
  return JSON.stringify(canonical(candidate)) === JSON.stringify(canonical(expected));
}
