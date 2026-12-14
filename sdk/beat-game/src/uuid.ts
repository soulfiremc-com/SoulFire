/// Generates a UUIDv4 for synchronous model helpers. The published package runs
/// in browsers and Node.js, so it reads the platform Web Crypto API instead of
/// depending on Effect's unstable SecureRandom module.
export const randomUuid = (): string => crypto.randomUUID();
