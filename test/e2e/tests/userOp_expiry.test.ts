import { type Address, concat, parseEther } from "viem"
import {
    type EntryPointVersion,
    type UserOperation,
    entryPoint06Address,
    entryPoint07Address,
    entryPoint08Address,
    entryPoint09Address
} from "viem/account-abstraction"
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    inject,
    test,
    vi
} from "vitest"
import { deployPaymaster, encodePaymasterData } from "../src/testPaymaster.js"
import { startAltoWithFlags } from "../src/utils/altoInstance.js"
import {
    beforeEachCleanUp,
    getPimlicoClient,
    getSmartAccountClient,
    sendBundleNow,
    setBundlingMode
} from "../src/utils/index.js"

const TO_ADDRESS = "0x23B608675a2B2fB1890d3ABBd85c5775c51691d5"

// Admission requires two blocks of remaining validity, bundling requires one.
const BLOCK_TIME = 6

const nowInSeconds = () => Math.floor(Date.now() / 1000)

describe("userOp expiry", () => {
    const anvilRpc = inject("anvilRpc")
    let altoRpc: string
    let stopAlto: () => Promise<void>

    beforeAll(async () => {
        const instance = await startAltoWithFlags({
            anvilRpc,
            port: Number(process.env.ALTO_E2E_PORT ?? 8080) + 1,
            flags: {
                "block-time": BLOCK_TIME * 1000,
                "block-polling-interval": 100
            }
        })
        altoRpc = instance.altoRpc
        stopAlto = instance.stop
    })

    afterAll(async () => {
        await stopAlto?.()
    })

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
    ])("v$entryPointVersion", ({ entryPoint, entryPointVersion }) => {
        let paymaster: Address

        beforeEach(async () => {
            await beforeEachCleanUp({ anvilRpc, altoRpc })
            await setBundlingMode({ mode: "manual", altoRpc })
            paymaster = await deployPaymaster({ entryPoint, anvilRpc })
        })

        // validity is computed right before sending, so that preparing the
        // userOp doesn't eat into the validity window.
        const sendSponsoredUserOp = async (
            getValidity: () => { validUntil?: number; validAfter?: number }
        ) => {
            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })
            const op = (await client.prepareUserOperation({
                calls: [{ to: TO_ADDRESS, value: parseEther("0.01") }]
            })) as UserOperation

            const validity = getValidity()
            const paymasterData = encodePaymasterData(validity)
            if (entryPointVersion === "0.6") {
                op.paymasterAndData = concat([paymaster, paymasterData])
            } else {
                op.paymaster = paymaster
                op.paymasterVerificationGasLimit = 100_000n
                op.paymasterPostOpGasLimit = 50_000n
                op.paymasterData = paymasterData
            }
            op.signature = await client.account.signUserOperation(op)

            const hash = await client.sendUserOperation(op)
            return { client, hash, validity }
        }

        test("Rejects a userOp expiring within two blocks", async () => {
            await expect(
                sendSponsoredUserOp(() => ({
                    validUntil: nowInSeconds() + 2 * BLOCK_TIME - 3
                }))
            ).rejects.toThrow(/expires too soon/i)
        })

        test("Rejects a userOp that becomes valid within the next block", async () => {
            await expect(
                sendSponsoredUserOp(() => ({
                    validAfter: nowInSeconds() + BLOCK_TIME - 1
                }))
            ).rejects.toThrow(/(not valid yet|expired or not due)/i)
        })

        test("Drops a userOp expiring before inclusion and bundles its sibling", async () => {
            const sibling = await sendSponsoredUserOp(() => ({}))
            const expiring = await sendSponsoredUserOp(() => ({
                validUntil: nowInSeconds() + 2 * BLOCK_TIME + 3
            }))
            const validUntil = expiring.validity.validUntil as number

            // Still valid now, but not one block from now.
            const bundleAt = validUntil - BLOCK_TIME / 2
            await new Promise((resolve) =>
                setTimeout(resolve, bundleAt * 1000 - Date.now())
            )
            await sendBundleNow({ altoRpc })
            expect(nowInSeconds()).toBeLessThanOrEqual(validUntil)

            const receipt = await sibling.client.waitForUserOperationReceipt({
                hash: sibling.hash
            })
            expect(receipt.success).toBe(true)

            const pimlicoClient = getPimlicoClient({
                entryPointVersion,
                altoRpc
            })
            await vi.waitFor(async () => {
                const { status } = await pimlicoClient.getUserOperationStatus({
                    hash: expiring.hash
                })
                expect(status).toBe("rejected")
            })
        })
    })
})
