// Pool cap. On mainnet the stake pool's SOL deposit authority is a key only this API
// holds, so every deposit needs its co-signature. The API checks the deposit is an
// ordinary DepositSol from the signed-in wallet and that it keeps the pool under the cap,
// then signs and sends it. Withdrawals never touch this: they stay permissionless.
import { PublicKey, VersionedTransaction, type Keypair } from '@solana/web3.js'
import { ASSOCIATED_TOKEN_PROGRAM_ID, Ix } from '@mobiloot/shared'
import nacl from 'tweetnacl'

const COMPUTE_BUDGET_PROGRAM_ID = new PublicKey('ComputeBudget111111111111111111111111111111')
/**
 * Lighthouse: an assertion-only program that Phantom (and other wallets) add to mainnet
 * transactions so they fail if the outcome differs from the wallet's preview. It reads
 * accounts and can only make a transaction fail; it cannot move funds.
 */
export const LIGHTHOUSE_PROGRAM_ID = new PublicKey('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95')
/** Stake pool instructions a deposit transaction may carry: the permissionless refresh, then the deposit. */
const ALLOWED_POOL_IXS = new Set<number>([
  Ix.UpdateValidatorListBalance,
  Ix.UpdateStakePoolBalance,
  Ix.CleanupRemovedValidatorEntries,
  Ix.DepositSol,
])
/** A blockhash lives about 60-90 s; count a sent deposit against the cap until then. */
const PENDING_MS = 120_000

export class DepositRejected extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export interface DepositGuardDeps {
  authority: Keypair
  capLamports: bigint
  stakePool: PublicKey
  stakePoolProgram: PublicKey
  /** The pool's total SOL right now. */
  poolLamports(): Promise<bigint>
  sendRaw(raw: Uint8Array): Promise<string>
  now?: () => number
}

export interface DepositCheck {
  lamports: bigint
}

/**
 * Checks that `tx` is a plain lootSOL deposit by `owner` that needs only our signature,
 * and returns its amount. Throws DepositRejected otherwise.
 */
export function inspectDeposit(
  tx: VersionedTransaction,
  owner: PublicKey,
  deps: Pick<DepositGuardDeps, 'authority' | 'stakePool' | 'stakePoolProgram'>,
): DepositCheck {
  const reject = (why: string) => {
    throw new DepositRejected(400, `Not an allowed deposit: ${why}`)
  }
  const msg = tx.message
  if (msg.addressTableLookups.length > 0) reject('address lookup tables are not accepted')
  const keys = msg.staticAccountKeys
  const authority = deps.authority.publicKey
  if (!keys[0]?.equals(owner)) reject('the signed-in wallet must pay the fee')
  if (keys[0].equals(authority)) reject('bad fee payer')

  // The wallet must already have signed, so we never broadcast something it didn't approve.
  const ownerSig = tx.signatures[0]
  if (!ownerSig || !nacl.sign.detached.verify(msg.serialize(), ownerSig, owner.toBytes()))
    reject('missing the wallet signature')

  const authorityIndex = keys.findIndex((k) => k.equals(authority))
  if (authorityIndex < 0 || authorityIndex >= msg.header.numRequiredSignatures)
    reject('the deposit authority is not a signer')

  let lamports: bigint | undefined
  for (const ix of msg.compiledInstructions) {
    const program = keys[ix.programIdIndex]
    const accounts = ix.accountKeyIndexes.map((i) => keys[i])
    const usesAuthority = ix.accountKeyIndexes.includes(authorityIndex)
    if (
      program.equals(COMPUTE_BUDGET_PROGRAM_ID) ||
      program.equals(ASSOCIATED_TOKEN_PROGRAM_ID) ||
      program.equals(LIGHTHOUSE_PROGRAM_ID)
    ) {
      if (usesAuthority) reject('the deposit authority may only sign the deposit')
      continue
    }
    if (!program.equals(deps.stakePoolProgram)) reject(`unexpected program ${program.toBase58()}`)
    const kind = ix.data[0]
    if (!ALLOWED_POOL_IXS.has(kind)) reject(`unexpected stake pool instruction ${kind}`)
    if (!accounts[0]?.equals(deps.stakePool)) reject('wrong stake pool')
    if (kind !== Ix.DepositSol) {
      if (usesAuthority) reject('the deposit authority may only sign the deposit')
      continue
    }
    if (lamports !== undefined) reject('one deposit per transaction')
    if (ix.data.length !== 9) reject('bad deposit data')
    if (!accounts[3]?.equals(owner)) reject('the deposit must come from the signed-in wallet')
    if (accounts.length !== 11 || !accounts[10].equals(authority)) reject('the deposit must name the deposit authority')
    if (ix.accountKeyIndexes.indexOf(authorityIndex) !== 10) reject('the deposit authority may only sign the deposit')
    lamports = Buffer.from(ix.data).readBigUInt64LE(1)
  }
  if (lamports === undefined || lamports <= 0n) reject('no deposit found')
  return { lamports: lamports! }
}

export function createDepositGuard(deps: DepositGuardDeps) {
  const now = deps.now ?? Date.now
  const pending: { lamports: bigint; until: number }[] = []
  let queue: Promise<unknown> = Promise.resolve()

  const pendingLamports = () => {
    const t = now()
    while (pending.length && pending[0].until <= t) pending.shift()
    return pending.reduce((sum, p) => sum + p.lamports, 0n)
  }

  /** SOL that can still go in, counting deposits sent but maybe not yet confirmed. */
  async function remaining(): Promise<bigint> {
    const left = deps.capLamports - (await deps.poolLamports()) - pendingLamports()
    return left > 0n ? left : 0n
  }

  /** Validates, co-signs and sends a wallet-signed deposit. One at a time, so the cap holds. */
  function submit(serialized: Uint8Array, owner: PublicKey): Promise<{ signature: string; lamports: bigint }> {
    const run = async () => {
      let tx: VersionedTransaction
      try {
        tx = VersionedTransaction.deserialize(serialized)
      } catch {
        throw new DepositRejected(400, 'Not an allowed deposit: could not read the transaction')
      }
      const { lamports } = inspectDeposit(tx, owner, deps)
      const left = await remaining()
      if (lamports > left) {
        const sol = (Number(left) / 1e9).toFixed(3)
        throw new DepositRejected(
          409,
          left === 0n
            ? 'The Mobiloot pilot pool is full right now. Withdrawals are unaffected.'
            : `The Mobiloot pilot pool has room for ${sol} SOL more. Try a smaller amount.`,
        )
      }
      tx.sign([deps.authority])
      const signature = await deps.sendRaw(tx.serialize())
      pending.push({ lamports, until: now() + PENDING_MS })
      return { signature, lamports }
    }
    const result = queue.then(run, run)
    queue = result.catch(() => undefined)
    return result
  }

  return { remaining, submit, capLamports: deps.capLamports, authority: deps.authority.publicKey }
}

export type DepositGuard = ReturnType<typeof createDepositGuard>
