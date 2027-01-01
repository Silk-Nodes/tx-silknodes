import { SigningStargateClient, StargateClient } from "@cosmjs/stargate";
import type { WalletState, Delegation, UnbondingDelegation } from "./types";
import {
  COREUM_CHAIN_INFO,
  CHAIN_ID,
  DENOM,
  COIN_DECIMALS,
  PRIMARY_LCD,
  lcdGet,
  pickRpc,
  suggestChainToKeplr,
} from "./chain-config";


/**
 * Offline signer for the connected account, Amino when the key is on a Ledger.
 *
 * Reported by a delegator on 2026-09-22, trying to add to their stake:
 *
 *   Incompatible Signing Requested
 *   Error: SIGN_MODE_DIRECT can't be signed on Ledger.
 *   Contact the web app provider to fix this issue.
 *
 * Ledger's Cosmos app cannot sign SIGN_MODE_DIRECT. Direct mode signs an
 * opaque protobuf blob, and the device will not put its key to bytes it
 * cannot render on its own screen, which is the whole point of the device.
 * It signs SIGN_MODE_LEGACY_AMINO_JSON, where the payload is JSON the screen
 * can show.
 *
 * getOfflineSigner returns a signer that offers both modes, and CosmJS then
 * prefers direct, so every staking action on this site was unsignable on a
 * Ledger. Not a degraded path, a hard stop at the confirmation step, and it
 * would have applied to delegate, undelegate, redelegate, claim and vote.
 *
 * getOfflineSignerOnlyAmino offers amino alone, so CosmJS has no choice to
 * get wrong. It is used only for Ledger accounts: amino is the older encoding
 * and there is no reason to put software-key users on it.
 *
 * getKey is the detection, and it needs enable() to have run first.
 * isNanoLedger is already in our Keplr type definition, and both Keplr and
 * Leap set it.
 */
async function getSigner(provider: KeplrLikeWallet): Promise<any> {
  let isLedger = false;
  try {
    isLedger = (await provider.getKey(CHAIN_ID)).isNanoLedger === true;
  } catch (err) {
    // A wallet that cannot answer getKey still has to be able to sign, so
    // fall through to the direct signer rather than blocking the action.
    // Software keys are the common case and they sign either way.
    console.warn("Could not read key info, assuming a software key:", err);
  }
  return isLedger
    ? provider.getOfflineSignerOnlyAmino(CHAIN_ID)
    : provider.getOfflineSigner(CHAIN_ID);
}

function toDisplay(amount: string | number): number {
  return parseInt(String(amount)) / Math.pow(10, COIN_DECIMALS);
}

const INITIAL_STATE: WalletState = {
  connected: false,
  address: "",
  balance: 0,
  stakedAmount: 0,
  rewards: 0,
  delegations: [],
  unbondingDelegations: [],
  walletType: "",
};

// ── Validator moniker cache ──
let validatorMonikerCache: Record<string, string> = {};
let monikerCacheLoaded = false;

async function loadValidatorMonikers(): Promise<void> {
  if (monikerCacheLoaded) return;
  try {
    let allValidators: any[] = [];
    let nextKey: string | null = null;
    do {
      const url: string = nextKey
        ? `${PRIMARY_LCD}/cosmos/staking/v1beta1/validators?pagination.limit=200&pagination.key=${encodeURIComponent(nextKey)}`
        : `${PRIMARY_LCD}/cosmos/staking/v1beta1/validators?pagination.limit=200`;
      const res = await fetch(url);
      const data = await res.json();
      allValidators = allValidators.concat(data.validators || []);
      nextKey = data.pagination?.next_key || null;
    } while (nextKey);

    for (const v of allValidators) {
      if (v.operator_address && v.description?.moniker) {
        validatorMonikerCache[v.operator_address] = v.description.moniker;
      }
    }
    monikerCacheLoaded = true;
  } catch (err) {
    console.error("Failed to load validator monikers:", err);
  }
}

function resolveMoniker(valAddr: string): string {
  return validatorMonikerCache[valAddr] || valAddr.slice(0, 12) + "...";
}

// ── Detect available wallets ──
export function getAvailableWallets(): { keplr: boolean; leap: boolean; cosmostation: boolean } {
  if (typeof window === "undefined") return { keplr: false, leap: false, cosmostation: false };
  return {
    keplr: !!(window as any).keplr,
    leap: !!(window as any).leap,
    cosmostation: !!(window as any).cosmostation,
  };
}

