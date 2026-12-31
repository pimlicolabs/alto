import { type Server, createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { deepHexlify } from "permissionless"
import {
    http,
    type Address,
    type Hex,
    type TransactionSerialized,
    createClient,
    hexToBigInt,
    keccak256,
    parseEther,
    parseTransaction,
    recoverTransactionAddress,
    toHex,
    zeroAddress
} from "viem"
import {
    type EntryPointVersion,
    type UserOperation,
    type UserOperationReceipt,
    entryPoint06Address,
    entryPoint07Address,
    entryPoint08Address,
    entryPoint09Address,
    formatUserOperationRequest,
    getUserOperationHash
} from "viem/account-abstraction"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { foundry } from "viem/chains"
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    inject,
    test
} from "vitest"
import {
    getAnvilPrivateKey,
    startAltoWithFlags
} from "../src/utils/altoInstance.js"
import {
    beforeEachCleanUp,
    clearBundlerState,
    getPublicClient,
    getSimple7702AccountImplementationAddress,
    getSmartAccountClient,
    sendBundleNow
} from "../src/utils/index.js"

const PROXIED_ALTO_INSTANT_TIMEOUT_MS = 3_000
// Tests run back to back, so the previous test's executor may not be freed
// by the block loop yet. Wait for it rather than fall back to the mempool.
const PROXIED_ALTO_EXECUTOR_WAIT_MS = 1_000
const HASH_REGEX = /^0x[0-9a-fA-F]{64}$/

type JsonRpcRequest = { id: number; method: string; params?: unknown[] }

const rpcResult = async ({
    url,
    method,
    params
}: {
    url: string
    method: string
    params: unknown[]
}) => {
    const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })
    return ((await res.json()) as { result: Hex }).result
}

// JSON-RPC proxy in front of anvil that records the methods it receives.
// - dropSends: transactions are acknowledged but never forwarded, so they
//   never land. eth_sendRawTransactionSync answers the EIP-7966 timeout
//   (code 4) and eth_sendRawTransaction answers the transaction hash.
// - inflateNextNonce: the next eth_getTransactionCount answer is one too
//   high, so the next bundle is signed with a nonce gap.
// - rejectSends: every send is rejected with nonceGapCode, even at the
//   expected nonce, for both eth_sendRawTransactionSync and
//   eth_sendRawTransaction.
// - rejectSyncMethod: eth_sendRawTransactionSync is rejected as not allowed,
//   like a sequencer that only accepts eth_sendRawTransaction.
// - failSyncSends: eth_sendRawTransactionSync gets a 503, like an endpoint
//   that is down.
// - holdSyncResponseMs: eth_sendRawTransactionSync is forwarded at once, but
//   its response is held this long, like an endpoint that answers well after
//   the transaction is in a block.
// - alreadyKnownAfterForward: eth_sendRawTransactionSync is forwarded (and
//   lands), then answered with "already known", like an endpoint that
//   answers before the transaction lands.
// - nonceTooLowAfterLanding: eth_sendRawTransactionSync is forwarded (and
//   lands), then answered with "nonce too low", like an endpoint that resends
//   the transaction and finds its own nonce taken.
// eth_sendRawTransactionSync rejects transactions with a nonce gap like an
// EIP-7966 node: nonceGapCode 6 with the expected nonce, or 5.
const startRpcProxy = async ({ upstream }: { upstream: string }) => {
    const state: {
        dropSends: boolean
        inflateNextNonce: boolean
        rejectSends: boolean
        rejectSyncMethod: boolean
        failSyncSends: boolean
        holdSyncResponseMs: number
        nonceTooLowAfterLanding: boolean
        alreadyKnownAfterForward: boolean
        nonceGapCode: 5 | 6
        nonceRejections: number
        methods: string[]
    } = {
        dropSends: false,
        inflateNextNonce: false,
        rejectSends: false,
        rejectSyncMethod: false,
        failSyncSends: false,
        holdSyncResponseMs: 0,
        nonceTooLowAfterLanding: false,
        alreadyKnownAfterForward: false,
        nonceGapCode: 6,
        nonceRejections: 0,
        methods: []
    }

    const server: Server = createServer(async (req, res) => {
        const chunks: Buffer[] = []
        for await (const chunk of req) {
            chunks.push(chunk as Buffer)
        }
        const body = Buffer.concat(chunks).toString()
        const parsed = JSON.parse(body) as JsonRpcRequest | JsonRpcRequest[]
        const requests = Array.isArray(parsed) ? parsed : [parsed]
        state.methods.push(...requests.map(({ method }) => method))

        res.setHeader("content-type", "application/json")

        if (
            !Array.isArray(parsed) &&
            parsed.method === "eth_getTransactionCount" &&
            state.inflateNextNonce
        ) {
            state.inflateNextNonce = false
            const nonce = await rpcResult({
                url: upstream,
                method: parsed.method,
                params: parsed.params ?? []
            })
            const result = toHex(hexToBigInt(nonce) + 1n)
            res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result }))
            return
        }

        const isSyncSend =
            !Array.isArray(parsed) &&
            parsed.method === "eth_sendRawTransactionSync"

        if (!Array.isArray(parsed) && isSyncSend && state.rejectSyncMethod) {
            const error = { code: -32601, message: "rpc method is not allowed" }
            res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, error }))
            return
        }
        if (isSyncSend && state.failSyncSends) {
            res.statusCode = 503
            res.end(JSON.stringify({ message: "service unavailable" }))
            return
        }
        if (
            !Array.isArray(parsed) &&
            isSyncSend &&
            (state.holdSyncResponseMs > 0 ||
                state.nonceTooLowAfterLanding ||
                state.alreadyKnownAfterForward)
        ) {
            const upstreamRes = await fetch(upstream, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body
            })
            const upstreamBody = await upstreamRes.text()
            await new Promise((resolve) =>
                setTimeout(resolve, state.holdSyncResponseMs)
            )
            if (state.alreadyKnownAfterForward) {
                const error = { code: -32000, message: "already known" }
                res.end(
                    JSON.stringify({ jsonrpc: "2.0", id: parsed.id, error })
                )
                return
            }
            if (state.nonceTooLowAfterLanding) {
                const error = {
                    code: -32000,
                    message: "nonce too low: next nonce 1, tx nonce 0"
                }
                res.end(
                    JSON.stringify({ jsonrpc: "2.0", id: parsed.id, error })
                )
                return
            }
            res.statusCode = upstreamRes.status
            res.end(upstreamBody)
            return
        }
        const isRejectedSend =
            !Array.isArray(parsed) &&
            parsed.method === "eth_sendRawTransaction" &&
            state.rejectSends

        if (
            !Array.isArray(parsed) &&
            (isSyncSend || isRejectedSend) &&
            !state.dropSends
        ) {
            const serializedTransaction = parsed.params?.[0] as Hex
            const { nonce } = parseTransaction(serializedTransaction)
            const from = await recoverTransactionAddress({
                serializedTransaction:
                    serializedTransaction as TransactionSerialized
            })
            const expectedNonce = hexToBigInt(
                await rpcResult({
                    url: upstream,
                    method: "eth_getTransactionCount",
                    params: [from, "pending"]
                })
            )

            const hasNonceGap =
                isSyncSend &&
                nonce !== undefined &&
                BigInt(nonce) > expectedNonce
            if (hasNonceGap || state.rejectSends) {
                state.nonceRejections++
                const error =
                    state.nonceGapCode === 6
                        ? {
                              code: 6,
                              message: "nonce gap",
                              data: toHex(expectedNonce)
                          }
                        : {
                              code: 5,
                              message: "transaction not ready for execution",
                              data: keccak256(serializedTransaction)
                          }
                res.end(
                    JSON.stringify({ jsonrpc: "2.0", id: parsed.id, error })
                )
                return
            }
        }

        if (state.dropSends && !Array.isArray(parsed)) {
            if (parsed.method === "eth_sendRawTransactionSync") {
                const error = {
                    code: 4,
                    message:
                        "The transaction was added to the transaction pool but wasn't processed in time"
                }
                res.end(
                    JSON.stringify({ jsonrpc: "2.0", id: parsed.id, error })
                )
                return
            }

            if (parsed.method === "eth_sendRawTransaction") {
                const result = keccak256(parsed.params?.[0] as Hex)
                res.end(
                    JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result })
                )
                return
            }
        }

        const upstreamRes = await fetch(upstream, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body
        })
        res.statusCode = upstreamRes.status
        res.end(await upstreamRes.text())
    })

    await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", () => resolve())
    )
    const { port } = server.address() as AddressInfo

    return {
        url: `http://127.0.0.1:${port}`,
        state,
        stop: () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections()
                server.close(() => resolve())
            })
    }
}

