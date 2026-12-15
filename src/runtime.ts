// Runtime detection and helpers that differ between Node.js, Bun, Deno, and edge runtimes.

interface RuntimeGlobals {
  Bun?: { version?: string };
  Deno?: { version?: { deno?: string } };
  process?: { versions?: { node?: string }; platform?: string; arch?: string };
  crypto?: { randomUUID?: () => string; getRandomValues?: <T extends ArrayBufferView>(array: T) => T };
}

const g = globalThis as unknown as RuntimeGlobals;

/** For example `Node.js 24.11.0; linux x64`, `Bun 1.2.0`, `Deno 2.1.0`, or `edge`. */
export function runtimeDescription(): string {
  if (g.Bun?.version) return `Bun ${g.Bun.version}`;
  if (g.Deno?.version?.deno) return `Deno ${g.Deno.version.deno}`;
  const node = g.process?.versions?.node;
  if (node) {
    const platform = [g.process?.platform, g.process?.arch].filter(Boolean).join(' ');
    return platform ? `Node.js ${node}; ${platform}` : `Node.js ${node}`;
  }
  return 'edge';
}

function formatUuid(bytes: Uint8Array): string {
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * A random UUID v4 for `Idempotency-Key`. Uses Web Crypto where it is global (Node.js 19+, Bun, Deno, edge) and
 * `node:crypto` on Node.js 18, where Web Crypto is not global.
 */
export async function randomUuid(): Promise<string> {
  const webCrypto = g.crypto;
  if (typeof webCrypto?.randomUUID === 'function') return webCrypto.randomUUID();
  if (typeof webCrypto?.getRandomValues === 'function') return formatUuid(webCrypto.getRandomValues(new Uint8Array(16)));
  // A non-literal specifier keeps bundlers for edge runtimes from trying to resolve `node:crypto`; this line only
  // runs on Node.js 18.
  const specifier = 'node:crypto';
  const nodeCrypto = (await import(/* webpackIgnore: true */ /* @vite-ignore */ specifier)) as {
    randomUUID: () => string;
  };
  return nodeCrypto.randomUUID();
}