// ── Get wallet provider (Keplr, Leap, or Cosmostation) ──
function getWalletProvider(type: "keplr" | "leap" | "cosmostation") {
  if (typeof window === "undefined") return null;
  if (type === "leap") return (window as any).leap;
  if (type === "cosmostation") {
    // Cosmostation exposes a Keplr-compatible provider
    const cosmostation = (window as any).cosmostation;
    if (cosmostation?.providers?.keplr) return cosmostation.providers.keplr;
    // Fallback: some versions expose it directly
    return cosmostation;
  }
  return (window as any).keplr;
}

/**
 * Connect wallet (Keplr or Leap) and return wallet state
 */
export async function connectWallet(walletType: "keplr" | "leap" | "cosmostation" = "keplr"): Promise<WalletState> {
  if (typeof window === "undefined") {
    throw new Error("Window not available");
  }

  const provider = getWalletProvider(walletType);
  if (!provider) {
    const name = walletType === "cosmostation" ? "Cosmostation" : walletType === "leap" ? "Leap" : "Keplr";
    throw new Error(
      `${name} wallet not found. Please install the ${name} browser extension.`
    );
  }

  // Suggest chain (both Keplr and Leap support experimentalSuggestChain)
  try {
    await provider.experimentalSuggestChain(COREUM_CHAIN_INFO as any);
  } catch (err) {
    console.warn("Chain suggest failed (may already be added):", err);
  }

  // Enable chain
  await provider.enable(CHAIN_ID);

  // Get offline signer
  const offlineSigner = await getSigner(provider);
  const accounts = await offlineSigner.getAccounts();

  if (!accounts.length) {
    throw new Error(`No accounts found in ${walletType === "leap" ? "Leap" : "Keplr"}`);
  }

  const address = accounts[0].address;

  // Load validator monikers for name resolution
  await loadValidatorMonikers();

  // Parallel fetch: balance, delegations, rewards, unbonding
  const [balance, delegations, unbondingDelegations] = await Promise.all([
    fetchBalance(address),
    fetchDelegations(address),
    fetchUnbondingDelegations(address),
  ]);

  const stakedAmount = delegations.reduce((sum, d) => sum + d.amount, 0);
  const rewards = delegations.reduce((sum, d) => sum + d.rewards, 0);

  // Persist wallet type for auto-reconnect
  try {
    localStorage.setItem("tx-wallet-type", walletType);
    localStorage.setItem("tx-wallet-connected", "true");
  } catch {}

  return {
    connected: true,
    address,
    balance,
    stakedAmount,
    rewards,
    delegations,
    unbondingDelegations,
    walletType,
  };
}

// Legacy alias
export async function connectKeplr(): Promise<WalletState> {
  return connectWallet("keplr");
}

/**
 * Fetch available balance
 */
async function fetchBalance(address: string): Promise<number> {
  // RPC first (one host), then the LCD pool. Returning 0 on failure told the
  // reader they held nothing, which is a different statement from "we could
  // not ask"; this now throws and lets the caller say so.
  try {
    const client = await StargateClient.connect(await pickRpc());
    const balanceResult = await client.getBalance(address, DENOM);
    client.disconnect();
    return toDisplay(balanceResult.amount);
  } catch {
    const res = await lcdGet(`/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${DENOM}`);
    const data = await res.json();
    return toDisplay(data?.balance?.amount || "0");
  }
}

/**
 * Fetch delegations and rewards via LCD with moniker resolution
 */
async function fetchDelegations(address: string): Promise<Delegation[]> {
  try {
    const [delRes, rewRes] = await Promise.all([
      lcdGet(`/cosmos/staking/v1beta1/delegations/${address}`),
      lcdGet(`/cosmos/distribution/v1beta1/delegators/${address}/rewards`),
    ]);

    const delData = await delRes.json();
    const rewData = await rewRes.json();

    const delegations: Delegation[] = [];
    const responses = delData.delegation_responses || [];

    for (const del of responses) {
      const valAddr = del.delegation?.validator_address || "";
      const amount = toDisplay(del.balance?.amount || "0");

      // Find matching reward
      const rewardEntry = (rewData.rewards || []).find(
        (r: any) => r.validator_address === valAddr
      );
      const rewardAmount = rewardEntry?.reward?.[0]?.amount
        ? parseFloat(rewardEntry.reward[0].amount) / Math.pow(10, COIN_DECIMALS)
        : 0;

      delegations.push({
        validatorAddress: valAddr,
        validatorMoniker: resolveMoniker(valAddr),
        amount,
        rewards: rewardAmount,
      });
    }

    return delegations.sort((a, b) => b.amount - a.amount);
  } catch (err) {
    // Deliberately rethrown. Returning [] here rendered a wallet with real
    // stake as "0 validators, 0 staked" whenever the LCD was unreachable,
    // which is wrong data presented as correct.
    console.error("Failed to fetch delegations:", err);
    throw err;
  }
}