// Raw JSON-RPC call, so error.data is visible.
const rawRpc = async ({
    url,
    method,
    params
}: {
    url: string
    method: string
    params: unknown[]
}): Promise<{
    result?: unknown
    error?: { code: number; message: string; data?: unknown }
}> => {
    const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })
    return (await res.json()) as {
        result?: unknown
        error?: { code: number; message: string; data?: unknown }
    }
}

const sendNowInParallel = async ({
    url,
    ops,
    entryPoint
}: {
    url: string
    ops: UserOperation[]
    entryPoint: Address
}) =>
    await Promise.all(
        ops.map((op) =>
            rawRpc({
                url,
                method: "pimlico_sendUserOperationNow",
                params: [deepHexlify(op), entryPoint]
            })
        )
    )

const prepareSignedUserOp = async ({
    entryPointVersion,
    anvilRpc,
    altoRpc,
    boosted = false
}: {
    entryPointVersion: EntryPointVersion
    anvilRpc: string
    altoRpc: string
    // Zero gas fees, the bundler pays the gas.
    boosted?: boolean
}) => {
    const smartAccountClient = await getSmartAccountClient({
        entryPointVersion,
        anvilRpc,
        altoRpc
    })

    const op = (await smartAccountClient.prepareUserOperation({
        calls: [
            {
                to: "0x0000000000000000000000000000000000000000",
                value: parseEther("0.15"),
                data: "0x"
            }
        ]
    })) as UserOperation
    if (boosted) {
        op.maxFeePerGas = 0n
        op.maxPriorityFeePerGas = 0n
    }
    op.signature = await smartAccountClient.account.signUserOperation(op)

    return op
}

