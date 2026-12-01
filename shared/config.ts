// Public, per-cluster deployment addresses written by `npm run pool:setup`.
export interface ClusterConfig {
  cluster: 'localnet' | 'devnet' | 'mainnet-beta'
  rpcUrl: string
  stakePoolProgram: string
  stakePool: string
  poolMint: string
  reserveStake: string
  validatorList: string
  treasury: string
  treasuryFeeAccount: string
  validatorVotes: string[]
  mobilootProgram?: string
  /**
   * Must co-sign every SOL deposit (the Mobiloot API holds it and enforces the pool
   * cap). Unset means deposits are open, as on the test clusters.
   */
  depositAuthority?: string
}
