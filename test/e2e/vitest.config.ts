import { join } from "node:path"
import { config } from "dotenv"
import { defineConfig } from "vitest/config"

// Alto's internal import aliases (see src/tsconfig.json), needed by tests that
// import alto's modules directly.
const altoSrc = join(__dirname, "../../src")
const altoModules = [
    "cli",
    "executor",
    "mempool",
    "rpc",
    "types",
    "utils",
    "handlers",
    "store",
    "receiptCache"
]
const altoAliases = Object.fromEntries(
    altoModules.map((name) => [`@alto/${name}`, join(altoSrc, name)])
)

export default defineConfig({
    resolve: {
        alias: altoAliases
    },
    test: {
        coverage: {
            provider: "v8",
            reporter: process.env.CI ? ["lcov"] : ["text", "json", "html"],
            exclude: [
                "**/errors/utils.ts",
                "**/_cjs/**",
                "**/_esm/**",
                "**/_types/**"
            ]
        },
        env: {
            ...config({ path: join(__dirname, "../.env") }).parsed
        },
        sequence: {
            concurrent: false
        },
        fileParallelism: false,
        globalSetup: join(__dirname, "./setup.ts"),
        environment: "node",
        testTimeout: 60_000,
        hookTimeout: 45_000
        // setupFiles: [join(__dirname, "./setup.ts")],
        // globalSetup: [join(__dirname, "./globalSetup.ts")]
    }
})
