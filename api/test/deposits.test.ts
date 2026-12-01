import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import { createAssociatedTokenAccountIdempotent, depositSolIx, type StakePoolState } from '@mobiloot/shared'
import { createDepositGuard, DepositRejected, inspectDeposit, LIGHTHOUSE_PROGRAM_ID } from '../src/deposits'

const programId = new PublicKey('SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY')
const rand = () => Keypair.generate().publicKey
const pool: StakePoolState = {
  address: rand(),
  programId,
  manager: rand(),
  staker: rand(),
  stakeDepositAuthority: rand(),
  validatorList: rand(),
  reserveStake: rand(),
  poolMint: rand(),
  managerFeeAccount: rand(),
  tokenProgramId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
  totalLamports: 0n,
  poolTokenSupply: 0n,
  lastUpdateEpoch: 0n,
  epochFee: { numerator: 100n, denominator: 100n },
}
const authority = Keypair.generate()
const SOL = 1_000_000_000n

function depositTx(owner: Keypair, lamports: bigint, extra: TransactionInstruction[] = [], sign = true) {
  const tx = new VersionedTransaction(
    new TransactionMessage({
      payerKey: owner.publicKey,
      recentBlockhash: rand().toBase58(),
      instructions: [
        createAssociatedTokenAccountIdempotent(owner.publicKey, owner.publicKey, pool.poolMint),
        depositSolIx(pool, owner.publicKey, lamports, { depositAuthority: authority.publicKey }),
        ...extra,
      ],
    }).compileToV0Message(),
  )
  if (sign) tx.sign([owner])
  return tx
}

const guardDeps = { authority, stakePool: pool.address, stakePoolProgram: programId }

function rejects(fn: () => unknown, pattern: RegExp) {
  assert.throws(fn, (e: any) => e instanceof DepositRejected && pattern.test(e.message))
}

describe('inspectDeposit', () => {
  test('accepts a signed deposit from the session wallet and reads its amount', () => {
    const owner = Keypair.generate()
    assert.equal(inspectDeposit(depositTx(owner, 2n * SOL), owner.publicKey, guardDeps).lamports, 2n * SOL)
  })

  test('rejects a deposit from another wallet', () => {
    const owner = Keypair.generate()
    rejects(() => inspectDeposit(depositTx(owner, SOL), rand(), guardDeps), /fee/)
  })

  test('rejects a transaction the wallet has not signed', () => {
    const owner = Keypair.generate()
    rejects(() => inspectDeposit(depositTx(owner, SOL, [], false), owner.publicKey, guardDeps), /wallet signature/)
  })

  test('rejects any other program', () => {
    const owner = Keypair.generate()
    const transfer = SystemProgram.transfer({ fromPubkey: owner.publicKey, toPubkey: rand(), lamports: 1 })
    rejects(() => inspectDeposit(depositTx(owner, SOL, [transfer]), owner.publicKey, guardDeps), /unexpected program/)
  })

  test("accepts the Lighthouse assertion Phantom adds on mainnet", () => {
    const owner = Keypair.generate()
    const assertion = new TransactionInstruction({
      programId: LIGHTHOUSE_PROGRAM_ID,
      keys: [{ pubkey: owner.publicKey, isSigner: false, isWritable: false }],
      data: Buffer.from([4, 0, 1, 2, 3]),
    })
    assert.equal(inspectDeposit(depositTx(owner, SOL, [assertion]), owner.publicKey, guardDeps).lamports, SOL)
  })

  test('rejects a Lighthouse instruction that touches the deposit authority', () => {
    const owner = Keypair.generate()
    const assertion = new TransactionInstruction({
      programId: LIGHTHOUSE_PROGRAM_ID,
      keys: [{ pubkey: authority.publicKey, isSigner: true, isWritable: false }],
      data: Buffer.from([4]),
    })
    rejects(() => inspectDeposit(depositTx(owner, SOL, [assertion]), owner.publicKey, guardDeps), /only sign the deposit/)
  })

  test('rejects the authority signing anything else', () => {
    const owner = Keypair.generate()
    const sneaky = createAssociatedTokenAccountIdempotent(authority.publicKey, authority.publicKey, pool.poolMint)
    rejects(() => inspectDeposit(depositTx(owner, SOL, [sneaky]), owner.publicKey, guardDeps), /only sign the deposit/)
  })

  test('rejects a deposit into a different pool', () => {
    const owner = Keypair.generate()
    rejects(
      () => inspectDeposit(depositTx(owner, SOL), owner.publicKey, { ...guardDeps, stakePool: rand() }),
      /wrong stake pool/,
    )
  })

  test('rejects two deposits in one transaction', () => {
    const owner = Keypair.generate()
    const second = depositSolIx(pool, owner.publicKey, SOL, { depositAuthority: authority.publicKey })
    rejects(() => inspectDeposit(depositTx(owner, SOL, [second]), owner.publicKey, guardDeps), /one deposit/)
  })
})

describe('deposit guard', () => {
  function guard(poolLamports: bigint) {
    const sent: VersionedTransaction[] = []
    let t = 0
    const g = createDepositGuard({
      ...guardDeps,
      capLamports: 25n * SOL,
      poolLamports: async () => poolLamports,
      sendRaw: async (raw) => {
        sent.push(VersionedTransaction.deserialize(raw))
        return `sig${sent.length}`
      },
      now: () => t,
    })
    return { g, sent, tick: (ms: number) => (t += ms) }
  }

  test('co-signs and sends a deposit under the cap, keeping the wallet signature', async () => {
    const { g, sent } = guard(10n * SOL)
    const owner = Keypair.generate()
    const res = await g.submit(depositTx(owner, 5n * SOL).serialize(), owner.publicKey)
    assert.equal(res.signature, 'sig1')
    const tx = sent[0]
    const keys = tx.message.staticAccountKeys
    const sigFor = (k: PublicKey) => tx.signatures[keys.findIndex((x) => x.equals(k))]
    assert.ok(sigFor(owner.publicKey).some((b) => b !== 0))
    assert.ok(sigFor(authority.publicKey).some((b) => b !== 0))
  })

  test('refuses a deposit that would pass the cap, and says how much room is left', async () => {
    const { g, sent } = guard(24n * SOL)
    const owner = Keypair.generate()
    await assert.rejects(g.submit(depositTx(owner, 2n * SOL).serialize(), owner.publicKey), (e: any) => {
      assert.equal(e.status, 409)
      assert.match(e.message, /room for 1\.000 SOL/)
      return true
    })
    assert.equal(sent.length, 0)
  })

  test('counts unconfirmed deposits against the cap until they expire', async () => {
    const { g, tick } = guard(20n * SOL)
    const a = Keypair.generate()
    const b = Keypair.generate()
    await g.submit(depositTx(a, 4n * SOL).serialize(), a.publicKey)
    assert.equal(await g.remaining(), 1n * SOL)
    await assert.rejects(g.submit(depositTx(b, 2n * SOL).serialize(), b.publicKey), /room for 1\.000/)
    tick(121_000)
    assert.equal(await g.remaining(), 5n * SOL)
  })

  test('a full pool says so', async () => {
    const { g } = guard(25n * SOL)
    const owner = Keypair.generate()
    await assert.rejects(g.submit(depositTx(owner, SOL).serialize(), owner.publicKey), /pool is full/)
  })
})