describe.each([
    {
        entryPoint: entryPoint06Address,
        entryPointVersion: "0.6" as EntryPointVersion
    },
    {
        entryPoint: entryPoint07Address,
        entryPointVersion: "0.7" as EntryPointVersion
    },
    {
        entryPoint: entryPoint08Address,
        entryPointVersion: "0.8" as EntryPointVersion
    },
    {
        entryPoint: entryPoint09Address,
        entryPointVersion: "0.9" as EntryPointVersion
    }
])(
    "$entryPointVersion supports pimlico_sendUserOperationNow",
    ({ entryPoint, entryPointVersion }) => {
        const anvilRpc = inject("anvilRpc")
        const altoRpc = inject("altoRpc")

        beforeEach(async () => {
            await beforeEachCleanUp({ anvilRpc, altoRpc })
        })

        test("Send instant userOperation", async () => {
            const op = await prepareSignedUserOp({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const bundlerClient = createClient({
                transport: http(altoRpc)
            })

            const receipt = (await bundlerClient.request({
                // @ts-ignore
                method: "pimlico_sendUserOperationNow",
                params: [deepHexlify(op), entryPoint]
            })) as UserOperationReceipt

            expect(receipt).not.toBeNull()
            expect(receipt?.success).toEqual(true)

            // The receipt is returned once the bundle is onchain.
            const txReceipt = await getPublicClient(
                anvilRpc
            ).getTransactionReceipt({
                hash: receipt.receipt.transactionHash
            })
            expect(txReceipt.status).toEqual("success")
        })

        test("Send boosted instant userOperation", async () => {
            const op = await prepareSignedUserOp({
                entryPointVersion,
                anvilRpc,
                altoRpc,
                boosted: true
            })

            // v2: v1 skips the gas price check, so zero fees pass there
            // either way.
            const { result, error } = await rawRpc({
                url: `${altoRpc}/v2/rpc`,
                method: "pimlico_sendUserOperationNow",
                params: [deepHexlify(op), entryPoint]
            })

            expect(error).toBeUndefined()
            const receipt = result as UserOperationReceipt
            expect(receipt.success).toEqual(true)
            // The bundler paid the gas.
            expect(BigInt(receipt.actualGasCost)).toEqual(0n)
        })

        test("Sends only one of several identical userOperations", async () => {
            const op = await prepareSignedUserOp({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const responses = await sendNowInParallel({
                url: altoRpc,
                ops: [op, op, op],
                entryPoint
            })

            const errors = responses.flatMap(({ error }) => error ?? [])
            expect(errors).toHaveLength(2)
            for (const { message } of errors) {
                expect(message).toContain("is already being processed")
            }
            const included = responses.find(({ result }) => result)
            expect((included?.result as UserOperationReceipt).success).toEqual(
                true
            )
        })

        test("Sends only one of several deployments of the same account", async () => {
            const smartAccountClient = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })
            const ops: UserOperation[] = []
            for (const key of [1n, 2n]) {
                const op = (await smartAccountClient.prepareUserOperation({
                    calls: [{ to: zeroAddress, value: 0n, data: "0x" }],
                    nonce: key << 64n
                })) as UserOperation
                op.signature =
                    await smartAccountClient.account.signUserOperation(op)
                ops.push(op)
            }

            const responses = await sendNowInParallel({
                url: altoRpc,
                ops,
                entryPoint
            })

            const errors = responses.flatMap(({ error }) => error ?? [])
            expect(errors).toHaveLength(1)
            expect(errors[0].message).toContain("is already being processed")
        })

        test("Sends only one of several userOperations with the same nonce", async () => {
            const smartAccountClient = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })
            // Deploy the account, so the userOperations only share a nonce.
            const deployment = (await smartAccountClient.prepareUserOperation({
                calls: [{ to: zeroAddress, value: 0n, data: "0x" }]
            })) as UserOperation
            deployment.signature =
                await smartAccountClient.account.signUserOperation(deployment)
            const { error } = await rawRpc({
                url: altoRpc,
                method: "pimlico_sendUserOperationNow",
                params: [deepHexlify(deployment), entryPoint]
            })
            expect(error).toBeUndefined()

            // The account picks a random nonce key unless given a nonce.
            const nonce = await smartAccountClient.account.getNonce()
            const ops: UserOperation[] = []
            for (const value of [1n, 2n]) {
                const op = (await smartAccountClient.prepareUserOperation({
                    calls: [{ to: zeroAddress, value, data: "0x" }],
                    nonce
                })) as UserOperation
                op.signature =
                    await smartAccountClient.account.signUserOperation(op)
                ops.push(op)
            }

            const responses = await sendNowInParallel({
                url: altoRpc,
                ops,
                entryPoint
            })

            const errors = responses.flatMap(({ error }) => error ?? [])
            expect(errors).toHaveLength(1)
            expect(errors[0].message).toContain("is already being processed")
            const included = responses.find(({ result }) => result)
            expect((included?.result as UserOperationReceipt).success).toEqual(
                true
            )
        })

        test("Rejects a boosted userOperation with a paymaster", async () => {
            const op = await prepareSignedUserOp({
                entryPointVersion,
                anvilRpc,
                altoRpc,
                boosted: true
            })
            const paymaster = "0x1111111111111111111111111111111111111111"
            Object.assign(
                op,
                entryPointVersion === "0.6"
                    ? { paymasterAndData: paymaster }
                    : {
                          paymaster,
                          paymasterData: "0x",
                          paymasterVerificationGasLimit: 100_000n,
                          paymasterPostOpGasLimit: 0n
                      }
            )

            // v2: v1 skips the gas price check, so zero fees pass there
            // either way.
            const { result, error } = await rawRpc({
                url: `${altoRpc}/v2/rpc`,
                method: "pimlico_sendUserOperationNow",
                params: [deepHexlify(op), entryPoint]
            })

            expect(result).toBeUndefined()
            expect(error?.code).toEqual(-32602)
            expect(error?.message).toContain(
                "Paymaster is not supported for boosted user operations"
            )
        })

        test("Rejects a userOperation with a too low preVerificationGas", async () => {
            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })
            const op = (await client.prepareUserOperation({
                calls: [{ to: zeroAddress, value: 0n, data: "0x" }]
            })) as UserOperation
            op.preVerificationGas = 1n
            op.signature = await client.account.signUserOperation(op)

            // v2: v1 skips the minimum preVerificationGas check.
            const { result, error } = await rawRpc({
                url: `${altoRpc}/v2/rpc`,
                method: "pimlico_sendUserOperationNow",
                params: [deepHexlify(op), entryPoint]
            })

            expect(result).toBeUndefined()
            expect(error?.code).toEqual(-32500)
            expect(error?.message).toContain("preVerificationGas is not enough")
        })

        test("Rejects a userOperation with an invalid 7702 authorization nonce", async () => {
            const privateKey = generatePrivateKey()
            const owner = privateKeyToAccount(privateKey)
            const client = await getSmartAccountClient({
                entryPointVersion,
                privateKey,
                anvilRpc,
                altoRpc,
                use7702: true
            })
            const authorizationRequest = {
                chainId: foundry.id,
                contractAddress:
                    getSimple7702AccountImplementationAddress(entryPointVersion)
            }

            const op = (await client.prepareUserOperation({
                calls: [{ to: zeroAddress, value: 0n, data: "0x" }],
                authorization: await owner.signAuthorization({
                    ...authorizationRequest,
                    nonce: 0
                })
            })) as UserOperation
            op.authorization = await owner.signAuthorization({
                ...authorizationRequest,
                nonce: 1
            })
            op.signature = await client.account.signUserOperation(op)

            const { result, error } = await rawRpc({
                url: altoRpc,
                method: "pimlico_sendUserOperationNow",
                params: [formatUserOperationRequest(op), entryPoint]
            })

            expect(result).toBeUndefined()
            expect(error?.code).toEqual(-32602)
            expect(error?.message).toContain(
                "Invalid EIP-7702 authorization: The nonce does not match"
            )
        })

        describe("7702 authorization with a used nonce", () => {
            // Delegates a new account with a first userOperation, then sends a
            // second one with an authorization that has the same nonce.
            const sendWithUsedNonce = async (secondDelegate: Address) => {
                const privateKey = generatePrivateKey()
                const owner = privateKeyToAccount(privateKey)
                const client = await getSmartAccountClient({
                    entryPointVersion,
                    privateKey,
                    anvilRpc,
                    altoRpc,
                    use7702: true
                })
                const calls = [
                    { to: zeroAddress, value: 0n, data: "0x" as Hex }
                ]
                const signAuthorization = (contractAddress: Address) =>
                    owner.signAuthorization({
                        chainId: foundry.id,
                        contractAddress,
                        nonce: 0
                    })
                const send = async (op: UserOperation) => {
                    op.signature = await client.account.signUserOperation(op)
                    return await rawRpc({
                        url: altoRpc,
                        method: "pimlico_sendUserOperationNow",
                        params: [formatUserOperationRequest(op), entryPoint]
                    })
                }

                const first = await send(
                    (await client.prepareUserOperation({
                        calls,
                        authorization: await signAuthorization(
                            getSimple7702AccountImplementationAddress(
                                entryPointVersion
                            )
                        )
                    })) as UserOperation
                )
                expect(first.error).toBeUndefined()
                expect(
                    await getPublicClient(anvilRpc).getTransactionCount({
                        address: owner.address
                    })
                ).toEqual(1)

                const secondOp = (await client.prepareUserOperation({
                    calls
                })) as UserOperation
                secondOp.authorization = await signAuthorization(secondDelegate)
                return await send(secondOp)
            }

            test("Sends it if the sender is delegated to the same address", async () => {
                const { result, error } = await sendWithUsedNonce(
                    getSimple7702AccountImplementationAddress(entryPointVersion)
                )

                expect(error).toBeUndefined()
                expect((result as UserOperationReceipt).success).toEqual(true)
            })

            test("Rejects it if the sender is delegated to another address", async () => {
                const { result, error } = await sendWithUsedNonce(entryPoint)

                expect(result).toBeUndefined()
                expect(error?.code).toEqual(-32602)
                expect(error?.message).toContain(
                    "Invalid EIP-7702 authorization: The nonce does not match"
                )
            })
        })
    }
)

