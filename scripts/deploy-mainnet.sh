#!/usr/bin/env bash
# Mainnet pilot deployment: mobiloot program, capped lootSOL pool, program config.
#
# Keys (generated on first run, all in keys/mainnet-beta/, back them up):
#   deployer.json           pays for everything; program upgrade authority and config admin
#   treasury.json           pool manager and staker; receives the 100% epoch fee as lootSOL
#   deposit-authority.json  must co-sign every deposit; goes to the API as DEPOSIT_AUTHORITY_JSON
#   crank.json              pays the per-epoch pool update fees; goes to the API as CRANK_KEYPAIR_JSON
#
# Fund the deployer first (the script prints its address and stops if it is short):
#   program rent ~2.2 SOL (plus ~2.2 SOL for the upload buffer, refunded at the end),
#   SEED_SOL (default 1) of seed liquidity, which comes back as lootSOL (adding a validator
#   moves ~0.5 SOL of it into stake), and small account rents.
#
#   RPC_URL=<mainnet RPC> ./scripts/deploy-mainnet.sh
# Re-runnable: each step skips work that is already done.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export CLUSTER=mainnet-beta
export RPC_URL="${RPC_URL:-https://api.mainnet-beta.solana.com}"
KEYS="$ROOT/keys/mainnet-beta"
mkdir -p "$KEYS" && chmod 700 "$KEYS"
for k in deployer treasury deposit-authority crank; do
  [[ -f "$KEYS/$k.json" ]] || solana-keygen new --no-bip39-passphrase --silent -o "$KEYS/$k.json"
  chmod 600 "$KEYS/$k.json"
done
DEPLOYER="$KEYS/deployer.json"
export PAYER="$DEPLOYER"
PROGRAM_KEYPAIR="$ROOT/keys/program/mobiloot-keypair.json"
PROGRAM_ID=$(solana address -k "$PROGRAM_KEYPAIR")
SO="$ROOT/anchor/target/deploy/mobiloot.so"
export SEED_SOL="${SEED_SOL:-1}" RESERVE_BUFFER_SOL="${RESERVE_BUFFER_SOL:-0.25}"
export MIN_STAKE_SOL="${MIN_STAKE_SOL:-0.5}" LOCK_DEPOSITS=1

echo "deployer $(solana address -k "$DEPLOYER")  balance $(solana balance -u "$RPC_URL" -k "$DEPLOYER")"
echo "crank    $(solana address -k "$KEYS/crank.json")  (send it ~0.05 SOL for pool update fees)"
echo "program  $PROGRAM_ID"

# 0. Enough SOL? Program rent, an equal-sized upload buffer (refunded), the seed, and slack.
SO_BYTES=$(stat -c %s "$SO")
# The upload buffer is refunded before the pool is seeded, so the peak is the larger of the two.
NEED=$(python3 -c "r=($SO_BYTES+128+45)*6960/1e9; print(round(max(2*r, r + $SEED_SOL + 0.05) + 0.1, 3))")
HAVE=$(solana balance -u "$RPC_URL" -k "$DEPLOYER" | awk '{print $1}')
if ! solana program show -u "$RPC_URL" "$PROGRAM_ID" >/dev/null 2>&1 && python3 -c "import sys; sys.exit(0 if $HAVE < $NEED else 1)"; then
  echo "Deployer has $HAVE SOL; needs about $NEED SOL for the first run. Fund it and re-run." >&2
  exit 1
fi

# 1. Program, with the deployer as upgrade authority (move it to a multisig later).
if ! solana program show -u "$RPC_URL" "$PROGRAM_ID" >/dev/null 2>&1; then
  solana program deploy -u "$RPC_URL" "$SO" --program-id "$PROGRAM_KEYPAIR" \
    --keypair "$DEPLOYER" --upgrade-authority "$DEPLOYER" --with-compute-unit-price 50000 --max-sign-attempts 20
else
  echo "program $PROGRAM_ID already deployed"
fi

# 2. Validator: low commission, voting, and outside the superminority, unless VOTES is given.
if [[ -z "${VOTES:-}" ]]; then
  VOTES=$(curl -s "$RPC_URL" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getVoteAccounts"}' | python3 -c '
import json,sys
cur=json.load(sys.stdin)["result"]["current"]
cur.sort(key=lambda a:-a["activatedStake"]); total=sum(a["activatedStake"] for a in cur); acc=0; rest=[]
for a in cur:
    acc+=a["activatedStake"]
    if acc>total/3 and a["commission"]<=5 and a["epochVoteAccount"]: rest.append(a)
print(rest[0]["votePubkey"])')
  echo "delegating to $VOTES (set VOTES to choose)"
fi
export VOTES

# 3. Pool (locked to the deposit authority), then the program config pointing at it.
npm run -s pool:setup
npm -s -w ops run setup:program
echo
echo "Done. Public addresses are in config/mainnet-beta.json (commit it)."
echo "API: CLUSTER=mainnet-beta, DEPOSIT_AUTHORITY_JSON=\$(cat $KEYS/deposit-authority.json),"
echo "     CRANK_KEYPAIR_JSON=\$(cat $KEYS/crank.json), POOL_CAP_SOL=25."
