import { readFile } from "node:fs/promises"
import { hexData32Pattern } from "@alto/types"
import { Decrypter, armor } from "age-encryption"
import { z } from "zod"
import type { IOptionsInput } from "./config"

const EXECUTOR_VERSIONS = ["v6", "v7", "v8", "v9"] as const

const privateKeySchema = z.string().regex(hexData32Pattern)

const executorKeysSchema = z
    .object({
        // Format version of the file, a missing version means 1
        version: z.literal(1).optional(),
        v6: z.array(privateKeySchema).optional(),
        v7: z.array(privateKeySchema).optional(),
        v8: z.array(privateKeySchema).optional(),
        v9: z.array(privateKeySchema).optional()
    })
    .strict()

type ExecutorKeys = z.infer<typeof executorKeysSchema>

function formatIssues(error: z.ZodError): string {
    // Paths and zod messages only, never the received values
    return error.issues
        .map((issue) =>
            issue.path.length > 0 ? issue.path.join(".") : issue.message
        )
        .join(", ")
}

function createDecrypter(identity: string): Decrypter {
    const identities = identity
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "" && !line.startsWith("#"))
    if (identities.length === 0) {
        throw new Error("age-identity contains no age identity")
    }

    const decrypter = new Decrypter()
    for (const line of identities) {
        decrypter.addIdentity(line)
    }
    return decrypter
}

async function decryptFile({
    decrypter,
    file,
    option
}: {
    decrypter: Decrypter
    file: string
    option: string
}): Promise<string> {
    const ciphertext = await readFile(file, "utf8")

    let bytes: Uint8Array
    try {
        bytes = armor.decode(ciphertext)
    } catch {
        throw new Error(
            `${option} is not an ASCII-armored age file (encrypt with age -a)`
        )
    }

    return await decrypter.decrypt(bytes, "text")
}

async function loadExecutorKeys({
    decrypter,
    file
}: {
    decrypter: Decrypter
    file: string
}): Promise<ExecutorKeys> {
    const plaintext = await decryptFile({
        decrypter,
        file,
        option: "age-executor-keys-path"
    })

    // JSON.parse errors quote the input, which here is private keys
    let json: unknown
    try {
        json = JSON.parse(plaintext)
    } catch {
        throw new Error("Decrypted age-executor-keys-path is not valid JSON")
    }

    const parsed = executorKeysSchema.safeParse(json)
    if (!parsed.success) {
        throw new Error(
            `Invalid age-executor-keys-path at: ${formatIssues(parsed.error)}`
        )
    }

    const keys = EXECUTOR_VERSIONS.flatMap(
        (version) => parsed.data[version] ?? []
    ).map((key) => key.toLowerCase())
    if (new Set(keys).size !== keys.length) {
        throw new Error("age-executor-keys-path contains the same key twice")
    }

    return parsed.data
}

async function loadUtilityKey({
    decrypter,
    file
}: {
    decrypter: Decrypter
    file: string
}): Promise<string> {
    const plaintext = await decryptFile({
        decrypter,
        file,
        option: "age-utility-key-path"
    })

    const key = plaintext.trim()
    if (!privateKeySchema.safeParse(key).success) {
        throw new Error(
            "Decrypted age-utility-key-path is not a 32-byte hex private key"
        )
    }

    return key
}

// Each encrypted file replaces the raw args it covers, so a deployment can
// carry both while migrating
export async function applyEncryptedKeys(args: IOptionsInput): Promise<{
    args: IOptionsInput
    overriddenArgs: string[]
}> {
    const executorKeysPath = args["age-executor-keys-path"]
    const utilityKeyPath = args["age-utility-key-path"]
    if (!executorKeysPath && !utilityKeyPath) {
        return { args, overriddenArgs: [] }
    }

    const identity = args["age-identity"]
    if (!identity) {
        throw new Error(
            "age-executor-keys-path and age-utility-key-path require age-identity"
        )
    }
    const decrypter = createDecrypter(identity)

    const [executorKeys, utilityKey] = await Promise.all([
        executorKeysPath
            ? loadExecutorKeys({ decrypter, file: executorKeysPath })
            : undefined,
        utilityKeyPath
            ? loadUtilityKey({ decrypter, file: utilityKeyPath })
            : undefined
    ])

    const { "age-identity": _, ...rest } = args
    const result: IOptionsInput = { ...rest }
    const overriddenArgs: string[] = []

    if (executorKeys) {
        for (const version of EXECUTOR_VERSIONS) {
            const arg = `${version}-executor-private-keys` as const
            if (args[arg] !== undefined) {
                overriddenArgs.push(arg)
            }
            result[arg] = executorKeys[version]
        }
    }

    if (utilityKey) {
        if (args["utility-private-key"] !== undefined) {
            overriddenArgs.push("utility-private-key")
        }
        result["utility-private-key"] = utilityKey
    }

    return { args: result, overriddenArgs }
}