describe.each([
    {
        supportsEip7966: true,
        port: 8094,
        sendMethod: "eth_sendRawTransactionSync",
        otherMethod: "eth_sendRawTransaction"
    },
    {
        supportsEip7966: false,
        port: 8095,
        sendMethod: "eth_sendRawTransaction",
        otherMethod: "eth_sendRawTransactionSync"
    }
])(
    "pimlico_sendUserOperationNow with supports-eip7966=$supportsEip7966",
    ({ supportsEip7966, port, sendMethod, otherMethod }) => {
        const anvilRpc = inject("anvilRpc")
        const altoRpc = inject("altoRpc")
        const entryPoint = entryPoint07Address
        const entryPointVersion = "0.7" as EntryPointVersion

        let proxy: Awaited<ReturnType<typeof startRpcProxy>>
        let proxiedAlto: Awaited<ReturnType<typeof startAltoWithFlags>>

        beforeAll(async () => {
            proxy = await startRpcProxy({ upstream: anvilRpc })
            proxiedAlto = await startAltoWithFlags({
                anvilRpc: proxy.url,
                port,
                flags: {
                    "instant-bundling-timeout": PROXIED_ALTO_INSTANT_TIMEOUT_MS,
                    "instant-bundling-executor-wait":
                        PROXIED_ALTO_EXECUTOR_WAIT_MS,
                    "supports-eip7966": supportsEip7966
                }
            })
        })

        afterAll(async () => {
            await proxiedAlto?.stop()
            await proxy?.stop()
        })

        beforeEach(async () => {
            proxy.state.dropSends = false
            proxy.state.inflateNextNonce = false
            proxy.state.rejectSends = false
            proxy.state.holdSyncResponseMs = 0
            proxy.state.nonceTooLowAfterLanding = false
            proxy.state.alreadyKnownAfterForward = false
            // Clear the proxied instance so nothing left from the previous
            // test is sent during this one.
            await clearBundlerState({ altoRpc: proxiedAlto.altoRpc })
            await beforeEachCleanUp({ anvilRpc, altoRpc })
            proxy.state.nonceRejections = 0
            proxy.state.methods = []
        })

        test(`Sends with ${sendMethod}`, async () => {
            const op = await prepareSignedUserOp({
                entryPointVersion,
                anvilRpc,
                altoRpc: proxiedAlto.altoRpc
            })
            proxy.state.methods = []

            const { result, error } = await rawRpc({
                url: proxiedAlto.altoRpc,
                method: "pimlico_sendUserOperationNow",
                params: [deepHexlify(op), entryPoint]
            })

            expect(error).toBeUndefined()
            const receipt = result as UserOperationReceipt
            expect(receipt.success).toEqual(true)
            expect(proxy.state.methods).toContain(sendMethod)
            expect(proxy.state.methods).not.toContain(otherMethod)

            const txReceipt = await getPublicClient(
                anvilRpc
            ).getTransactionReceipt({
                hash: receipt.receipt.transactionHash
            })
            expect(txReceipt.status).toEqual("success")
        })

        test.skipIf(!supportsEip7966).each([6, 5] as const)(
            "Retries with the node's nonce on an EIP-7966 code %i rejection",
            async (nonceGapCode) => {
                const op = await prepareSignedUserOp({
                    entryPointVersion,
                    anvilRpc,
                    altoRpc: proxiedAlto.altoRpc
                })
                proxy.state.nonceGapCode = nonceGapCode
                proxy.state.inflateNextNonce = true

                const { result, error } = await rawRpc({
                    url: proxiedAlto.altoRpc,
                    method: "pimlico_sendUserOperationNow",
                    params: [deepHexlify(op), entryPoint]
                })

                expect(error).toBeUndefined()
                const receipt = result as UserOperationReceipt
                expect(receipt.success).toEqual(true)
                expect(proxy.state.nonceRejections).toEqual(1)
            }
        )

        test.skipIf(!supportsEip7966)(
            "Answers with a polled receipt while the sync send is held",
            async () => {
                const op = await prepareSignedUserOp({
                    entryPointVersion,
                    anvilRpc,
                    altoRpc: proxiedAlto.altoRpc
                })
                proxy.state.holdSyncResponseMs = 2_000

                const start = Date.now()
                const { result, error } = await rawRpc({
                    url: proxiedAlto.altoRpc,
                    method: "pimlico_sendUserOperationNow",
                    params: [deepHexlify(op), entryPoint]
                })

                expect(error).toBeUndefined()
                const receipt = result as UserOperationReceipt
                expect(receipt.success).toEqual(true)
                // Well before the held response, and before
                // instant-bundling-min-send-wait (1s) runs out
                expect(Date.now() - start).toBeLessThan(800)
            }
        )

        test.skipIf(!supportsEip7966)(
            "Answers with the polled receipt after an already known answer",
            async () => {
                const op = await prepareSignedUserOp({
                    entryPointVersion,
                    anvilRpc,
                    altoRpc: proxiedAlto.altoRpc
                })
                proxy.state.alreadyKnownAfterForward = true
                proxy.state.methods = []

                const { result, error } = await rawRpc({
                    url: proxiedAlto.altoRpc,
                    method: "pimlico_sendUserOperationNow",
                    params: [deepHexlify(op), entryPoint]
                })

                expect(error).toBeUndefined()
                const receipt = result as UserOperationReceipt
                expect(receipt.success).toEqual(true)
                expect(
                    proxy.state.methods.filter(
                        (method) => method === "eth_sendRawTransactionSync"
                    )
                ).toHaveLength(1)
            }
        )

        test.skipIf(!supportsEip7966)(
            "Doesn't resend a transaction that landed before a nonce too low answer",
            async () => {
                const op = await prepareSignedUserOp({
                    entryPointVersion,
                    anvilRpc,
                    altoRpc: proxiedAlto.altoRpc
                })
                proxy.state.nonceTooLowAfterLanding = true
                proxy.state.methods = []

                const { result, error } = await rawRpc({
                    url: proxiedAlto.altoRpc,
                    method: "pimlico_sendUserOperationNow",
                    params: [deepHexlify(op), entryPoint]
                })

                expect(error).toBeUndefined()
                const receipt = result as UserOperationReceipt
                expect(receipt.success).toEqual(true)
                // Sent once: resending at the next nonce would run the
                // userOp again and revert
                expect(
                    proxy.state.methods.filter(
                        (method) => method === "eth_sendRawTransactionSync"
                    )
                ).toHaveLength(1)
            }
        )

        test.each([6, 5] as const)(
            `Handles code %i on ${sendMethod} at the expected nonce`,
            async (nonceGapCode) => {
                const op = await prepareSignedUserOp({
                    entryPointVersion,
                    anvilRpc,
                    altoRpc: proxiedAlto.altoRpc
                })
                proxy.state.nonceGapCode = nonceGapCode
                proxy.state.rejectSends = true

                const { result, error } = await rawRpc({
                    url: proxiedAlto.altoRpc,
                    method: "pimlico_sendUserOperationNow",
                    params: [deepHexlify(op), entryPoint]
                })

                // A failed send is a server error with a generic message.
                expect(result).toBeUndefined()
                expect(error?.code).toBeUndefined()
                expect(error?.message).toEqual(
                    "internal error while submitting the userOperation"
                )
                // eth_sendRawTransactionSync gives up on the first EIP-7966
                // rejection. eth_sendRawTransaction ignores the codes and
                // uses every retry (send-handle-ops-retry-count, 3).
                expect(proxy.state.nonceRejections).toEqual(
                    supportsEip7966 ? 1 : 3
                )

                // The userOp is dropped, not put back in the mempool, so it
                // isn't sent again once sends go through.
                const { result: status } = await rawRpc({
                    url: proxiedAlto.altoRpc,
                    method: "pimlico_getUserOperationStatus",
                    params: [
                        getUserOperationHash({
                            userOperation: op,
                            chainId: foundry.id,
                            entryPointAddress: entryPoint,
                            entryPointVersion
                        })
                    ]
                })
                expect(status).toMatchObject({ status: "rejected" })

                proxy.state.rejectSends = false
                proxy.state.methods = []
                await new Promise((resolve) => setTimeout(resolve, 1_500))
                expect(proxy.state.methods).not.toContain(sendMethod)
            }
        )

        test("Returns the simulation error when the userOp is rejected", async () => {
            const op = await prepareSignedUserOp({
                entryPointVersion,
                anvilRpc,
                altoRpc: proxiedAlto.altoRpc
            })
            op.signature = `0x${"11".repeat(65)}`

            const { result, error } = await rawRpc({
                url: proxiedAlto.altoRpc,
                method: "pimlico_sendUserOperationNow",
                params: [deepHexlify(op), entryPoint]
            })

            expect(result).toBeUndefined()
            expect(error?.code).toEqual(-32602)
            expect(error?.message).toMatch(/^bundle submission failed: .*AA2\d/)
        })

        test(`Sends a boosted userOperation with ${sendMethod}`, async () => {
            const op = await prepareSignedUserOp({
                entryPointVersion,
                anvilRpc,
                altoRpc: proxiedAlto.altoRpc,
                boosted: true
            })
            proxy.state.methods = []

            // v2: v1 skips the gas price check, so zero fees pass there
            // either way.
            const { result, error } = await rawRpc({
                url: `${proxiedAlto.altoRpc}/v2/rpc`,
                method: "pimlico_sendUserOperationNow",
                params: [deepHexlify(op), entryPoint]
            })

            expect(error).toBeUndefined()
            const receipt = result as UserOperationReceipt
            expect(receipt.success).toEqual(true)
            expect(BigInt(receipt.actualGasCost)).toEqual(0n)
            expect(proxy.state.methods).toContain(sendMethod)
        })

        // Keep last: the dropped bundle stays tracked by the proxied instance.
        test("Returns a timeout error with the hashes when not included", async () => {
            const op = await prepareSignedUserOp({
                entryPointVersion,
                anvilRpc,
                altoRpc: proxiedAlto.altoRpc
            })
            proxy.state.dropSends = true

            const start = Date.now()
            const { result, error } = await rawRpc({
                url: proxiedAlto.altoRpc,
                method: "pimlico_sendUserOperationNow",
                params: [deepHexlify(op), entryPoint]
            })
            const elapsed = Date.now() - start

            expect(result).toBeUndefined()
            expect(error?.code).toEqual(-32602)
            expect(error?.message).toContain("not yet included")
            const data = error?.data as {
                userOpHash: Hex
                transactionHash: Hex
            }
            expect(data.userOpHash).toMatch(HASH_REGEX)
            expect(data.transactionHash).toMatch(HASH_REGEX)
            expect(elapsed).toBeLessThan(
                PROXIED_ALTO_INSTANT_TIMEOUT_MS + 2_000
            )
        })
    }
)

