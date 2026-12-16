// The merchant env file shared by the Playwright config and the tests. Values are never printed.
import { readFileSync } from 'node:fs';

/** KEY=VALUE lines of COOLPAY_ENV_FILE, or an empty object when it is not set. */
export function readEnvFile(): Record<string, string> {
  const file = process.env.COOLPAY_ENV_FILE;
  if (!file) return {};
  const env: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at > 0) env[line.slice(0, at).trim()] = line.slice(at + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

/**
 * A made-up LIVE callback secret for the e2e run only. The server the tests start trusts it as the other mode's
 * secret when neither the environment nor the env file has COOLPAY_CALLBACK_SECRET_OTHER_MODE, so the tests can
 * send a correctly signed live callback to a sandbox shop.
 */
export const E2E_OTHER_MODE_SECRET = 'cp_live_whsec_toko-uji-node-e2e-only-not-a-real-secret';

/** The other mode's callback secret the demo server uses during the e2e run. */
export function otherModeSecret(env: Record<string, string>): string {
  return process.env.COOLPAY_CALLBACK_SECRET_OTHER_MODE || env.COOLPAY_CALLBACK_SECRET_OTHER_MODE || E2E_OTHER_MODE_SECRET;
}
