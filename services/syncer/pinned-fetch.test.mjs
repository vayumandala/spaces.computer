import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { gzipSync, brotliCompressSync } from "node:zlib";
import { after, before, describe, it } from "node:test";
import { fetchPinned } from "./pinned-fetch.mjs";

describe("pinned fetch", () => {
  let server, port;
  before(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/moved") {
        res.writeHead(302, { location: "http://elsewhere.example.test/" });
        return res.end();
      }
      if (req.url === "/gzip" || req.url === "/br") {
        const gz = req.url === "/gzip";
        const body = (gz ? gzipSync : brotliCompressSync)(Buffer.from('{"ok":true}'));
        res.writeHead(200, { "content-type": "application/json", "content-encoding": gz ? "gzip" : "br", "content-length": body.length });
        return res.end(body);
      }
      if (req.url === "/empty") {
        res.writeHead(204, { "content-encoding": "gzip" });
        return res.end();
      }
      if (req.url === "/cut" || req.url === "/plain") {
        const gz = gzipSync(Buffer.from('{"ok":true,"padding":"' + "x".repeat(200) + '"}'));
        const body = req.url === "/cut" ? gz.subarray(0, gz.length - 10) : Buffer.from("not compressed");
        res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
        return res.end(body);
      }
      if (req.url === "/ask") {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ encoding: req.headers["accept-encoding"] }));
      }
      if (req.url === "/missing") {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end('{"error":"NotFound"}');
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ host: req.headers.host }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = server.address().port;
  });
  after(() => server.close());

  const pinned = (path, extra = {}) =>
    fetchPinned(`http://no-such-name.example.test:${port}${path}`, {
      addresses: [{ address: "127.0.0.1", family: 4 }],
      transport: http,
      ...extra,
    });

  it("connects to the given address whatever the name resolves to", async () => {
    const res = await pinned("/");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { host: `no-such-name.example.test:${port}` });
  });

  it("returns error statuses as a response", async () => {
    const res = await pinned("/missing");
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error, "NotFound");
  });

  it("refuses a redirect", async () => {
    await assert.rejects(pinned("/moved"), /redirect refused/);
  });

  it("rejects a status a Response cannot carry", async () => {
    const raw = net.createServer((socket) => socket.end("HTTP/1.1 600 Odd\r\ncontent-length: 0\r\n\r\n"));
    await new Promise((resolve) => raw.listen(0, "127.0.0.1", resolve));
    try {
      await assert.rejects(
        fetchPinned(`http://no-such-name.example.test:${raw.address().port}/`, {
          addresses: [{ address: "127.0.0.1", family: 4 }],
          transport: http,
        }),
      );
    } finally {
      raw.close();
    }
  });

  it("asks for plain bytes and decodes a server that compresses anyway", async () => {
    assert.deepEqual(await (await pinned("/ask")).json(), { encoding: "identity" });
    assert.deepEqual(await (await pinned("/gzip")).json(), { ok: true });
    assert.deepEqual(await (await pinned("/br")).json(), { ok: true });
  });

  it("does not decode a response with no body", async () => {
    const res = await pinned("/empty");
    assert.equal(res.status, 204);
    assert.equal(await res.text(), "");
  });

  it("fails the read, not the process, on a malformed compressed body", async () => {
    await assert.rejects(async () => (await pinned("/cut")).text());
    await assert.rejects(async () => (await pinned("/plain")).text());
    assert.deepEqual(await (await pinned("/gzip")).json(), { ok: true });
  });

  it("rejects a protocol upgrade instead of hanging", async () => {
    const raw = net.createServer((socket) =>
      socket.write("HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n"),
    );
    await new Promise((resolve) => raw.listen(0, "127.0.0.1", resolve));
    try {
      await assert.rejects(
        fetchPinned(`http://no-such-name.example.test:${raw.address().port}/`, {
          addresses: [{ address: "127.0.0.1", family: 4 }],
          transport: http,
        }),
        /upgrade refused/,
      );
    } finally {
      raw.close();
    }
  });

  it("stops at the signal", async () => {
    await assert.rejects(pinned("/", { signal: AbortSignal.abort() }));
  });
});
