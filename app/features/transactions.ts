// Builds, simulates, signs (via Mobile Wallet Adapter) and confirms the three user
// transactions: deposit SOL for lootSOL, withdraw SOL, and activate the plan.
import { useQueryClient } from '@tanstack/react-query'
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import { useMobileWallet } from '@wallet-ui/react-native-web3js'
import { Buffer } from 'buffer'
import * as Haptics from 'expo-haptics'
import { useCallback, useState } from 'react'
import {
  activateIx,
  associatedTokenAddress,
  createAssociatedTokenAccountIdempotent,
  depositSolIx,
  fetchStakePool,
  refreshIxs,
  withdrawSolIx,
  mobilootErrorMessage,
} from '@mobiloot/shared'
import { api } from './api'
import { useMobiloot } from './config'
import { withForegroundRetry } from './foreground'
import { describeWalletError, useSession } from './session'

export type TxStep = 'idle' | 'preparing' | 'wallet' | 'confirming' | 'done' | 'error'

export interface TxState {
  step: TxStep
  kind?: 'deposit' | 'withdraw' | 'activate'
  signature?: string
  error?: string
}

export function useTransactions() {
  const { connection, stakePool, mobilootProgram, config } = useMobiloot()
  const wallet = useMobileWallet()
  const { address, token } = useSession()
  const queryClient = useQueryClient()
  const [state, setState] = useState<TxState>({ step: 'idle' })

  const run = useCallback(
    async (
      kind: TxState['kind'],
      build: (owner: PublicKey) => Promise<TransactionInstruction[]>,
      /** The API co-signs and sends it (capped pool deposits). */
      viaApi = false,
    ) => {
      if (!address || state.step === 'preparing' || state.step === 'wallet' || state.step === 'confirming') return
      const owner = new PublicKey(address)
      setState({ step: 'preparing', kind })
      try {
        const ixs = await build(owner)
        const { context, value: blockhash } = await connection.getLatestBlockhashAndContext()
        const compile = (instructions: TransactionInstruction[]) =>
          new VersionedTransaction(
            new TransactionMessage({
              payerKey: owner,
              recentBlockhash: blockhash.blockhash,
              instructions,
            }).compileToV0Message(),
          )
        let tx = compile(ixs)
        // Catch program errors before bothering the wallet.
        const sim = await connection.simulateTransaction(tx, { sigVerify: false })
        if (sim.value.err) throw Object.assign(new Error(JSON.stringify(sim.value.err)), { logs: sim.value.logs ?? [] })
        if (config.cluster === 'mainnet-beta') {
          // Size the compute limit to what it used and add a modest priority fee, so it
          // lands promptly when mainnet is busy. The fee stays well under 0.0001 SOL.
          const units = Math.ceil((sim.value.unitsConsumed ?? 200_000) * 1.2) + 1_000
          tx = compile([
            ComputeBudgetProgram.setComputeUnitLimit({ units }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: await priorityFee(connection) }),
            ...ixs,
          ])
        }

        setState({ step: 'wallet', kind })
        let signature: string
        if (viaApi) {
          const signed = await wallet.signTransaction(tx)
          const res = await api<{ signature: string }>('/v1/deposits', {
            method: 'POST',
            token,
            body: { transaction: Buffer.from(signed.serialize()).toString('base64') },
          })
          signature = res.signature
        } else if (config.cluster !== 'mainnet-beta') {
          // Wallets can't reach a laptop validator, and some (the Seeker's own) only send to
          // mainnet, so off mainnet the wallet just signs and we send it ourselves.
          const signed = await wallet.signTransaction(tx)
          // Resending the same signed transaction is harmless; see foreground.ts.
          signature = await withForegroundRetry(() => connection.sendRawTransaction(signed.serialize()))
        } else {
          signature = await wallet.signAndSendTransaction(tx, context.slot)
        }

        setState({ step: 'confirming', kind, signature })
        await confirmByPolling(connection, signature, blockhash.lastValidBlockHeight)

        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
        setState({ step: 'done', kind, signature })
        await Promise.all(['me', 'balance', 'pool', 'capacity'].map((k) => queryClient.invalidateQueries({ queryKey: [k] })))
        return signature
      } catch (e: any) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
        setState({ step: 'error', kind, error: describeTxError(e) })
      }
    },
    [address, token, state.step, connection, config.cluster, wallet, queryClient],
  )

  const deposit = useCallback(
    (lamports: bigint) =>
      run('deposit', async (owner) => {
        const pool = await fetchStakePool(connection, stakePool)
        const depositAuthority = config.deposits ? new PublicKey(config.deposits.authority) : undefined
        return [
          ...(await refreshIxs(connection, pool)),
          createAssociatedTokenAccountIdempotent(owner, owner, pool.poolMint),
          depositSolIx(pool, owner, lamports, { depositAuthority }),
        ]
      }, Boolean(config.deposits)),
    [run, connection, stakePool, config.deposits],
  )

  const withdraw = useCallback(
    (poolTokens: bigint) =>
      run('withdraw', async (owner) => {
        const pool = await fetchStakePool(connection, stakePool)
        return [...(await refreshIxs(connection, pool)), withdrawSolIx(pool, owner, poolTokens)]
      }),
    [run, connection, stakePool],
  )

  const activate = useCallback(
    (period: bigint) =>
      run('activate', async (owner) => {
        const pool = await fetchStakePool(connection, stakePool)
        return [
          // The program values lootSOL at the pool's rate, which must be current.
          ...(await refreshIxs(connection, pool)),
          activateIx({
            owner,
            stakePool,
            holderTokens: associatedTokenAddress(owner, pool.poolMint),
            period,
            programId: mobilootProgram,
          }),
        ]
      }),
    [run, connection, stakePool, mobilootProgram],
  )

  const reset = useCallback(() => setState({ step: 'idle' }), [])
  return { state, deposit, withdraw, activate, reset }
}

