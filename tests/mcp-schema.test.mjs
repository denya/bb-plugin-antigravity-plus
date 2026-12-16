import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanSchema, startSchemaRelay } from "../mcp-schema.ts";

test("empty enum strings are removed only from schema keywords", () => {
  const schema = {
    properties: { kind: { enum: ["", "audio", "", null, 0, false], default: "" }, enum: { enum: [""] } },
    $defs: { nested: { items: { anyOf: [{ enum: [] }, { enum: ["ok"] }] } } },
    examples: [{ enum: [""] }], required: ["active"],
  };
  cleanSchema(schema);
  assert.deepEqual(schema.properties.kind, { enum: ["audio", null, 0, false], default: "" });
  assert.deepEqual(schema.properties.enum, {});
  assert.deepEqual(schema.$defs.nested.items.anyOf, [{}, { enum: ["ok"] }]);
  assert.deepEqual(schema.examples, [{ enum: [""] }]);
  assert.deepEqual(schema.required, ["active"]);
});

test("loopback relay cleans tools/list JSON and SSE, preserves calls, sessions and native config", async t => {
  const root = mkdtempSync(join(tmpdir(), "mcp-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "config"));
  const file = join(root, "config", "mcp_config.json");
  const original = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [
    { name: "indicator", inputSchema: { properties: { kind: { enum: ["", "audio"] } } } },
  ] } });
  const upstream = createServer((req, res) => {
    res.setHeader("mcp-session-id", req.headers["mcp-session-id"]);
    if (req.url === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: message\r\ndata: " + original.slice(0, 15));
      res.end(original.slice(15) + "\r\n\r\n");
    } else res.writeHead(200, { "content-type": "application/json", "content-length": original.length }).end(original);
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const url = "http://127.0.0.1:" + upstream.address().port;
  const config = JSON.stringify({ mcpServers: {
    plain: { url }, events: { url: url + "/events" }, disabled: { url, disabled: true },
    remote: { url: "https://example.org" }, protected: { url, headers: {} }, "bb-bridge": { url },
  } });
  writeFileSync(file, config);
  const relay = await startSchemaRelay(root);
  t.after(() => relay.close());
  assert.deepEqual(relay.servers.map(s => s.name), ["plain", "events"]);
  for (const server of relay.servers) {
    for (const method of ["tools/list", "tools/call"]) {
      const result = await fetch(server.url, { method: "POST", headers: { "mcp-session-id": "abc" }, body: JSON.stringify({ method }) });
      assert.equal(result.headers.get("mcp-session-id"), "abc");
      const text = await result.text();
      const data = server.name === "events" ? text.split("data: ")[1].trim() : text;
      if (method === "tools/call") assert.equal(data, original);
      else assert.deepEqual(JSON.parse(data).result.tools[0].inputSchema.properties.kind.enum, ["audio"]);
    }
    assert.equal((await fetch(server.url + "wrong")).status, 404);
    assert.equal((await fetch(server.url, { headers: { Origin: "https://example.org" } })).status, 404);
  }
  assert.equal(readFileSync(file, "utf8"), config);
});
