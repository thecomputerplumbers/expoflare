import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import type {
  AssetRecord,
  ChannelPointer,
  Platform,
  UpdateRecord,
} from "./protocol.ts"

interface Target {
  /** Where the handler is mounted, e.g. `https://example.com/updates`. */
  url: string
  /** The handler's `publishToken`. */
  token: string
  fetch?: typeof fetch
}

export interface PublishOptions extends Target {
  platform: Platform
  channel: string
  /** Expo project root. Defaults to the current directory. */
  root?: string
  /** Where `expo export` writes. Defaults to a per-platform cache directory. */
  distDir?: string
  /** Defaults to what the project's `runtimeVersion` policy resolves to. */
  runtimeVersion?: string
  message?: string
  /** Publish an existing export instead of running `expo export`. */
  skipExport?: boolean
  /** Extra arguments passed to `expo export`. */
  exportArgs?: string[]
  /** The manifest's `extra.expoClient`. Defaults to `expo config --type public`. */
  expoConfig?: Record<string, unknown>
  log?: (message: string) => void
}

export interface PublishManyOptions extends Omit<PublishOptions, "platform"> {
  platforms: readonly Platform[]
}

export interface RollbackOptions extends Target {
  platform: Platform
  channel: string
  root?: string
  runtimeVersion?: string
  /** Serve this earlier update again. Without it, roll back to the embedded bundle. */
  updateId?: string
}

export interface StatusOptions extends Target {
  platform: Platform
  channel: string
  root?: string
  runtimeVersion?: string
}

export interface ChannelStatus {
  channel: string
  runtimeVersion: string
  platform: Platform
  current: ChannelPointer | null
}

/** What `expo export` writes to `metadata.json`. */
interface ExportMetadata {
  fileMetadata?: Partial<
    Record<
      Platform,
      { bundle: string; assets: { path: string; ext: string }[] }
    >
  >
}

interface LocalAsset extends AssetRecord {
  file: string
  data?: Buffer
}

const UPLOADS_AT_ONCE = 12
const UPLOAD_ATTEMPTS = 3
const MISSING_CHUNK_SIZE = 1000

/** Exports the app for one platform and publishes it to a channel. */
export async function publish(options: PublishOptions): Promise<UpdateRecord> {
  const [update] = await publishMany({
    ...options,
    platforms: [options.platform],
  })
  return update!
}

/**
 * Exports one or more platforms in parallel, deduplicates and uploads missing
 * assets once, and publishes each platform to the channel.
 */