/** Median recent priority fee (micro-lamports per CU), clamped to a sane range. */
async function priorityFee(connection: Connection): Promise<number> {
  try {
    const fees = (await connection.getRecentPrioritizationFees()).map((f) => f.prioritizationFee).sort((a, b) => a - b)
    const median = fees.length ? fees[Math.floor(fees.length / 2)] : 0
    return Math.min(Math.max(median, 10_000), 200_000)
  } catch {
    return 50_000
  }
}

/**
 * Polls signature status over HTTP instead of web3.js's websocket subscription, which is
 * unreliable on mobile networks and unavailable through adb port forwarding.
 */
async function confirmByPolling(connection: Connection, signature: string, lastValidBlockHeight: number) {
  // The first poll often runs while a full-screen wallet still has us in the background
  // (see foreground.ts), so every read here waits for the foreground and retries.
  for (;;) {
    const { value } = await withForegroundRetry(() => connection.getSignatureStatuses([signature]))
    const status = value[0]
    if (status?.err) throw new Error(JSON.stringify(status.err))
    if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') return
    if ((await withForegroundRetry(() => connection.getBlockHeight('confirmed'))) > lastValidBlockHeight) {
      throw new Error('Transaction expired: blockhash expired before confirmation')
    }
    await new Promise((r) => setTimeout(r, 800))
  }
}

function describeTxError(e: any): string {
  const programError = mobilootErrorMessage(e)
  if (programError) return programError
  const logs: string[] = e?.logs ?? []
  const text = String(e?.message ?? e) + logs.join(' ')
  if (/already in use/.test(text)) return 'Your plan is already active for this period.'
  if (/insufficient (funds|lamports)|0x1\b/.test(text)) return 'Not enough SOL to cover this and the network fee.'
  if (/SolWithdrawalTooLarge|0x19\b|reserve/i.test(text))
    return "The pool's instant-withdrawal reserve is low. Try a smaller amount."
  return describeWalletError(e)
}
