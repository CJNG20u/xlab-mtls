import { appConfig } from './config.ts';
import { caddySshService } from './caddy-ssh.ts';
import { pkiEngine } from './pki-engine.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Sends the current CRL to Caddy. Returns null when no Caddy target is configured. */
async function publishCrl() {
  const config = pkiEngine.getCaddyConfig();
  if (config.host && config.username) return caddySshService.syncCaddy(config);
  if (appConfig.caddy.autoReloadLocal && appConfig.crl.outputPath) return caddySshService.syncLocalCaddy();
  return null;
}

/** Manual renewal: new CRL with the same revoked certificates, then sync to Caddy. */
export async function renewCrl() {
  await pkiEngine.generateCrl();
  const caddySync = await publishCrl();
  return { crl: await pkiEngine.getCrlDetails(), caddySync };
}

/** How long before expiry to renew. Capped so short-lived CRLs aren't renewed on every check. */
export function renewalWindowMs(validityMs: number): number {
  return Math.min(appConfig.crl.renewBeforeDays * DAY_MS, validityMs / 2);
}

export async function checkCrlRenewal(now: Date = new Date()): Promise<boolean> {
  if (!pkiEngine.isCaActive()) return false;

  const crl = await pkiEngine.getCrlDetails();
  const issued = Date.parse(crl.lastUpdated);
  const expires = Date.parse(crl.nextUpdate);
  const missing = !crl.rawPem;
  const due = missing || expires - now.getTime() <= renewalWindowMs(expires - issued);

  if (due) {
    await pkiEngine.generateCrl();
    console.log('[crl] CRL renewed automatically.');
  }

  const config = pkiEngine.getCaddyConfig();
  const usesSsh = Boolean(config.host && config.username);
  // Automatic uploads follow the "auto-sync" setting. A failed upload is retried on the next check.
  if (usesSsh && !config.autoSyncOnRevoke) {
    if (due) console.warn('[crl] Auto-sync is off: click "Sync to Caddy Now" to publish the renewed CRL.');
    return due;
  }
  if (due || config.lastSyncStatus === 'failed') {
    const result = await publishCrl();
    if (result && !result.success) console.warn(`[crl] Sync to Caddy failed, will retry: ${result.message}`);
  }
  return due;
}

export function startCrlRenewal(): void {
  const run = () =>
    checkCrlRenewal().catch((err: any) => console.error('[crl] Automatic renewal failed, will retry:', err.message));
  void run();
  setInterval(run, CHECK_INTERVAL_MS).unref();
}
