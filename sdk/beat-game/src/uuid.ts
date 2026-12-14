/// Generates a UUIDv4 for synchronous model helpers. The published package runs
/// in browsers and Node.js, so it reads the platform Web Crypto API instead of
/// depending on Effect's unstable SecureRandom module.
// oxlint-disable-next-line effecttsgo/crypto-random-uuid -- published SDK must not depend on unstable Effect platform modules; Web Crypto randomUUID runs in browsers and Node.js
export const randomUuid = (): string => crypto.randomUUID();