describe("pimlico_sendUserOperationNow with send-transaction-sync-rpc-url", () => {
    const anvilRpc = inject("anvilRpc")
    const altoRpc = inject("altoRpc")
    const entryPoint = entryPoint07Address
    const entryPointVersion = "0.7" as EntryPointVersion

    // sequencer only accepts eth_sendRawTransaction, syncRpc accepts both.
    // rpc is the rpc-url.
    let rpc: Awaited<ReturnType<typeof startRpcProxy>>
    let sequencer: Awaited<ReturnType<typeof startRpcProxy>>
    let syncRpc: Awaited<ReturnType<typeof startRpcProxy>>
    let syncAlto: Awaited<ReturnType<typeof startAltoWithFlags>>

    beforeAll(async () => {
        rpc = await startRpcProxy({ upstream: anvilRpc })
        sequencer = await startRpcProxy({ upstream: anvilRpc })
        sequencer.state.rejectSyncMethod = true
        syncRpc = await startRpcProxy({ upstream: anvilRpc })
        syncAlto = await startAltoWithFlags({
            anvilRpc: rpc.url,
            port: 8096,
            flags: {
                "instant-bundling-timeout": PROXIED_ALTO_INSTANT_TIMEOUT_MS,
                "instant-bundling-executor-wait": PROXIED_ALTO_EXECUTOR_WAIT_MS,
                "supports-eip7966": true,
                "send-transaction-rpc-url": sequencer.url,
                "send-transaction-sync-rpc-url": syncRpc.url
            }
        })
    })

    afterAll(async () => {
        await syncAlto?.stop()
        await syncRpc?.stop()
        await sequencer?.stop()
        await rpc?.stop()
    })

    beforeEach(async () => {
        syncRpc.state.rejectSends = false
        await clearBundlerState({ altoRpc: syncAlto.altoRpc })
        await beforeEachCleanUp({ anvilRpc, altoRpc })
        syncRpc.state.nonceRejections = 0
        rpc.state.methods = []
        sequencer.state.methods = []
        syncRpc.state.methods = []
    })

    test("Sends eth_sendRawTransactionSync to send-transaction-sync-rpc-url only", async () => {
        const op = await prepareSignedUserOp({
            entryPointVersion,
            anvilRpc,
            altoRpc: syncAlto.altoRpc
        })
        sequencer.state.methods = []
        syncRpc.state.methods = []

        const { result, error } = await rawRpc({
            url: syncAlto.altoRpc,
            method: "pimlico_sendUserOperationNow",
            params: [deepHexlify(op), entryPoint]
        })

        expect(error).toBeUndefined()
        const receipt = result as UserOperationReceipt
        expect(receipt.success).toEqual(true)
        expect(syncRpc.state.methods).toContain("eth_sendRawTransactionSync")
        expect(sequencer.state.methods).not.toContain(
            "eth_sendRawTransactionSync"
        )
    })

    test("Doesn't resend to rpc-url when send-transaction-sync-rpc-url rejects", async () => {
        const op = await prepareSignedUserOp({
            entryPointVersion,
            anvilRpc,
            altoRpc: syncAlto.altoRpc
        })
        syncRpc.state.nonceGapCode = 6
        syncRpc.state.rejectSends = true
        rpc.state.methods = []

        const { result, error } = await rawRpc({
            url: syncAlto.altoRpc,
            method: "pimlico_sendUserOperationNow",
            params: [deepHexlify(op), entryPoint]
        })

        expect(result).toBeUndefined()
        expect(error?.message).toEqual(
            "internal error while submitting the userOperation"
        )
        expect(syncRpc.state.nonceRejections).toEqual(1)
        expect(rpc.state.methods).not.toContain("eth_sendRawTransactionSync")
        expect(rpc.state.methods).not.toContain("eth_sendRawTransaction")
    })

    test("Sends eth_sendUserOperation bundles to send-transaction-rpc-url", async () => {
        const smartAccountClient = await getSmartAccountClient({
            entryPointVersion,
            anvilRpc,
            altoRpc: syncAlto.altoRpc
        })

        const hash = await smartAccountClient.sendUserOperation({
            calls: [
                {
                    to: "0x0000000000000000000000000000000000000000",
                    value: parseEther("0.15"),
                    data: "0x"
                }
            ]
        })
        const receipt = await smartAccountClient.waitForUserOperationReceipt({
            hash
        })

        expect(receipt.success).toEqual(true)
        expect(sequencer.state.methods).toContain("eth_sendRawTransaction")
        expect(syncRpc.state.methods).not.toContain("eth_sendRawTransaction")
        expect(syncRpc.state.methods).not.toContain(
            "eth_sendRawTransactionSync"
        )
    })
})

