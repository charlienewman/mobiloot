import { Connection, PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js'
import { Buffer } from 'buffer'
import {
  configAddress,
  decodeConfig,
  decodeEntitlement,
  entitlementAddress,
  fetchStakePool,
  periodAt,
  poolTokensToLamports,
  type Entitlement,
  type MobilootConfig,
} from '@mobiloot/shared'
import { cluster, rpcUrl } from './env'

export const connection = new Connection(rpcUrl, 'confirmed')
export const programId = new PublicKey(cluster.mobilootProgram!)
export const stakePoolAddress = new PublicKey(cluster.stakePool)

export async function fetchMobilootConfig(): Promise<MobilootConfig> {
  const info = await connection.getAccountInfo(configAddress(programId))
  if (!info) throw new Error('mobiloot config not initialized')
  return decodeConfig(Buffer.from(info.data))
}

export async function currentPeriod(config: MobilootConfig): Promise<bigint> {
  return periodAt(config, await clusterTime())
}

/**
 * The cluster's unix time from the Clock sysvar, which is exactly what the program reads.
 * (getBlockTime on the newest slot fails on mainnet whenever that block is skipped or not
 * yet available.) Falls back to local time, which is within seconds of it.
 */
export async function clusterTime(): Promise<number> {
  try {
    const info = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY)
    // Clock: slot u64, epoch_start_timestamp i64, epoch u64, leader_schedule_epoch u64, unix_timestamp i64
    if (info && info.data.length >= 40) return Number(Buffer.from(info.data).readBigInt64LE(32))
  } catch {
    // fall through
  }
  return Math.floor(Date.now() / 1000)
}

export async function fetchEntitlement(owner: PublicKey, period: bigint): Promise<Entitlement | undefined> {
  const address = entitlementAddress(owner, period, programId)
  const info = await connection.getAccountInfo(address)
  if (!info || !info.owner.equals(programId)) return undefined
  return decodeEntitlement(address, Buffer.from(info.data))
}

/** lootSOL held by `owner` and its SOL value at the pool's current rate. */
export async function fetchHoldings(owner: PublicKey) {
  const pool = await fetchStakePool(connection, stakePoolAddress)
  // Every lootSOL account the wallet owns counts, matching what the program accepts.
  const { value } = await connection.getParsedTokenAccountsByOwner(owner, { mint: pool.poolMint })
  const poolTokens = value.reduce((sum, a) => sum + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n)
  return { pool, poolTokens, stakeLamports: poolTokensToLamports(pool, poolTokens) }
}
