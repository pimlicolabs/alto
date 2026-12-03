import { GasPriceManager } from "@alto/handlers"
import {
    createMetrics,
    formatNativeBalance,
    initDebugLogger,
    initProductionLogger
} from "@alto/utils"
import { Registry } from "prom-client"
import {
    BaseError,
    type Chain,
    RpcRequestError,
    createPublicClient,
    createWalletClient,
    shouldThrow as defaultFallbackShouldThrow,
    fallback
} from "viem"
import * as chains from "viem/chains"
import { type AltoConfig, createConfig } from "../createConfig"
import { getSenderManager } from "../executor/senderManager/index"
import type { IOptionsInput } from "./config"
import { customTransport } from "./customTransport"
import { deploySimulationsContract } from "./deploySimulationsContract"
import { applyEncryptedKeys } from "./encryptedKeys"
import {
    isAlreadyKnownError,
    isUnsupportedMethodError,
    multiRpcTransport
} from "./multiRpcTransport"
import { parseArgs } from "./parseArgs"
import { setupServer } from "./setupServer"

const preFlightChecks = async (config: AltoConfig): Promise<void> => {
    // Check horizontal scaling configuration
    if (config.enableHorizontalScaling && !config.redisEndpoint) {
        throw new Error(
            "Horizontal scaling is enabled but redis-endpoint is not configured."
        )
    }

    // Check Redis receipt cache configuration
    if (config.enableRedisReceiptCache && !config.redisEndpoint) {
        throw new Error(
            "Redis receipt cache is enabled but redis-endpoint is not configured."
        )
    }

    for (const entrypoint of config.entrypoints) {
        const entryPointCode = await config.publicClient.getCode({
            address: entrypoint
        })
        if (entryPointCode === undefined || entryPointCode === "0x") {
            throw new Error(`entry point ${entrypoint} does not exist`)
        }
    }

    if (config.pimlicoSimulationContract) {
        const address = config.pimlicoSimulationContract
        const code = await config.publicClient.getCode({
            address: address
        })
        if (code === undefined || code === "0x") {
            throw new Error(
                `PimlicoSimulations contract ${address} does not exist`
            )
        }
    }

    if (config.entrypointSimulationContractV7) {
        const address = config.entrypointSimulationContractV7
        const code = await config.publicClient.getCode({
            address
        })
        if (code === undefined || code === "0x") {
            throw new Error(
                `EntryPointSimulationsV7 contract ${address} does not exist`
            )
        }
    }

    // if (config.entrypointSimulationContractV8) {
    //     const simulations = config.entrypointSimulationContractV8
    //     const simulationsCode = await config.publicClient.getCode({
    //         address: simulations
    //     })
    //     if (simulationsCode === undefined || simulationsCode === "0x") {
    //         throw new Error(
    //             `EntryPointSimulationsV8 contract ${simulations} does not exist`
    //         )
    //     }
    // }

    // if (config.entrypointSimulationContractV9) {
    //     const simulations = config.entrypointSimulationContractV9
    //     const simulationsCode = await config.publicClient.getCode({
    //         address: simulations
    //     })
    //     if (simulationsCode === undefined || simulationsCode === "0x") {
    //         throw new Error(
    //             `EntryPointSimulationsV9 contract ${simulations} does not exist`
    //         )
    //     }
    // }
}

const getViemChain = ({
    chainId,
    args
}: { chainId: number; args: ReturnType<typeof parseArgs> }) => {
    for (const chain of Object.values(chains)) {
        if (chain.id === chainId) {
            return {
                ...chain,
                blockTime: chain.blockTime ?? args.blockTime,
                rpcUrls: {
                    default: { http: [args.rpcUrl] },
                    public: { http: [args.rpcUrl] }
                }
            }
        }
    }
    return null
}

