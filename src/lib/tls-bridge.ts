import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_SERVER_URL = "https://api.multica.ai";
const HOP_BY_HOP_REQ_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "accept-encoding",
]);
const HOP_BY_HOP_RES_HEADERS = new Set([
  "content-encoding",
  "transfer-encoding",
  "content-length",
  "connection",
]);

let bridgeUrlPromise: Promise<string> | undefined;

/** Detect macOS sandbox TLS/trustd verification failures from multica CLI output. */
export function isTlsCertificateError(stderr: string, stdout: string): boolean {
  const combined = `${stderr}\n${stdout}`.toLowerCase();
  return combined.includes("tls/certificate error");
}

async function resolveTargetServerUrl(): Promise<string> {
  const envUrl = process.env.MULTICA_SERVER_URL?.trim();
  if (envUrl && envUrl.startsWith("https://")) {
    return envUrl.replace(/\/+$/, "");
  }

  try {
    const configPath = join(homedir(), ".multica", "config.json");
    const raw = await readFile(configPath, "utf8");
    const parsed = JSON.parse(raw) as { server_url?: unknown };
    if (
      typeof parsed.server_url === "string" &&
      parsed.server_url.startsWith("https://")
    ) {
      return parsed.server_url.replace(/\/+$/, "");
    }
  } catch {
    // Fall back to default Multica Cloud URL.
  }

  return DEFAULT_SERVER_URL;
}

function mergeNoProxy(existing: string | undefined): string {
  const items = new Set(
    (existing ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  items.add("127.0.0.1");
  items.add("localhost");
  return Array.from(items).join(",");
}

async function forwardRequest(
  targetBase: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;

    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (HOP_BY_HOP_REQ_HEADERS.has(key.toLowerCase())) continue;
      headers[key] = Array.isArray(value) ? value.join(", ") : value;
    }

    const upstream = await fetch(`${targetBase}${req.url ?? "/"}`, {
      method: req.method ?? "GET",
      headers,
      body,
      redirect: "manual",
    });

    const resHeaders: Record<string, string> = {};
    upstream.headers.forEach((value, key) => {
      if (!HOP_BY_HOP_RES_HEADERS.has(key.toLowerCase())) {
        resHeaders[key] = value;
      }
    });

    res.writeHead(upstream.status, resHeaders);
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch (err) {
    res.statusCode = 502;
    res.end(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Start a lazy loopback HTTP->HTTPS bridge using Node's built-in OpenSSL CA
 * store so Go-based `multica` CLI calls succeed even inside sandboxes that
 * block macOS `com.apple.trustd`.
 */
export function ensureTlsBridge(): Promise<string> {
  if (bridgeUrlPromise) return bridgeUrlPromise;

  bridgeUrlPromise = (async () => {
    const targetBase = await resolveTargetServerUrl();
    const server = createServer((req, res) => {
      void forwardRequest(targetBase, req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    server.unref();
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind local TLS bridge");
    }
    return `http://127.0.0.1:${addr.port}`;
  })().catch((err) => {
    bridgeUrlPromise = undefined;
    throw err;
  });

  return bridgeUrlPromise;
}

export function buildBridgeEnv(bridgeUrl: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    MULTICA_SERVER_URL: bridgeUrl,
    NO_PROXY: mergeNoProxy(process.env.NO_PROXY),
    no_proxy: mergeNoProxy(process.env.no_proxy),
  };
}
