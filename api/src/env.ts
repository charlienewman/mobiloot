import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import type { ClusterConfig } from '@mobiloot/shared'

const ROOT = path.resolve(import.meta.dirname, '../..')

const Env = z.object({
  CLUSTER: z.enum(['localnet', 'devnet', 'mainnet-beta']).default('localnet'),
  PORT: z.coerce.number().default(8787),
  HOST: z.string().default('0.0.0.0'),
  /** Set when running behind a reverse proxy so rate limits see real client IPs. */
  TRUST_PROXY: z.coerce.boolean().default(false),
  RPC_URL: z.string().optional(),
  /** Domain the sign-in message is bound to. */
  SIGN_IN_DOMAIN: z.string().default('mobiloot.com'),
  DB_PATH: z.string().default(path.join(ROOT, 'api/data/mobiloot.db')),
  // Live eSIMs (Shaka Nexus). Unset SHAKA_API_KEY and everyone gets the mock provider.
  SHAKA_BASE_URL: z.string().default('https://nexus.shaka.tel/api/v0-0-0'),
  SHAKA_API_KEY: z.string().optional(),
  SHAKA_WEBHOOK_SECRET: z.string().optional(),
  /** Public HTTPS URL of this API's /v1/webhooks/shaka, sent with each journey. */
  SHAKA_WEBHOOK_URL: z.string().optional(),
  /** Provider plan behind Mobiloot's plan (from GET /data/plans/). */
  SHAKA_PLAN_ID: z.coerce.number().int().positive().default(58),
  /** Namespace for every Shaka reference; defaults to mobiloot-<cluster>. */
  SHAKA_REFERENCE_PREFIX: z.string().optional(),
  /** true matches Shaka's pre-activated eSIMs, so new lines activate in seconds. */
  SHAKA_ADULT_SERVICES: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Wallets (comma or space separated) that get real eSIMs; everyone else gets the mock. */
  LIVE_ESIM_WALLETS: z.string().optional(),
  /**
   * Wallets (comma or space separated) that may order an eSIM without staking, for
   * testing provisioning on its own. Their lines are never suspended for low stake.
   */
  TEST_GRANT_WALLETS: z.string().optional(),
  /** Keypair that pays for permissionless pool updates. Unset disables the crank. */
  CRANK_KEYPAIR: z.string().optional(),
  /** The same keypair as a JSON byte array, for hosts that only take env vars (Railway). */
  CRANK_KEYPAIR_JSON: z.string().optional(),
  /**
   * The pool's SOL deposit authority as a JSON byte array. Required when the cluster
   * config names a depositAuthority (mainnet): the API co-signs deposits under the cap.
   */
  DEPOSIT_AUTHORITY_JSON: z.string().optional(),
  /** Most SOL the pool may hold before deposits are refused (pilot risk limit). */
  POOL_CAP_SOL: z.coerce.number().positive().default(25),
  SOL_USD_FALLBACK: z.coerce.number().default(150),
  /** Dollars per pound, for valuing USD-priced SOL yield against the GBP plan price. */
  GBP_USD: z.coerce.number().positive().default(1.33),
  MAINNET_RPC_URL: z.string().default('https://api.mainnet-beta.solana.com'),
  /** Mainnet-like staking yield used where a test cluster cannot measure one. */
  REFERENCE_APY: z.coerce.number().default(0.068),
})

export const env = Env.parse(process.env)

export const cluster: ClusterConfig = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'config', `${env.CLUSTER}.json`), 'utf8'),
)
export const rpcUrl = env.RPC_URL ?? cluster.rpcUrl

function crankKeypairPath(): string | undefined {
  if (env.CRANK_KEYPAIR) return env.CRANK_KEYPAIR.replace(/^~/, os.homedir())
  return env.CLUSTER === 'localnet' ? path.join(os.homedir(), '.config/solana/id.json') : undefined
}

/** The crank's secret key bytes, from CRANK_KEYPAIR_JSON or the CRANK_KEYPAIR file. */
export function crankSecretKey(): Uint8Array | undefined {
  if (env.CRANK_KEYPAIR_JSON) return Uint8Array.from(JSON.parse(env.CRANK_KEYPAIR_JSON))
  const file = crankKeypairPath()
  if (!file || !fs.existsSync(file)) return undefined
  return Uint8Array.from(JSON.parse(fs.readFileSync(file, 'utf8')))
}

/** The deposit authority keypair's secret, checked against the cluster config. */
export function depositAuthoritySecretKey(): Uint8Array | undefined {
  if (!cluster.depositAuthority) return undefined
  if (!env.DEPOSIT_AUTHORITY_JSON)
    throw new Error(`config/${env.CLUSTER}.json names a depositAuthority; set DEPOSIT_AUTHORITY_JSON`)
  return Uint8Array.from(JSON.parse(env.DEPOSIT_AUTHORITY_JSON))
}
