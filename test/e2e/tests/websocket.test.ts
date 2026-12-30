import { afterAll, beforeAll, describe, expect, inject, test } from "vitest"
import { startAltoWithFlags } from "../src/utils/altoInstance.js"

const WEBSOCKET_ALTO_PORT = 8093

const sendMessage = ({
    url,
    message
}: {
    url: string
    message: string
}): Promise<unknown> =>
    new Promise((resolve, reject) => {
        const socket = new WebSocket(url)
        socket.onopen = () => socket.send(message)
        socket.onmessage = ({ data }) => {
            resolve(JSON.parse(data))
            socket.close()
        }
        socket.onerror = () => reject(new Error("websocket error"))
        socket.onclose = () => reject(new Error("websocket closed"))
    })

describe("WebSocket server", () => {
    const anvilRpc = inject("anvilRpc")

    let websocketAlto: Awaited<ReturnType<typeof startAltoWithFlags>>
    let wsUrl: string

    beforeAll(async () => {
        websocketAlto = await startAltoWithFlags({
            anvilRpc,
            port: WEBSOCKET_ALTO_PORT,
            flags: { websocket: true, "api-version": "v1" }
        })
        wsUrl = websocketAlto.altoRpc.replace("http", "ws")
    })

    afterAll(async () => {
        await websocketAlto?.stop()
    })

    test.each([
        { version: "v99", error: "invalid version" },
        { version: "v2", error: "unsupported version v2" }
    ])(
        "$version returns an error and keeps the server running",
        async ({ version, error }) => {
            const response = await sendMessage({
                url: `${wsUrl}/${version}/rpc`,
                message: "{}"
            })
            expect(response).toMatchObject({
                jsonrpc: "2.0",
                id: null,
                error: { message: expect.stringContaining(error) }
            })

            const chainIdResponse = await sendMessage({
                url: `${wsUrl}/v1/rpc`,
                message: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "eth_chainId",
                    params: []
                })
            })
            expect(chainIdResponse).toMatchObject({ id: 1, result: "0x7a69" })
        }
    )
})
