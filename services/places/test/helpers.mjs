import { once } from "node:events";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";

import { tileId } from "../dist/pmtiles.js";

function varints(values) {
  const bytes = [];
  for (let value of values) {
    while (value >= 128) {
      bytes.push((value % 128) | 128);
      value = Math.floor(value / 128);
    }
    bytes.push(value);
  }
  return bytes;
}

function directory(entries) {
  let last = 0;
  const ids = entries.map(({ id }) => {
    const step = id - last;
    last = id;
    return step;
  });
  return gzipSync(
    Buffer.from([
      ...varints([entries.length]),
      ...varints(ids),
      ...varints(entries.map(({ run }) => run)),
      ...varints(entries.map(({ length }) => length)),
      ...varints(
        entries.map(({ length, offset }, index) => {
          const before = entries[index - 1];
          return before && before.offset + before.length === offset && length
            ? 0
            : offset + 1;
        }),
      ),
    ]),
  );
}

/** A small but real map file. `leafEvery` splits its index into leaves. */
export function makeMap(tiles, { leafEvery = 2, pad = 0 } = {}) {
  let at = 0;
  const bodies = [];
  const entries = tiles
    .map(({ run = 1, text, x, y, z }) => ({ id: tileId(z, x, y), run, text }))
    .sort((a, b) => a.id - b.id)
    .map(({ id, run, text }) => {
      const body = gzipSync(text);
      bodies.push(body);
      const entry = { id, length: body.length, offset: at, run };
      at += body.length;
      return entry;
    });
  const leaves = [];
  const root = [];
  let leafAt = 0;
  for (let i = 0; i < entries.length; i += leafEvery) {
    const leaf = directory(entries.slice(i, i + leafEvery));
    root.push({
      id: entries[i].id,
      length: leaf.length,
      offset: leafAt,
      run: 0,
    });
    leaves.push(leaf);
    leafAt += leaf.length;
  }
  const rootBytes = directory(root);
  const header = Buffer.alloc(127);
  header.write("PMTiles", 0, "latin1");
  header[7] = 3;
  const put = (position, value) =>
    header.writeBigUInt64LE(BigInt(value), position);
  put(8, 127);
  put(16, rootBytes.length);
  put(40, 127 + rootBytes.length);
  put(48, leafAt);
  put(56, 127 + rootBytes.length + leafAt);
  put(64, at);
  header[96] = 1;
  header[97] = 2;
  header[98] = 2;
  header[99] = 1;
  header[100] = 0;
  header[101] = 15;
  return Buffer.concat([
    header,
    rootBytes,
    ...leaves,
    ...bodies,
    Buffer.alloc(pad, 7),
  ]);
}

export function bytesReader(file) {
  const reads = [];
  return {
    read: async (offset, length) => {
      reads.push([offset, length]);
      return new Uint8Array(file.subarray(offset, offset + length));
    },
    reads,
  };
}

/** Stands in for the map's publisher and for Wikipedia. */
export async function startUpstream(handle) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({
      headers: request.headers,
      method: request.method,
      url: request.url,
    });
    handle(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    requests,
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

export function serveMap(file, { etag = '"one"', missing = () => false } = {}) {
  return (request, response) => {
    if (missing(request)) return response.writeHead(404).end();
    if (request.method === "HEAD") {
      return response
        .writeHead(200, { "Content-Length": file.length, ETag: etag })
        .end();
    }
    if (request.headers["if-match"] !== etag) {
      return response.writeHead(412).end();
    }
    const [, from, to] = /bytes=(\d+)-(\d+)/u.exec(request.headers.range);
    const part = file.subarray(Number(from), Number(to) + 1);
    return response.writeHead(206, { "Content-Length": part.length }).end(part);
  };
}