export async function publishMany(
  options: PublishManyOptions
): Promise<UpdateRecord[]> {
  const platforms = [...new Set(options.platforms)]
  if (platforms.length === 0) {
    throw new Error("At least one platform is required.")
  }

  const root = path.resolve(options.root ?? ".")
  const log = options.log ?? (() => {})
  const explicitDistDir = options.distDir
    ? path.resolve(root, options.distDir)
    : null
  const distDirFor = (platform: Platform) =>
    explicitDistDir ??
    path.resolve(root, "node_modules", ".cache", "expoflare-updates", platform)

  // Resolve runtime versions (and expo config) concurrently; overlap with
  // `expo export` to eliminate serial CLI boot latency.
  const runtimeVersionsPromise = Promise.all(
    platforms.map(async (platform) => {
      const rv =
        options.runtimeVersion ??
        (await resolveRuntimeVersionAsync(root, platform))
      log(`Runtime version (${platform}): ${rv}`)
      return [platform, rv] as const
    })
  )
  const expoConfigPromise = options.expoConfig
    ? Promise.resolve(options.expoConfig)
    : readExpoConfigAsync(root)

  const exportPromise = options.skipExport
    ? Promise.resolve()
    : explicitDistDir && platforms.length > 1
      ? (async () => {
          rmSync(explicitDistDir, { recursive: true, force: true })
          await runExpoAsync(
            root,
            [
              "export",
              ...platforms.flatMap((platform) => ["--platform", platform]),
              "--output-dir",
              explicitDistDir,
              ...(options.exportArgs ?? []),
            ],
            "inherit"
          )
        })()
      : Promise.all(
          platforms.map(async (platform) => {
            const targetDir = distDirFor(platform)
            rmSync(targetDir, { recursive: true, force: true })
            await runExpoAsync(
              root,
              [
                "export",
                "--platform",
                platform,
                "--output-dir",
                targetDir,
                ...(options.exportArgs ?? []),
              ],
              "inherit"
            )
          })
        )

  const [runtimeEntries, expoConfig] = await Promise.all([
    runtimeVersionsPromise,
    expoConfigPromise,
    exportPromise,
  ])
  const runtimeByPlatform = new Map<Platform, string>(runtimeEntries)

  const exportsByPlatform = await Promise.all(
    platforms.map(async (platform) => ({
      platform,
      ...(await readExportAsync(distDirFor(platform), platform)),
    }))
  )

  // Deduplicate assets across platforms so shared images/fonts are only
  // checked and uploaded once.
  const uniqueAssets = new Map<string, LocalAsset>()
  for (const item of exportsByPlatform) {
    for (const asset of [item.launchAsset, ...item.assets]) {
      if (!uniqueAssets.has(asset.hash)) {
        uniqueAssets.set(asset.hash, asset)
      }
    }
  }

  const allUnique = [...uniqueAssets.values()]
  const missingHashes = await findMissingAssets(allUnique, options)
  const toUpload = allUnique.filter((asset) => missingHashes.has(asset.hash))

  let uploaded = 0
  let cursor = 0
  const workers = Math.min(UPLOADS_AT_ONCE, toUpload.length)
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < toUpload.length) {
        const asset = toUpload[cursor++]!
        await putAsset(asset, options)
        asset.data = undefined
        uploaded++
      }
    })
  )
  // Release cached buffers for assets that were already on the server.
  for (const asset of allUnique) asset.data = undefined

  log(`Uploaded ${uploaded} of ${allUnique.length} files (the rest were there)`)

  const updates = await Promise.all(
    exportsByPlatform.map(async ({ platform, launchAsset, assets }) => {
      const runtimeVersion = runtimeByPlatform.get(platform)!
      const { update } = await request<{ update: UpdateRecord }>(
        options,
        "updates",
        {
          channel: options.channel,
          platform,
          runtimeVersion,
          message: options.message,
          launchAsset: record(launchAsset),
          assets: assets.map(record),
          extra: { expoClient: expoConfig },
        }
      )
      log(
        `Published ${update.id} to ${update.channel} (${update.platform}, runtime ${update.runtimeVersion})`
      )
      return update
    })
  )

  return updates
}

/**
 * Points a channel back at an earlier update, or at the bundle embedded in
 * the build when no `updateId` is given.
 */
export async function rollback(options: RollbackOptions): Promise<unknown> {
  const root = path.resolve(options.root ?? ".")
  return request(options, "rollback", {
    channel: options.channel,
    platform: options.platform,
    runtimeVersion:
      options.runtimeVersion ??
      (await resolveRuntimeVersionAsync(root, options.platform)),
    updateId: options.updateId,
  })
}

/** Reads what a channel currently serves for one runtime version and platform. */
export async function status(options: StatusOptions): Promise<ChannelStatus> {
  const root = path.resolve(options.root ?? ".")
  const runtimeVersion =
    options.runtimeVersion ??
    (await resolveRuntimeVersionAsync(root, options.platform))
  const params = new URLSearchParams({
    channel: options.channel,
    "runtime-version": runtimeVersion,
    platform: options.platform,
  })
  const response = await (options.fetch ?? fetch)(
    `${baseUrl(options)}/status?${params.toString()}`,
    {
      headers: {
        authorization: `Bearer ${options.token}`,
      },
    }
  )
  if (!response.ok) await fail(response, "GET status")
  return (await response.json()) as ChannelStatus
}

/** Reads the bundle and assets of one platform from an `expo export`. */
export function readExport(
  distDir: string,
  platform: Platform
): { launchAsset: LocalAsset; assets: LocalAsset[] } {
  const files = readExportMetadata(distDir, platform)
  return {
    launchAsset: localAssetSync(
      path.join(distDir, files.bundle),
      ".bundle",
      "application/javascript"
    ),
    assets: files.assets.map((asset) =>
      localAssetSync(
        path.join(distDir, asset.path),
        `.${asset.ext}`,
        CONTENT_TYPES[asset.ext.toLowerCase()] ?? "application/octet-stream"
      )
    ),
  }
}

