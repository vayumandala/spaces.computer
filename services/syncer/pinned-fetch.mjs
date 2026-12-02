/**
 * GET a URL, connecting only to the given addresses. The hostname in the URL
 * is still used for TLS (server name and certificate check). Redirects are
 * rejected. Returns a Response, like fetch.
 */
import https from "node:https";
import { pipeline, Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

const DECODERS = { gzip: createGunzip, "x-gzip": createGunzip, deflate: createInflate, br: createBrotliDecompress };

export function fetchPinned(url, { addresses, signal, transport = https }) {
  return new Promise((resolve, reject) => {
    const req = transport.get(
      url,
      {
        signal,
        // Ask for uncompressed bytes. If the server compresses anyway, the
        // body is decoded below, as fetch would.
        headers: { "accept-encoding": "identity" },
        lookup: (_host, options, done) =>
          options?.all ? done(null, addresses) : done(null, addresses[0].address, addresses[0].family),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          return reject(new Error("redirect refused"));
        }
        try {
          const headers = new Headers();
          for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
          const bodyless = status === 204 || status === 205 || status === 304;
          if (bodyless) res.resume();
          const encoding = String(res.headers["content-encoding"] ?? "").trim().toLowerCase();
          let body = res;
          // Skip decoding for responses with no body, whatever the header says.
          if (!bodyless && encoding && encoding !== "identity") {
            const decoder = DECODERS[encoding];
            if (!decoder) {
              res.destroy();
              return reject(new Error("unsupported content-encoding"));
            }
            // The reader applies the size cap to the decoded output.
            // pipeline handles errors on both streams, so a truncated or
            // invalid body fails the read instead of crashing the process.
            body = decoder();
            pipeline(res, body, () => {});
            headers.delete("content-encoding");
            headers.delete("content-length");
          }
          // Response throws on a status outside 200-599. This callback runs
          // outside the promise executor, so reject explicitly.
          resolve(new Response(bodyless ? null : Readable.toWeb(body), { status, headers }));
        } catch (e) {
          res.destroy();
          reject(e);
        }
      },
    );
    req.on("error", reject);
    // A 101 response does not reach the callback above. Without this the
    // request would never resolve or reject.
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      reject(new Error("protocol upgrade refused"));
    });
  });
}