describe("pimlico_sendUserOperationNow with several send-transaction-sync-rpc-url", () => {
    const anvilRpc = inject("anvilRpc")
    const altoRpc = inject("altoRpc")
    const entryPoint = entryPoint07Address
    const entryPointVersion = "0.7" as EntryPointVersion

    let rpc: Awaited<ReturnType<typeof startRpcProxy>>
    let firstSyncRpc: Awaited<ReturnType<typeof startRpcProxy>>
    let secondSyncRpc: Awaited<ReturnType<typeof startRpcProxy>>
    let syncAlto: Awaited<ReturnType<typeof startAltoWithFlags>>

    beforeAll(async () => {
        rpc = await startRpcProxy({ upstream: anvilRpc })
        firstSyncRpc = await startRpcProxy({ upstream: anvilRpc })
        secondSyncRpc = await startRpcProxy({ upstream: anvilRpc })
        syncAlto = await startAltoWithFlags({
            anvilRpc: rpc.url,
            port: 8099,
            flags: {
                "instant-bundling-timeout": PROXIED_ALTO_INSTANT_TIMEOUT_MS,
                "instant-bundling-executor-wait": PROXIED_ALTO_EXECUTOR_WAIT_MS,
                "supports-eip7966": true,
                "send-transaction-sync-rpc-url": [
                    firstSyncRpc.url,
                    secondSyncRpc.url
                ].join(",")
            }
        })
    })

    afterAll(async () => {
        await syncAlto?.stop()
        await secondSyncRpc?.stop()
        await firstSyncRpc?.stop()
        await rpc?.stop()
    })

    beforeEach(async () => {
        firstSyncRpc.state.rejectSends = false
        firstSyncRpc.state.failSyncSends = false
        firstSyncRpc.state.rejectSyncMethod = false
        await clearBundlerState({ altoRpc: syncAlto.altoRpc })
        await beforeEachCleanUp({ anvilRpc, altoRpc })
    })

    const sendNow = async () => {
        const op = await prepareSignedUserOp({
            entryPointVersion,
            anvilRpc,
            altoRpc: syncAlto.altoRpc
        })
        firstSyncRpc.state.methods = []
        secondSyncRpc.state.methods = []

        return await rawRpc({
            url: syncAlto.altoRpc,
            method: "pimlico_sendUserOperationNow",
            params: [deepHexlify(op), entryPoint]
        })
    }

    test("Sends to the first url only", async () => {
        const { result, error } = await sendNow()

        expect(error).toBeUndefined()
        expect((result as UserOperationReceipt).success).toEqual(true)
        expect(firstSyncRpc.state.methods).toContain(
            "eth_sendRawTransactionSync"
        )
        expect(secondSyncRpc.state.methods).toEqual([])
    })

    test.each([
        { name: "is down", flag: "failSyncSends" as const },
        {
            name: "doesn't support the method",
            flag: "rejectSyncMethod" as const
        }
    ])(
        "Falls back to the second url when the first $name",
        async ({ flag }) => {
            firstSyncRpc.state[flag] = true

            const { result, error } = await sendNow()

            expect(error).toBeUndefined()
            expect((result as UserOperationReceipt).success).toEqual(true)
            expect(firstSyncRpc.state.methods).toContain(
                "eth_sendRawTransactionSync"
            )
            expect(secondSyncRpc.state.methods).toContain(
                "eth_sendRawTransactionSync"
            )
        }
    )

    test("Doesn't fall back when the first url rejects the transaction", async () => {
        firstSyncRpc.state.nonceGapCode = 6
        firstSyncRpc.state.rejectSends = true
        firstSyncRpc.state.nonceRejections = 0

        const { result, error } = await sendNow()

        expect(result).toBeUndefined()
        expect(error?.message).toEqual(
            "internal error while submitting the userOperation"
        )
        expect(firstSyncRpc.state.nonceRejections).toEqual(1)
        expect(secondSyncRpc.state.methods).not.toContain(
            "eth_sendRawTransactionSync"
        )
    })
})