/**
 * Fetch unbonding delegations
 */
async function fetchUnbondingDelegations(address: string): Promise<UnbondingDelegation[]> {
  try {
    const res = await lcdGet(
      `/cosmos/staking/v1beta1/delegators/${address}/unbonding_delegations`
    );
    const data = await res.json();
    const unbonding: UnbondingDelegation[] = [];

    for (const entry of data.unbonding_responses || []) {
      const valAddr = entry.validator_address || "";
      for (const e of entry.entries || []) {
        unbonding.push({
          validatorAddress: valAddr,
          validatorMoniker: resolveMoniker(valAddr),
          amount: toDisplay(e.balance || "0"),
          completionTime: e.completion_time || "",
          creationHeight: String(e.creation_height || ""),
        });
      }
    }

    return unbonding.sort((a, b) => new Date(a.completionTime).getTime() - new Date(b.completionTime).getTime());
  } catch (err) {
    console.error("Failed to fetch unbonding delegations:", err);
    return [];
  }
}

/**
 * Delegate tokens to a validator
 */
export async function delegateTokens(
  validatorAddress: string,
  amount: number,
  walletType: "keplr" | "leap" | "cosmostation" = "keplr"
): Promise<string> {
  const provider = getWalletProvider(walletType);
  if (!provider) throw new Error(`${walletType} not available`);

  await provider.enable(CHAIN_ID);
  const offlineSigner = await getSigner(provider);
  const accounts = await offlineSigner.getAccounts();
  const address = accounts[0].address;

  const client = await SigningStargateClient.connectWithSigner(
    await pickRpc(),
    offlineSigner
  );

  const amountInMicro = Math.floor(amount * Math.pow(10, COIN_DECIMALS));

  const result = await client.delegateTokens(
    address,
    validatorAddress,
    { denom: DENOM, amount: String(amountInMicro) },
    {
      amount: [{ denom: DENOM, amount: "25000" }],
      gas: "250000",
    },
    "Delegated via tx.silknodes.io"
  );

  client.disconnect();
  return result.transactionHash;
}

/**
 * Undelegate tokens from a validator
 */
export async function undelegateTokens(
  validatorAddress: string,
  amount: number,
  walletType: "keplr" | "leap" | "cosmostation" = "keplr"
): Promise<string> {
  const provider = getWalletProvider(walletType);
  if (!provider) throw new Error(`${walletType} not available`);

  await provider.enable(CHAIN_ID);
  const offlineSigner = await getSigner(provider);
  const accounts = await offlineSigner.getAccounts();
  const address = accounts[0].address;

  const client = await SigningStargateClient.connectWithSigner(
    await pickRpc(),
    offlineSigner
  );

  const amountInMicro = Math.floor(amount * Math.pow(10, COIN_DECIMALS));

  const result = await client.undelegateTokens(
    address,
    validatorAddress,
    { denom: DENOM, amount: String(amountInMicro) },
    {
      amount: [{ denom: DENOM, amount: "25000" }],
      gas: "300000",
    },
    "Undelegated via tx.silknodes.io"
  );

  client.disconnect();

  if (result.code !== 0) {
    throw new Error(`Undelegation failed: ${result.rawLog}`);
  }

  return result.transactionHash;
}

/**
 * Cancel an in-progress unbonding delegation. The tokens are returned to the
 * delegation with the same validator, preserving PSE score (vs full unbonding
 * which resets it). Requires the original creation_height of the unbonding entry.
 */
export async function cancelUnbondingTokens(
  validatorAddress: string,
  amount: number,
  creationHeight: string,
  walletType: "keplr" | "leap" | "cosmostation" = "keplr"
): Promise<string> {
  const provider = getWalletProvider(walletType);
  if (!provider) throw new Error(`${walletType} not available`);

  await provider.enable(CHAIN_ID);
  const offlineSigner = await getSigner(provider);
  const accounts = await offlineSigner.getAccounts();
  const address = accounts[0].address;

  const client = await SigningStargateClient.connectWithSigner(
    await pickRpc(),
    offlineSigner
  );

  const amountInMicro = Math.floor(amount * Math.pow(10, COIN_DECIMALS));

  const msg = {
    typeUrl: "/cosmos.staking.v1beta1.MsgCancelUnbondingDelegation",
    value: {
      delegatorAddress: address,
      validatorAddress,
      amount: { denom: DENOM, amount: String(amountInMicro) },
      creationHeight: BigInt(creationHeight),
    },
  };

  const result = await client.signAndBroadcast(
    address,
    [msg],
    {
      amount: [{ denom: DENOM, amount: "25000" }],
      gas: "300000",
    },
    "Cancelled unbonding via tx.silknodes.io"
  );

  client.disconnect();

  if (result.code !== 0) {
    throw new Error(`Cancel unbonding failed: ${result.rawLog}`);
  }

  return result.transactionHash;
}