async function readExportAsync(
  distDir: string,
  platform: Platform
): Promise<{ launchAsset: LocalAsset; assets: LocalAsset[] }> {
  const files = readExportMetadata(distDir, platform)
  const [launchAsset, assets] = await Promise.all([
    localAssetAsync(
      path.join(distDir, files.bundle),
      ".bundle",
      "application/javascript"
    ),
    Promise.all(
      files.assets.map((asset) =>
        localAssetAsync(
          path.join(distDir, asset.path),
          `.${asset.ext}`,
          CONTENT_TYPES[asset.ext.toLowerCase()] ?? "application/octet-stream"
        )
      )
    ),
  ])
  return { launchAsset, assets }
}

function readExportMetadata(distDir: string, platform: Platform) {
  const metadataPath = path.join(distDir, "metadata.json")
  if (!existsSync(metadataPath)) {
    throw new Error(
      `${metadataPath} not found. Run \`expo export --platform ${platform}\` first, or drop --skip-export.`
    )
  }
  const metadata: ExportMetadata = JSON.parse(
    readFileSync(metadataPath, "utf8")
  )
  const files = metadata.fileMetadata?.[platform]
  if (!files) {
    throw new Error(`${metadataPath} has no ${platform} export.`)
  }
  return files
}

function localAssetSync(
  file: string,
  fileExtension: string,
  contentType: string
): LocalAsset {
  const data = readFileSync(file)
  return buildLocalAsset(file, fileExtension, contentType, data)
}

async function localAssetAsync(
  file: string,
  fileExtension: string,
  contentType: string
): Promise<LocalAsset> {
  const data = await readFile(file)
  return buildLocalAsset(file, fileExtension, contentType, data)
}

function buildLocalAsset(
  file: string,
  fileExtension: string,
  contentType: string,
  data: Buffer
): LocalAsset {
  const digest = createHash("sha256").update(data).digest()
  return {
    file,
    data,
    hash: digest.toString("base64url"),
    key: digest.toString("hex"),
    contentType,
    fileExtension,
  }
}

const record = ({
  file: _file,
  data: _data,
  ...asset
}: LocalAsset): AssetRecord => asset

/**
 * Determines which assets are not yet stored on the server. Uses the batch
 * `POST /assets/missing` route when available and falls back to concurrent
 * `HEAD /assets/:hash` requests for older Workers.
 */
async function findMissingAssets(
  assets: LocalAsset[],
  target: Target
): Promise<Set<string>> {
  if (assets.length === 0) return new Set()
  const send = target.fetch ?? fetch
  const url = `${baseUrl(target)}/assets/missing`
  const missing = new Set<string>()

  for (let i = 0; i < assets.length; i += MISSING_CHUNK_SIZE) {
    const chunk = assets.slice(i, i + MISSING_CHUNK_SIZE)
    const response = await withRetry(() =>
      send(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${target.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ hashes: chunk.map((a) => a.hash) }),
      })
    )
    if (response.status === 404) {
      return findMissingViaHead(assets, target)
    }
    if (!response.ok) await fail(response, "POST assets/missing")
    const body = (await response.json()) as { missing: string[] }
    for (const hash of body.missing) missing.add(hash)
  }

  return missing
}

async function findMissingViaHead(
  assets: LocalAsset[],
  target: Target
): Promise<Set<string>> {
  const send = target.fetch ?? fetch
  const base = baseUrl(target)
  const missing = new Set<string>()
  let cursor = 0
  const workers = Math.min(UPLOADS_AT_ONCE, assets.length)
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < assets.length) {
        const asset = assets[cursor++]!
        const head = await withRetry(() =>
          send(`${base}/assets/${asset.hash}`, { method: "HEAD" })
        )
        if (!head.ok) missing.add(asset.hash)
      }
    })
  )
  return missing
}