describe("pimlico_sendUserOperationNow without a free executor", () => {
    const anvilRpc = inject("anvilRpc")
    const altoRpc = inject("altoRpc")
    const entryPoint = entryPoint07Address
    const entryPointVersion = "0.7" as EntryPointVersion

    let proxy: Awaited<ReturnType<typeof startRpcProxy>>
    let proxiedAlto: Awaited<ReturnType<typeof startAltoWithFlags>>

    beforeAll(async () => {
        proxy = await startRpcProxy({ upstream: anvilRpc })
        proxiedAlto = await startAltoWithFlags({
            anvilRpc: proxy.url,
            port: 8097,
            flags: {
                "instant-bundling-timeout": 1_000,
                "v7-max-executors": 1
            }
        })
    })

    afterAll(async () => {
        await proxiedAlto?.stop()
        await proxy?.stop()
    })

    beforeEach(async () => {
        await beforeEachCleanUp({ anvilRpc, altoRpc })
    })

    test("Adds the userOperation to the mempool", async () => {
        const [busyOp, op] = await Promise.all([
            prepareSignedUserOp({
                entryPointVersion,
                anvilRpc,
                altoRpc: proxiedAlto.altoRpc
            }),
            prepareSignedUserOp({
                entryPointVersion,
                anvilRpc,
                altoRpc: proxiedAlto.altoRpc
            })
        ])

        // The dropped bundle keeps the only executor busy.
        proxy.state.dropSends = true
        const { error: timeoutError } = await rawRpc({
            url: proxiedAlto.altoRpc,
            method: "pimlico_sendUserOperationNow",
            params: [deepHexlify(busyOp), entryPoint]
        })
        expect(timeoutError?.message).toContain("not yet included")

        proxy.state.methods = []
        const { result, error } = await rawRpc({
            url: proxiedAlto.altoRpc,
            method: "pimlico_sendUserOperationNow",
            params: [deepHexlify(op), entryPoint]
        })

        expect(result).toBeUndefined()
        expect(error?.code).toEqual(-32602)
        expect(error?.message).toContain("added to the mempool")
        const userOpHash = getUserOperationHash({
            userOperation: op,
            chainId: foundry.id,
            entryPointAddress: entryPoint,
            entryPointVersion
        })
        expect(error?.data).toEqual({ userOpHash })
        // Nothing was sent for it.
        expect(proxy.state.methods).not.toContain("eth_sendRawTransaction")

        const { result: status } = await rawRpc({
            url: proxiedAlto.altoRpc,
            method: "pimlico_getUserOperationStatus",
            params: [userOpHash]
        })
        expect(status).toMatchObject({ status: "not_submitted" })
    })
})

