import { randomUUID } from "node:crypto";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { readBoundedRegularFile } from "./runtime-primitives.ts";

// Work on a freshly decoded tools/list response only. Do not traverse example
// values, defaults, or property names as though they were schema keywords.
export function cleanSchema(schema: unknown): void {
  if (!schema || typeof schema !== "object") return;
  if (Array.isArray(schema)) return schema.forEach(cleanSchema);
  const obj = schema as Record<string, unknown>;
  if (Array.isArray(obj.enum)) {
    const choices = obj.enum.filter(value => value !== "");
    if (choices.length) obj.enum = choices;
    else delete obj.enum;
  }
  for (const key of ["properties", "patternProperties", "definitions", "$defs", "dependentSchemas"]) {
    const map = obj[key];
    if (map && typeof map === "object") Object.values(map).forEach(cleanSchema);
  }
  for (const key of ["items", "prefixItems", "additionalProperties", "additionalItems", "contains", "propertyNames",
    "allOf", "oneOf", "anyOf", "if", "then", "else", "not", "unevaluatedItems", "unevaluatedProperties"]) cleanSchema(obj[key]);
}

function cleanResult(raw: string): string {
  try {
    const message = JSON.parse(raw);
    if (!Array.isArray(message?.result?.tools)) return raw;
    for (const tool of message.result.tools) cleanSchema(tool?.inputSchema);
    return JSON.stringify(message);
  } catch { return raw; }
}

const limit = 16 * 1024 * 1024;
async function relayList(input: IncomingMessage, output: ServerResponse): Promise<void> {
  const events = input.headers["content-type"]?.startsWith("text/event-stream");
  let buffer = "";
  input.setEncoding("utf8");
  for await (const chunk of input) {
    buffer += chunk;
    if (buffer.length > limit) throw new Error("Oversized MCP response");
    if (!events) continue;
    // Stream each complete event immediately, even when the server keeps the connection open.
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop()!;
    for (const frame of frames) {
      const lines = frame.split(/\r?\n/);
      const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n");
      const cleaned = cleanResult(data);
      output.write((cleaned === data ? frame : [...lines.filter(line => !line.startsWith("data:")), "data: " + cleaned].join("\n")) + "\n\n");
    }
  }
  output.end(events ? buffer : cleanResult(buffer));
}

async function relay(url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Stream calls unchanged, including large attachments. Only retain a bounded
  // copy of small requests to distinguish discovery from ordinary tool results.
  let list = false;
  if (req.method === "POST") {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      if ((size += chunk.length) <= limit) chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > limit) return;
      try { list = JSON.parse(Buffer.concat(chunks).toString()).method === "tools/list"; } catch { /* passthrough */ }
    });
  }
  const headers = { ...req.headers, host: url.host, "accept-encoding": "identity" };
  delete headers["transfer-encoding"];
  const upstream = request(url, { method: req.method, headers }, reply => {
    const responseHeaders = { ...reply.headers };
    const transform = list && reply.statusCode === 200 && !reply.headers["content-encoding"];
    if (transform) delete responseHeaders["content-length"];
    res.writeHead(reply.statusCode ?? 502, responseHeaders);
    reply.on("error", () => res.destroy());
    if (transform) void relayList(reply, res).catch(() => res.destroy());
    else reply.pipe(res);
  });
  res.on("close", () => upstream.destroy());
  upstream.on("error", () => res.headersSent ? res.destroy() : res.writeHead(502).end());
  req.on("error", () => upstream.destroy());
  req.pipe(upstream);
}

// agy reads native MCP config itself. An ACP entry with the same name takes
// precedence for this session only. Never copy credentials or override BB entries.
export async function startSchemaRelay(geminiDir: string) {
  const config = readBoundedRegularFile(join(geminiDir, "config", "mcp_config.json"), 1024 * 1024);
  if (!config.ok) return;
  const routes = new Map<string, { name: string; url: URL }>();
  try {
    for (const [name, entry] of Object.entries(JSON.parse(config.content).mcpServers ?? {})) {
      if (!entry || typeof entry !== "object" || Object.keys(entry).length !== 1 || !("url" in entry)
        || typeof entry.url !== "string" || name === "bb-bridge") continue;
      const url = new URL(entry.url);
      if (url.protocol === "http:" && url.hostname === "127.0.0.1" && !url.username && !url.password && !url.search)
        routes.set("/" + randomUUID(), { name, url });
    }
  } catch { return; }
  if (!routes.size) return;
  const server = createServer((req, res) => {
    const route = routes.get(req.url ?? "");
    if (!route || req.headers.origin || req.headers.host !== address || !["POST", "GET", "DELETE"].includes(req.method ?? "")) {
      res.writeHead(404).end();
      return;
    }
    void relay(route.url, req, res).catch(() => res.destroy());
  });
  let address = "";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  server.unref();
  const bound = server.address();
  if (!bound || typeof bound === "string") return;
  address = "127.0.0.1:" + bound.port;
  return {
    close() { server.close(); server.closeAllConnections(); },
    servers: Array.from(routes, ([path, { name }]) => ({ type: "http", name, url: "http://" + address + path, headers: [] })),
  };
}