async function putAsset(asset: LocalAsset, target: Target) {
  const send = target.fetch ?? fetch
  const url = `${baseUrl(target)}/assets/${asset.hash}`
  const body = asset.data ?? (await readFile(asset.file))
  const response = await withRetry(() =>
    send(url, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${target.token}`,
        "content-type": asset.contentType,
      },
      body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
    })
  )
  if (!response.ok) await fail(response, `uploading ${asset.file}`)
}

async function withRetry(send: () => Promise<Response>): Promise<Response> {
  let lastError: unknown
  for (let attempt = 0; attempt < UPLOAD_ATTEMPTS; attempt++) {
    try {
      const response = await send()
      if (
        (response.status === 429 || response.status >= 500) &&
        attempt + 1 < UPLOAD_ATTEMPTS
      ) {
        await sleep(150 * (attempt + 1))
        continue
      }
      return response
    } catch (error) {
      lastError = error
      if (attempt + 1 < UPLOAD_ATTEMPTS) {
        await sleep(150 * (attempt + 1))
        continue
      }
      throw lastError
    }
  }
  throw lastError
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function request<T>(
  target: Target,
  route: string,
  body: unknown
): Promise<T> {
  const response = await (target.fetch ?? fetch)(
    `${baseUrl(target)}/${route}`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${target.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }
  )
  if (!response.ok) await fail(response, `POST ${route}`)
  return (await response.json()) as T
}

const baseUrl = (target: Target) => target.url.replace(/\/+$/, "")

async function fail(response: Response, what: string): Promise<never> {
  const text = await response.text()
  let message = text
  try {
    message = JSON.parse(text).error ?? text
  } catch {
    // Not JSON: show the body as it came.
  }
  throw new Error(`${what} failed (${response.status}): ${message}`)
}

/** Whatever the project's `runtimeVersion` (a string or a policy) resolves to. */
async function resolveRuntimeVersionAsync(
  root: string,
  platform: Platform
): Promise<string> {
  let cli: string
  try {
    cli = createRequire(path.join(root, "package.json")).resolve(
      "expo-updates/bin/cli.js"
    )
  } catch {
    throw new Error(
      `Could not find \`expo-updates\` from ${root}. Install it, or pass --runtime-version.`
    )
  }
  const output = await runAsync(
    [cli, "runtimeversion:resolve", "--platform", platform],
    root
  )
  const version = parseJsonOutput(output).runtimeVersion
  if (typeof version !== "string" || version.length === 0) {
    throw new Error(
      "The project has no runtimeVersion. Set one in the app config, or pass --runtime-version."
    )
  }
  return version
}

async function readExpoConfigAsync(
  root: string
): Promise<Record<string, unknown>> {
  return parseJsonOutput(
    await runExpoAsync(root, ["config", "--json", "--type", "public"], "pipe")
  )
}

function runExpoAsync(
  root: string,
  args: string[],
  stdout: "inherit" | "pipe"
): Promise<string> {
  let cli: string
  try {
    cli = createRequire(path.join(root, "package.json")).resolve("expo/bin/cli")
  } catch {
    throw new Error(
      `Could not find the \`expo\` package from ${root}. Is this an Expo project?`
    )
  }
  return runAsync([cli, ...args], root, stdout)
}

function runAsync(
  args: string[],
  cwd: string,
  stdout: "inherit" | "pipe" = "pipe"
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      stdio: ["ignore", stdout, "inherit"],
    })
    let collected = ""
    if (stdout === "pipe" && child.stdout) {
      child.stdout.setEncoding("utf8")
      child.stdout.on("data", (chunk: string) => {
        collected += chunk
      })
    }
    child.on("error", reject)
    child.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `${path.basename(args[0]!)} ${args[1]} failed with exit code ${code}`
          )
        )
        return
      }
      resolve(collected)
    })
  })
}

/** The JSON a CLI printed, skipping any log lines before it. */
function parseJsonOutput(output: string): Record<string, unknown> {
  return JSON.parse(output.slice(output.indexOf("{")))
}

const CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
  json: "application/json",
  js: "application/javascript",
  html: "text/html",
  css: "text/css",
  txt: "text/plain",
  xml: "application/xml",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  lottie: "application/zip",
  db: "application/octet-stream",
}