describe("pimlico_sendUserOperationNow with a conflicting userOperation in the mempool", () => {
    const anvilRpc = inject("anvilRpc")
    const altoRpc = inject("altoRpc")
    const entryPoint = entryPoint07Address
    const entryPointVersion = "0.7" as EntryPointVersion

    let proxy: Awaited<ReturnType<typeof startRpcProxy>>
    let proxiedAlto: Awaited<ReturnType<typeof startAltoWithFlags>>

    beforeAll(async () => {
        proxy = await startRpcProxy({ upstream: anvilRpc })
        proxiedAlto = await startAltoWithFlags({
            anvilRpc: proxy.url,
            port: 8100,
            flags: {
                "instant-bundling-timeout": 1_000,
                "bundle-mode": "manual",
                // The pending instant bundle keeps one executor busy.
                "v7-executor-private-keys": [15, 18]
                    .map(getAnvilPrivateKey)
                    .join(",")
            }
        })
    })

    afterAll(async () => {
        await proxiedAlto?.stop()
        await proxy?.stop()
    })

    test.each([
        { name: "the same userOperation", value: 1n, status: "submitted" },
        { name: "the same nonce", value: 2n, status: "rejected" }
    ])("Doesn't bundle $name", async ({ value, status }) => {
        proxy.state.dropSends = false
        await clearBundlerState({ altoRpc: proxiedAlto.altoRpc })
        await beforeEachCleanUp({ anvilRpc, altoRpc })

        const smartAccountClient = await getSmartAccountClient({
            entryPointVersion,
            anvilRpc,
            altoRpc: proxiedAlto.altoRpc
        })
        const nonce = await smartAccountClient.account.getNonce()
        const prepare = async (callValue: bigint) => {
            const op = (await smartAccountClient.prepareUserOperation({
                calls: [{ to: zeroAddress, value: callValue, data: "0x" }],
                nonce
            })) as UserOperation
            op.signature =
                await smartAccountClient.account.signUserOperation(op)
            return op
        }
        const queuedOp = await prepare(1n)
        const instantOp = await prepare(value)

        const { result: queuedHash } = await rawRpc({
            url: proxiedAlto.altoRpc,
            method: "eth_sendUserOperation",
            params: [deepHexlify(queuedOp), entryPoint]
        })

        // The instant bundle never lands, so it stays pending.
        proxy.state.dropSends = true
        const { error } = await rawRpc({
            url: proxiedAlto.altoRpc,
            method: "pimlico_sendUserOperationNow",
            params: [deepHexlify(instantOp), entryPoint]
        })
        expect(error?.message).toContain("not yet included")

        proxy.state.methods = []
        await sendBundleNow({ altoRpc: proxiedAlto.altoRpc })

        expect(proxy.state.methods).not.toContain("eth_sendRawTransaction")
        const { result } = await rawRpc({
            url: proxiedAlto.altoRpc,
            method: "pimlico_getUserOperationStatus",
            params: [queuedHash]
        })
        expect(result).toMatchObject({ status })
    })
})

describe("pimlico_sendUserOperationNow with skip-instant-bundling", () => {
    const anvilRpc = inject("anvilRpc")
    const altoRpc = inject("altoRpc")
    const entryPoint = entryPoint07Address
    const entryPointVersion = "0.7" as EntryPointVersion

    let mempoolAlto: Awaited<ReturnType<typeof startAltoWithFlags>>

    beforeAll(async () => {
        mempoolAlto = await startAltoWithFlags({
            anvilRpc,
            port: 8098,
            flags: {
                "skip-instant-bundling": true
            }
        })
    })

    afterAll(async () => {
        await mempoolAlto?.stop()
    })

    beforeEach(async () => {
        await beforeEachCleanUp({ anvilRpc, altoRpc })
    })

    test("Adds the userOperation to the mempool", async () => {
        const smartAccountClient = await getSmartAccountClient({
            entryPointVersion,
            anvilRpc,
            altoRpc: mempoolAlto.altoRpc
        })
        const op = await prepareSignedUserOp({
            entryPointVersion,
            anvilRpc,
            altoRpc: mempoolAlto.altoRpc
        })

        const { result, error } = await rawRpc({
            url: mempoolAlto.altoRpc,
            method: "pimlico_sendUserOperationNow",
            params: [deepHexlify(op), entryPoint]
        })

        expect(result).toBeUndefined()
        expect(error?.code).toEqual(-32602)
        expect(error?.message).toEqual(
            "userOperation was added to the mempool. Track it with eth_getUserOperationReceipt"
        )
        const userOpHash = getUserOperationHash({
            userOperation: op,
            chainId: foundry.id,
            entryPointAddress: entryPoint,
            entryPointVersion
        })
        expect(error?.data).toEqual({ userOpHash })

        // The regular bundling loop picks it up.
        const receipt = await smartAccountClient.waitForUserOperationReceipt({
            hash: userOpHash
        })
        expect(receipt.success).toEqual(true)
    })
})