export async function bundlerHandler(args_: IOptionsInput): Promise<void> {
    const { args: keyArgs, overriddenArgs } = await applyEncryptedKeys(args_)
    const args = parseArgs(keyArgs)
    const enableCors = args.enableCors
    const logger = args.json
        ? initProductionLogger(args.logLevel)
        : initDebugLogger(args.logLevel)

    if (overriddenArgs.length > 0) {
        logger.warn(
            { overriddenArgs },
            "Encrypted key files are set, ignoring private key args"
        )
    }

    const getChainId = async () => {
        const client = createPublicClient({
            transport: customTransport(args.rpcUrl, {
                logger: logger.child(
                    { module: "public_client" },
                    {
                        level: args.publicClientLogLevel || args.logLevel
                    }
                )
            })
        })
        return await client.getChainId()
    }

    const chainId = await getChainId()

    // let us assume that the block time is at least 2x the polling interval
    const viemChain = getViemChain({ chainId, args })

    const chain: Chain = viemChain ?? {
        id: chainId,
        name: "chain-name", // isn't important, never used
        nativeCurrency: {
            name: "ETH",
            symbol: "ETH",
            decimals: 18
        },
        blockTime: args.blockTime,
        rpcUrls: {
            default: { http: [args.rpcUrl] },
            public: { http: [args.rpcUrl] }
        },
        experimental_preconfirmationTime: args.flashblocksPreconfirmationTime
    }

    const publicClient = createPublicClient({
        transport: customTransport(args.rpcUrl, {
            logger: logger.child(
                { module: "public_client" },
                {
                    level: args.publicClientLogLevel || args.logLevel
                }
            )
        }),
        pollingInterval: args.blockPollingInterval ?? args.blockTime / 2,
        chain
    })

    const createWalletTransport = (url: string) =>
        customTransport(url, {
            logger: logger.child(
                { module: "wallet_client" },
                { level: args.walletClientLogLevel || args.logLevel }
            )
        })

    // Sends to every url in parallel.
    const createMultiRpcTransport = (urls: string[]) =>
        multiRpcTransport(urls, {
            chainId,
            logger: logger.child(
                { module: "wallet_client" },
                { level: args.walletClientLogLevel || args.logLevel }
            )
        })

    // Sends to every url in parallel, falling back to rpc-url if all fail.
    const createMultiRpcWalletClient = (urls: string[]) =>
        createWalletClient({
            transport: fallback(
                [
                    createMultiRpcTransport(urls),
                    createWalletTransport(args.rpcUrl)
                ],
                {
                    rank: false,
                    // "already known" proves the transaction was broadcast.
                    // Resending it to rpc-url would replace that answer with
                    // "nonce too low" once the transaction landed, which the
                    // executor reads as a failed send.
                    shouldThrow: (err) =>
                        isAlreadyKnownError(err) ||
                        defaultFallbackShouldThrow(err)
                }
            ),
            chain
        })

    const walletClients = {
        private: args.sendTransactionRpcUrl
            ? createMultiRpcWalletClient(args.sendTransactionRpcUrl)
            : undefined,
        public: createWalletClient({
            transport: createWalletTransport(args.rpcUrl),
            chain
        }),
        // Sends to the first url, moving to the next one only when an
        // endpoint is unreachable or doesn't support the method. A rejection
        // is thrown as is. No rpc-url fallback: it would only resend the
        // signed transaction every sync endpoint rejected, delaying the
        // executor's retry by a round trip.
        sync: args.sendTransactionSyncRpcUrl
            ? createWalletClient({
                  transport: fallback(
                      args.sendTransactionSyncRpcUrl.map(createWalletTransport),
                      {
                          rank: false,
                          // Only throw real errors from the node (e.g.
                          // nonce too low, nonce gap, underpriced,
                          // insufficient funds), anything else moves to
                          // the next url.
                          shouldThrow: (err) =>
                              err instanceof BaseError &&
                              Boolean(
                                  err.walk((e) => e instanceof RpcRequestError)
                              ) &&
                              !isUnsupportedMethodError(err)
                      }
                  ),
                  chain
              })
            : undefined
    }

    // if flag is set, use utility wallet to deploy the simulations contract
    if (args.deploySimulationsContract) {
        const deployedContracts = await deploySimulationsContract({
            logger,
            args,
            publicClient
        })
        args.entrypointSimulationContractV7 =
            deployedContracts.entrypointSimulationContractV7
        args.entrypointSimulationContractV8 =
            deployedContracts.entrypointSimulationContractV8
        args.entrypointSimulationContractV9 =
            deployedContracts.entrypointSimulationContractV9
        args.pimlicoSimulationContract =
            deployedContracts.pimlicoSimulationContract
        logger.info(
            {
                entrypointSimulationContractV7:
                    deployedContracts.entrypointSimulationContractV7,
                entrypointSimulationContractV8:
                    deployedContracts.entrypointSimulationContractV8,
                entrypointSimulationContractV9:
                    deployedContracts.entrypointSimulationContractV9,
                pimlicoSimulationContract:
                    deployedContracts.pimlicoSimulationContract
            },
            "Contracts used for simulation"
        )
    }

    const config = createConfig({
        ...args,
        logger,
        publicClient,
        walletClients,
        enableCors
    })

    const gasPriceManager = new GasPriceManager(config)

    await gasPriceManager.init()

    const registry = new Registry()
    const metrics = createMetrics(registry)

    metrics.chainBlockTime.set(config.blockTime / 1000)

    await preFlightChecks(config)

    const senderManager = await getSenderManager({
        config,
        metrics
    })

    metrics.executorWalletsMinBalance.set(
        formatNativeBalance({
            value: config.minExecutorBalance || 0n,
            config
        })
    )

    const numExecutors = senderManager.getAllWallets().length
    metrics.executorWalletsRequiredBalance.set(
        formatNativeBalance({
            value: (config.minExecutorBalance || 0n) * BigInt(numExecutors),
            config
        })
    )

    await setupServer({
        config,
        registry,
        metrics,
        senderManager,
        gasPriceManager
    })
}