/**
 * Claim all staking rewards
 */
export async function claimAllRewards(
  delegations: Delegation[],
  walletType: "keplr" | "leap" | "cosmostation" = "keplr"
): Promise<string> {
  const provider = getWalletProvider(walletType);
  if (!provider) throw new Error(`${walletType} not available`);

  await provider.enable(CHAIN_ID);
  const offlineSigner = await getSigner(provider);
  const accounts = await offlineSigner.getAccounts();
  const address = accounts[0].address;

  const client = await SigningStargateClient.connectWithSigner(
    await pickRpc(),
    offlineSigner
  );

  // Build withdraw rewards messages for all validators with rewards
  const msgs = delegations
    .filter((d) => d.rewards > 0)
    .map((d) => ({
      typeUrl: "/cosmos.distribution.v1beta1.MsgWithdrawDelegatorReward",
      value: {
        delegatorAddress: address,
        validatorAddress: d.validatorAddress,
      },
    }));

  if (msgs.length === 0) throw new Error("No rewards to claim");

  // More gas for multiple messages
  const gasLimit = String(200000 + msgs.length * 100000);

  const result = await client.signAndBroadcast(
    address,
    msgs,
    {
      amount: [{ denom: DENOM, amount: "25000" }],
      gas: gasLimit,
    },
    "Claimed rewards via tx.silknodes.io"
  );

  client.disconnect();

  if (result.code !== 0) {
    throw new Error(`Transaction failed: ${result.rawLog}`);
  }

  return result.transactionHash;
}

/**
 * Redelegate tokens from one validator to another
 */
export async function redelegateTokens(
  srcValidatorAddress: string,
  dstValidatorAddress: string,
  amount: number,
  walletType: "keplr" | "leap" | "cosmostation" = "keplr"
): Promise<string> {
  const provider = getWalletProvider(walletType);
  if (!provider) throw new Error(`${walletType} not available`);

  await provider.enable(CHAIN_ID);
  const offlineSigner = await getSigner(provider);
  const accounts = await offlineSigner.getAccounts();
  const address = accounts[0].address;

  const client = await SigningStargateClient.connectWithSigner(
    await pickRpc(),
    offlineSigner
  );

  const amountInMicro = Math.floor(amount * Math.pow(10, COIN_DECIMALS));

  const msg = {
    typeUrl: "/cosmos.staking.v1beta1.MsgBeginRedelegate",
    value: {
      delegatorAddress: address,
      validatorSrcAddress: srcValidatorAddress,
      validatorDstAddress: dstValidatorAddress,
      amount: { denom: DENOM, amount: String(amountInMicro) },
    },
  };

  const result = await client.signAndBroadcast(
    address,
    [msg],
    {
      amount: [{ denom: DENOM, amount: "25000" }],
      gas: "350000",
    },
    "Redelegated via tx.silknodes.io"
  );

  client.disconnect();

  if (result.code !== 0) {
    throw new Error(`Redelegation failed: ${result.rawLog}`);
  }

  return result.transactionHash;
}

/**
 * Refresh wallet data (re-fetch balances, delegations, etc.)
 */
export async function refreshWalletData(address: string): Promise<Omit<WalletState, "connected" | "walletType">> {
  await loadValidatorMonikers();

  const [balance, delegations, unbondingDelegations] = await Promise.all([
    fetchBalance(address),
    fetchDelegations(address),
    fetchUnbondingDelegations(address),
  ]);

  const stakedAmount = delegations.reduce((sum, d) => sum + d.amount, 0);
  const rewards = delegations.reduce((sum, d) => sum + d.rewards, 0);

  return {
    address,
    balance,
    stakedAmount,
    rewards,
    delegations,
    unbondingDelegations,
  };
}

/**
 * Disconnect wallet (clear state + localStorage)
 */
export function disconnectWallet(): WalletState {
  try {
    localStorage.removeItem("tx-wallet-type");
    localStorage.removeItem("tx-wallet-connected");
  } catch {}

  return { ...INITIAL_STATE };
}
