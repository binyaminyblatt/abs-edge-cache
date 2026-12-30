import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";

function installGlobals(originFetch) {
  const edgeStore = new Map();
  globalThis.caches = {
    default: {
      async match(req) {
        const key = typeof req === "string" ? req : req.url;
        const hit = edgeStore.get(key);
        return hit ? hit.clone() : undefined;
      },
      async put(req, resp) {
        const key = typeof req === "string" ? req : req.url;
        edgeStore.set(key, resp.clone());
      },
      async delete(req) {
        const key = typeof req === "string" ? req : req.url;
        return edgeStore.delete(key);
      }
    }
  };
  globalThis.FixedLengthStream = class {
    constructor() {
      const chunks = [];
      let resolveDone;
      const done = new Promise((r) => { resolveDone = r; });
      this.writable = new WritableStream({
        write(chunk) { chunks.push(new Uint8Array(chunk)); },
        close() { resolveDone(Buffer.concat(chunks)); }
      });
      this.readable = done;
    }
  };
  globalThis.fetch = originFetch;
  return edgeStore;
}

function makeKv() {
  const m = new Map();
  return {
    store: m,
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async put(k, v) { m.set(k, String(v)); },
    async delete(k) { m.delete(k); }
  };
}

function makeR2() {
  const m = new Map();
  return {
    store: m,
    async head(k) {
      const o = m.get(k);
      if (!o) return null;
      return {
        key: k,
        size: o.data.length,
        httpEtag: o.etag,
        uploaded: o.uploaded,
        writeHttpMetadata(h) { if (o.contentType) h.set("content-type", o.contentType); }
      };
    },
    async get(k, opts = {}) {
      const o = m.get(k);
      if (!o) return null;
      let buf = o.data;
      let rangeObj = undefined;
      if (opts && opts.range) {
        const rh = typeof opts.range.get === "function" ? opts.range.get("range") : "";
        const match = /^bytes=(\d*)-(\d*)$/.exec(rh || "");
        if (match) {
          const start = match[1] ? parseInt(match[1], 10) : 0;
          const end = match[2] ? Math.min(parseInt(match[2], 10), o.data.length - 1) : o.data.length - 1;
          buf = o.data.subarray(start, end + 1);
          rangeObj = { offset: start, length: buf.length };
        }
      }
      return {
        key: k,
        size: o.data.length,
        httpEtag: o.etag,
        range: rangeObj,
        body: buf,
        writeHttpMetadata(h) { if (o.contentType) h.set("content-type", o.contentType); }
      };
    },
    async put(k, readable, opts = {}) {
      const data = await readable;
      m.set(k, {
        data: Buffer.from(data),
        etag: '"' + k + '"',
        uploaded: new Date().toISOString(),
        contentType: (opts.httpMetadata && opts.httpMetadata.contentType) || "audio/mpeg"
      });
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) m.delete(k);
    },
    async list(opts = {}) {
      const objs = [];
      for (const [k, v] of m.entries()) {
        if (opts.prefix && !k.startsWith(opts.prefix)) continue;
        objs.push({ key: k, size: v.data.length, uploaded: v.uploaded });
      }
      return { objects: objs, truncated: false };
    }
  };
}

function makeCtx() {
  const pending = [];
  return {
    waitUntil(p) { pending.push(Promise.resolve(p)); },
    async flush() { await Promise.allSettled(pending); }
  };
}

async function signJwt(payload, secret) {
  const enc = new TextEncoder();
  const b64u = (buf) => Buffer.from(buf).toString("base64url");
  const header = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64u(JSON.stringify(payload));
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(header + "." + body));
  return `${header}.${body}.${b64u(sig)}`;
}

function makeEnv(overrides = {}) {
  return {
    ORIGIN: "https://origin.example.com",
    FREE_TIER_GUARD: "yes",
    VERIFY_JWT: "no",
    SESSION_LOCK: "yes",
    MAX_LOGIN_ATTEMPTS: "5",
    MAX_BUCKET_BYTES: "9000000000",
    MAX_CLASS_A_MONTH: "800000",
    MAX_CLASS_B_MONTH: "8000000",
    MAX_WARM_MB: "2000",
    WARM_WINDOW_TRACKS: "5",
    KV: makeKv(),
    CACHE: makeR2(),
    WARM: { sent: [], async send(job) { this.sent.push(job); } },
    ...overrides
  };
}

test("scanner blocker returns instant 404 without hitting origin", async () => {
  let originCalls = 0;
  installGlobals(async () => { originCalls++; return new Response("nope"); });
  const env = makeEnv();
  const ctx = makeCtx();
  const res = await worker.fetch(new Request("https://edge.example.com/.env"), env, ctx);
  assert.equal(res.status, 404);
  assert.equal(originCalls, 0);
});

test("sliding-window track warming respects WARM_WINDOW_TRACKS and advances on track play", async () => {
  const tracks = Array.from({ length: 12 }, (_, i) => ({
    index: i + 1,
    contentUrl: `/public/session/sess-1/track/${i + 1}`,
    mimeType: "audio/mpeg",
    startOffset: i * 100,
    duration: 100,
    metadata: { size: 1000, filename: `ch${i + 1}.mp3` }
  }));
  installGlobals(async (req) => {
    const url = typeof req === "string" ? req : req.url;
    if (url.includes("/api/items/book-1/play")) {
      return new Response(JSON.stringify({
        id: "sess-1",
        libraryItemId: "book-1",
        userId: "user-1",
        currentTime: 250, // inside track 3 (index 2)
        audioTracks: tracks
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(Buffer.alloc(1000, 7), { status: 200, headers: { "content-length": "1000", "content-type": "audio/mpeg" } });
  });

  const env = makeEnv({ WARM_WINDOW_TRACKS: "3" });
  const ctx1 = makeCtx();
  const playReq = new Request("https://edge.example.com/api/items/book-1/play", {
    method: "POST",
    headers: { authorization: "Bearer tok", "user-agent": "Absorb/1.0 CFNetwork/1400 Darwin/22" }
  });
  Object.defineProperty(playReq, "cf", { value: { country: "US" } });
  const playRes = await worker.fetch(playReq, env, ctx1);
  assert.equal(playRes.status, 200);
  await ctx1.flush();

  // Only 3 tracks starting from active chapter (3, 4, 5) should be queued
  assert.deepEqual(env.WARM.sent.map((j) => j.n), ["3", "4", "5"]);

  // Now simulate listening to track 4: sliding window should enqueue track 6 (tracks 4 & 5 already flagged)
  const ctx2 = makeCtx();
  const track4Req = new Request("https://edge.example.com/public/session/sess-1/track/4", {
    headers: { "user-agent": "AppleCoreMedia/1.0.0.20" }
  });
  Object.defineProperty(track4Req, "cf", { value: { country: "US" } });
  await worker.fetch(track4Req, env, ctx2);
  await ctx2.flush();
  assert.deepEqual(env.WARM.sent.map((j) => j.n), ["3", "4", "5", "6"]);
});

test("R2 206 byte-range serving and 304 Not Modified work at edge", async () => {
  installGlobals(async () => new Response("origin", { status: 200 }));
  const env = makeEnv();
  await env.KV.put("sess:s1", JSON.stringify({
    item: "book-1",
    userId: "u1",
    country: "US",
    playerFamily: "apple-media",
    closed: false,
    trackOrder: ["1"],
    tracks: { "1": { key: "book-1/track-1", size: 10, mime: "audio/mpeg" } }
  }));
  await env.CACHE.put("book-1/track-1", Promise.resolve(Buffer.from("0123456789")), {
    httpMetadata: { contentType: "audio/mpeg" }
  });

  const ctx = makeCtx();
  const req = new Request("https://edge.example.com/public/session/s1/track/1", {
    headers: { range: "bytes=2-5", "user-agent": "AppleCoreMedia/1.0" }
  });
  Object.defineProperty(req, "cf", { value: { country: "US" } });
  const res = await worker.fetch(req, env, ctx);
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), "bytes 2-5/10");
  assert.equal(res.headers.get("x-abs-cache"), "HIT");
  assert.equal(await res.text(), "2345");

  // 304 Not Modified on matching ETag
  const req304 = new Request("https://edge.example.com/public/session/s1/track/1", {
    headers: { "if-none-match": '"book-1/track-1"', "user-agent": "AppleCoreMedia/1.0" }
  });
  Object.defineProperty(req304, "cf", { value: { country: "US" } });
  const res304 = await worker.fetch(req304, env, ctx);
  assert.equal(res304.status, 304);
});

test("SESSION_LOCK blocks cross-country and cross-OS replay with 403", async () => {
  installGlobals(async () => new Response("origin", { status: 200 }));
  const env = makeEnv({ SESSION_LOCK: "yes" });
  await env.KV.put("sess:s1", JSON.stringify({
    item: "book-1",
    userId: "u1",
    country: "US",
    playerFamily: "apple-media",
    closed: false,
    tracks: { "1": { key: "book-1/track-1", size: 10, mime: "audio/mpeg" } }
  }));
  await env.CACHE.put("book-1/track-1", Promise.resolve(Buffer.from("0123456789")));

  const ctx = makeCtx();
  const badCountry = new Request("https://edge.example.com/public/session/s1/track/1", {
    headers: { "user-agent": "AppleCoreMedia/1.0" }
  });
  Object.defineProperty(badCountry, "cf", { value: { country: "DE" } });
  assert.equal((await worker.fetch(badCountry, env, ctx)).status, 403);

  const badOs = new Request("https://edge.example.com/public/session/s1/track/1", {
    headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }
  });
  Object.defineProperty(badOs, "cf", { value: { country: "US" } });
  assert.equal((await worker.fetch(badOs, env, ctx)).status, 403);
});

test("MAX_LOGIN_ATTEMPTS rate-limits repeated failed logins with 429", async () => {
  installGlobals(async () => new Response("Unauthorized", { status: 401 }));
  const env = makeEnv({ MAX_LOGIN_ATTEMPTS: "2" });
  const ctx = makeCtx();

  for (let i = 0; i < 2; i++) {
    const r = new Request("https://edge.example.com/login", {
      method: "POST",
      headers: { "cf-connecting-ip": "1.2.3.4" }
    });
    const res = await worker.fetch(r, env, ctx);
    assert.equal(res.status, 401);
    await ctx.flush();
  }

  const blocked = await worker.fetch(new Request("https://edge.example.com/login", {
    method: "POST",
    headers: { "cf-connecting-ip": "1.2.3.4" }
  }), env, ctx);
  assert.equal(blocked.status, 429);

  // IPv6 /64 prefix normalization: 2 failed attempts from ::1 block ::2 in same /64
  for (let i = 0; i < 2; i++) {
    await worker.fetch(new Request("https://edge.example.com/login", {
      method: "POST",
      headers: { "cf-connecting-ip": "2001:db8:1234:5678::1" }
    }), env, ctx);
    await ctx.flush();
  }
  const v6Blocked = await worker.fetch(new Request("https://edge.example.com/login", {
    method: "POST",
    headers: { "cf-connecting-ip": "2001:db8:1234:5678::9999" }
  }), env, ctx);
  assert.equal(v6Blocked.status, 429);
});

test("VERIFY_JWT rejects forged tokens and accepts valid HS256 JWTs", async () => {
  installGlobals(async (req) => {
    const url = typeof req === "string" ? req : req.url;
    if (url.endsWith("/api/me")) {
      return new Response(JSON.stringify({ id: "u1", type: "admin", permissions: { accessAllLibraries: true } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return new Response(JSON.stringify({ libraries: [] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  });
  const secret = "super-secret-abs-key";
  const env = makeEnv({ VERIFY_JWT: "yes", JWT_SECRET: secret });
  const ctx = makeCtx();

  const badRes = await worker.fetch(new Request("https://edge.example.com/__abs-cache/status", {
    headers: { authorization: "Bearer forged.jwt.token" }
  }), env, ctx);
  assert.equal(badRes.status, 401);

  const goodJwt = await signJwt({ userId: "u1", exp: Math.floor(Date.now() / 1000) + 3600 }, secret);
  const goodRes = await worker.fetch(new Request("https://edge.example.com/__abs-cache/status", {
    headers: { authorization: `Bearer ${goodJwt}` }
  }), env, ctx);
  assert.equal(goodRes.status, 200);
});

test("FREE_TIER_GUARD trips circuit breaker when Class A ops reach MAX_CLASS_A_MONTH", async () => {
  const month = new Date().toISOString().slice(0, 7);
  installGlobals(async () => new Response("audio", { status: 200, headers: { "content-length": "5" } }));
  const env = makeEnv({ MAX_CLASS_A_MONTH: "2" });
  await env.KV.put("r2:usage:" + month, JSON.stringify({ month, a: 0, b: 0, bytes: 0, tripped: false }));

  // Trigger a queue batch with 1 track: listAllObjects (1) + CACHE.put (1) = 2 >= MAX_CLASS_A_MONTH
  await worker.queue({
    messages: [{
      body: { sid: "s1", item: "book-1", n: "1", key: "book-1/track-1", size: 5, mime: "audio/mpeg" },
      ack() {},
      retry() {}
    }]
  }, env);

  const state = JSON.parse(await env.KV.get("r2:usage:" + month));
  assert.equal(state.tripped, true);
});

test("STALE-IF-ERROR serves expired edge cache when origin is offline", async () => {
  let originDown = false;
  installGlobals(async () => {
    if (originDown) throw new Error("ECONNREFUSED");
    return new Response(JSON.stringify({ libraries: [{ id: "lib-1" }] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  });

  const env = makeEnv({ JSON_FRESH_S: "0", JSON_SWR_S: "0" });
  const ctx1 = makeCtx();
  const res1 = await worker.fetch(new Request("https://edge.example.com/api/libraries", {
    headers: { authorization: "Bearer valid-tok" }
  }), env, ctx1);
  assert.equal(res1.status, 200);
  await ctx1.flush();

  // Origin goes offline; expired cache entry should be served with STALE-IF-ERROR
  originDown = true;
  await new Promise((r) => setTimeout(r, 10));
  const ctx2 = makeCtx();
  const res2 = await worker.fetch(new Request("https://edge.example.com/api/libraries", {
    headers: { authorization: "Bearer valid-tok" }
  }), env, ctx2);
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get("x-abs-cache"), "STALE-IF-ERROR");
  const body = await res2.json();
  assert.equal(body.libraries[0].id, "lib-1");
});

test("offline progress writes are queued and replayed when origin recovers, while non-progress POSTs fail with 502", async () => {
  let originStatus = 503;
  const replayed = [];
  installGlobals(async (req, opts) => {
    const url = typeof req === "string" ? req : req.url;
    if (originStatus >= 500) return new Response("Unavailable", { status: originStatus });
    const method = typeof req === "string" ? ((opts && opts.method) || "GET") : req.method;
    const body = typeof req === "string" ? ((opts && opts.body) || "") : await req.text();
    replayed.push({ url, method, body });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  const secret = "offline-test-secret";
  const env = makeEnv({ VERIFY_JWT: "yes", JWT_SECRET: secret });
  const ctx = makeCtx();
  const validJwt = await signJwt({ userId: "u1", exp: Math.floor(Date.now() / 1000) + 3600 }, secret);

  // Forged token while origin is down -> NOT queued, passes through 503
  const badSyncRes = await worker.fetch(new Request("https://edge.example.com/api/session/s1/sync", {
    method: "POST",
    headers: { authorization: "Bearer forged.tok.here", "content-type": "application/json" },
    body: JSON.stringify({ currentTime: 999 })
  }), env, ctx);
  assert.equal(badSyncRes.status, 503);
  assert.equal(env.WARM.sent.length, 0);

  // Valid JWT progress sync while origin is down -> queued & 200 OK
  const syncRes = await worker.fetch(new Request("https://edge.example.com/api/session/s1/sync", {
    method: "POST",
    headers: { authorization: `Bearer ${validJwt}`, "content-type": "application/json" },
    body: JSON.stringify({ currentTime: 420 })
  }), env, ctx);
  assert.equal(syncRes.status, 200);
  assert.equal(syncRes.headers.get("x-abs-cache"), "QUEUED-OFFLINE");
  assert.equal(env.WARM.sent.length, 1);
  assert.equal(env.WARM.sent[0].type, "progress");
  assert.equal(env.WARM.sent[0].headers, undefined);
  assert.ok(env.WARM.sent[0].encryptedHeaders && env.WARM.sent[0].encryptedHeaders.ct);
  assert.ok(!JSON.stringify(env.WARM.sent[0]).includes(validJwt));

  // Non-progress POST while origin is down -> NOT queued, passes through 503
  const playRes = await worker.fetch(new Request("https://edge.example.com/api/items/b1/play", {
    method: "POST",
    headers: { authorization: "Bearer tok" }
  }), env, ctx);
  assert.equal(playRes.status, 503);
  assert.equal(env.WARM.sent.length, 1);

  // Queue replay while origin is still down -> retry()
  let retried = 0, acked = 0;
  await worker.queue({
    messages: [{ body: env.WARM.sent[0], ack() { acked++; }, retry() { retried++; } }]
  }, env);
  assert.equal(retried, 1);
  assert.equal(acked, 0);

  // Origin recovers -> ack() and progress body replayed
  originStatus = 200;
  await worker.queue({
    messages: [{ body: env.WARM.sent[0], ack() { acked++; }, retry() { retried++; } }]
  }, env);
  assert.equal(acked, 1);
  assert.equal(replayed.length, 1);
  assert.equal(JSON.parse(replayed[0].body).currentTime, 420);
});

test("RSS feed XML and audio enclosures are cached at edge and in R2", async () => {
  let originHits = 0;
  installGlobals(async (req) => {
    originHits++;
    const url = typeof req === "string" ? req : req.url;
    if (url.endsWith("/feed/my-slug")) {
      return new Response("<rss><channel><title>Book</title></channel></rss>", {
        status: 200,
        headers: { "content-type": "application/rss+xml" }
      });
    }
    return new Response("RSSAUDIO99", {
      status: 200,
      headers: { "content-length": "10", "content-type": "audio/mpeg" }
    });
  });

  const env = makeEnv();
  const ctx = makeCtx();

  // 1. RSS XML miss -> hit
  const rss1 = await worker.fetch(new Request("https://edge.example.com/feed/my-slug"), env, ctx);
  assert.equal(rss1.status, 200);
  await ctx.flush();
  const rss2 = await worker.fetch(new Request("https://edge.example.com/feed/my-slug"), env, ctx);
  assert.equal(rss2.status, 200);
  assert.equal(rss2.headers.get("x-abs-cache"), "HIT");

  // 2. RSS audio miss queues rss-track job, then queue warms R2, then 206 HIT from R2
  const aud1 = await worker.fetch(new Request("https://edge.example.com/feed/my-slug/ch1.mp3"), env, ctx);
  assert.equal(aud1.status, 200);
  await ctx.flush();
  assert.equal(env.WARM.sent.length, 1);
  assert.equal(env.WARM.sent[0].type, "rss-track");

  await worker.queue({
    messages: [{ body: env.WARM.sent[0], ack() {}, retry() {} }]
  }, env);

  const aud2 = await worker.fetch(new Request("https://edge.example.com/feed/my-slug/ch1.mp3", {
    headers: { range: "bytes=0-2" }
  }), env, ctx);
  assert.equal(aud2.status, 206);
  assert.equal(aud2.headers.get("x-abs-cache"), "HIT");
  assert.equal(await aud2.text(), "RSS");
});

test("top-level fetch fails open to origin on unexpected internal error", async () => {
  installGlobals(async () => new Response("origin-ok", { status: 200 }));
  // Pass a malformed env.ORIGIN or force an internal throw? Instead, pass a broken request.url getter?
  // Simpler: pass a custom env where ORIGIN is valid but caches.default.match throws, or test normal fail-open:
  // Trigger an unexpected throw inside handleFetch by making request.headers.get throw on first call
  const env = makeEnv();
  const ctx = makeCtx();
  const origReq = new Request("https://edge.example.com/api/ping");
  let threw = false;
  const proxyReq = new Proxy(origReq, {
    get(target, prop) {
      if (prop === "headers" && !threw) {
        threw = true;
        throw new Error("simulated unexpected worker bug");
      }
      const val = Reflect.get(target, prop);
      return typeof val === "function" ? val.bind(target) : val;
    }
  });
  // Note: request.clone() is called before handleFetch, so let's make clone() return origReq
  proxyReq.clone = () => origReq;
  const res = await worker.fetch(proxyReq, env, ctx);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-abs-cache"), "FAIL-OPEN");
  assert.equal(await res.text(), "origin-ok");
});

test("cached download verifies origin permission (blocks 403) and formats non-ASCII Content-Disposition", async () => {
  installGlobals(async (req, opts) => {
    const url = typeof req === "string" ? req : req.url;
    const hdrs = typeof req === "string" ? new Headers(opts && opts.headers) : req.headers;
    const auth = hdrs.get("authorization") || "";
    if (url.endsWith("/api/me")) {
      return new Response(JSON.stringify({ id: "u1" }), { status: 200 });
    }
    if (url.includes("/api/items/b1/file/ino1/download")) {
      if (auth === "Bearer restricted-tok") {
        return new Response("Forbidden", { status: 403 });
      }
      return new Response("A", { status: 206, headers: { "content-range": "bytes 0-0/10" } });
    }
    return new Response("ok", { status: 200 });
  });

  const env = makeEnv();
  const ctx = makeCtx();
  await env.CACHE.put("b1/track-1", Buffer.from("0123456789"), {
    httpMetadata: { contentType: "audio/mpeg" }
  });
  await env.KV.put("itemmap:b1", JSON.stringify({
    count: 1,
    byIno: { ino1: { key: "b1/track-1", size: 10, mime: "audio/mpeg", filename: "Book — Ch 1 (א).mp3" } },
    byFile: {}
  }));

  // Prime credential validity for restricted-tok via /api/me
  await worker.fetch(new Request("https://edge.example.com/api/me", {
    headers: { authorization: "Bearer restricted-tok" }
  }), env, ctx);
  await ctx.flush();

  // Restricted user gets 403 from origin check and does NOT receive cached R2 file
  const denied = await worker.fetch(new Request("https://edge.example.com/api/items/b1/file/ino1/download", {
    headers: { authorization: "Bearer restricted-tok" }
  }), env, ctx);
  assert.equal(denied.status, 403);

  // Permitted user gets cached R2 file with RFC 5987 Content-Disposition
  await worker.fetch(new Request("https://edge.example.com/api/me", {
    headers: { authorization: "Bearer allowed-tok" }
  }), env, ctx);
  await ctx.flush();

  const ok = await worker.fetch(new Request("https://edge.example.com/api/items/b1/file/ino1/download", {
    headers: { authorization: "Bearer allowed-tok" }
  }), env, ctx);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("x-abs-cache"), "HIT");
  const cd = ok.headers.get("content-disposition") || "";
  assert.ok(cd.includes('filename="Book _ Ch 1 (_).mp3"'));
  assert.ok(cd.includes("filename*=UTF-8''Book%20%E2%80%94%20Ch%201%20%28%D7%90%29.mp3"));
});

test("VERIFY_JWT=yes without JWT_SECRET fails closed with 500", async () => {
  installGlobals(async () => new Response("origin-should-not-run", { status: 200 }));
  const env = makeEnv({ VERIFY_JWT: "yes", JWT_SECRET: "" });
  const ctx = makeCtx();
  const res = await worker.fetch(new Request("https://edge.example.com/api/me"), env, ctx);
  assert.equal(res.status, 500);
});

test("PROBE_LOG is off by default and does not write probe keys to KV", async () => {
  installGlobals(async () => new Response("ok", { status: 200 }));
  const env = makeEnv();
  const ctx = makeCtx();
  await worker.fetch(new Request("https://edge.example.com/api/ping"), env, ctx);
  await ctx.flush();
  const probeKeys = Array.from(env.KV.store.keys()).filter((k) => k.startsWith("p:"));
  assert.equal(probeKeys.length, 0);
});

test("RSS audio miss does not enqueue warm job when origin returns 404", async () => {
  installGlobals(async () => new Response("Not Found", { status: 404 }));
  const env = makeEnv();
  const ctx = makeCtx();
  const res = await worker.fetch(new Request("https://edge.example.com/feed/my-slug/missing.mp3"), env, ctx);
  assert.equal(res.status, 404);
  await ctx.flush();
  assert.equal(env.WARM.sent.length, 0);
});

test("stale R2 object with mismatched size is treated as cache miss", async () => {
  installGlobals(async () => new Response("FRESH_ORIGIN_AUDIO", { status: 200 }));
  const env = makeEnv();
  const ctx = makeCtx();
  await env.CACHE.put("b1/track-1", Buffer.from("SHORT"), {
    httpMetadata: { contentType: "audio/mpeg" }
  });
  await env.KV.put("sess:s1", JSON.stringify({
    item: "b1",
    tracks: { "1": { key: "b1/track-1", size: 18, mime: "audio/mpeg" } },
    trackOrder: ["1"]
  }));

  const res = await worker.fetch(new Request("https://edge.example.com/public/session/s1/track/1"), env, ctx);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-abs-cache"), "MISS");
  assert.equal(await res.text(), "FRESH_ORIGIN_AUDIO");
});

test("compressed IPv6 addresses share /64 login rate-limit bucket and 200 login does not reset counter", async () => {
  let nextStatus = 401;
  installGlobals(async () => new Response("auth", { status: nextStatus }));
  const env = makeEnv({ MAX_LOGIN_ATTEMPTS: "3" });
  const ctx = makeCtx();

  for (const ip of ["2001:db8::1", "2001:0db8:0000:0000::2"]) {
    const r = await worker.fetch(new Request("https://edge.example.com/login", {
      method: "POST",
      headers: { "cf-connecting-ip": ip },
      body: "{}"
    }), env, ctx);
    assert.equal(r.status, 401);
    await ctx.flush();
  }

  // Successful login should NOT reset the failed-attempt counter
  nextStatus = 200;
  const ok = await worker.fetch(new Request("https://edge.example.com/login", {
    method: "POST",
    headers: { "cf-connecting-ip": "2001:db8:0:0::3" },
    body: "{}"
  }), env, ctx);
  assert.equal(ok.status, 200);
  await ctx.flush();

  // Third failed attempt from another address in the same /64 triggers 429 on fourth
  nextStatus = 401;
  const r3 = await worker.fetch(new Request("https://edge.example.com/login", {
    method: "POST",
    headers: { "cf-connecting-ip": "2001:db8::4" },
    body: "{}"
  }), env, ctx);
  assert.equal(r3.status, 401);
  await ctx.flush();

  const blocked = await worker.fetch(new Request("https://edge.example.com/login", {
    method: "POST",
    headers: { "cf-connecting-ip": "2001:db8::5" },
    body: "{}"
  }), env, ctx);
  assert.equal(blocked.status, 429);
});

test("malformed URI on /s/item/:id/:file returns 400 Bad Request", async () => {
  installGlobals(async () => new Response("ok", { status: 200 }));
  const env = makeEnv();
  const ctx = makeCtx();
  const res = await worker.fetch(new Request("https://edge.example.com/s/item/b1/%E0%A4%A"), env, ctx);
  assert.equal(res.status, 400);
});

test("PREWARM_IN_PROGRESS=yes pre-warms active chapter on items-in-progress without storing tokens in KV", async () => {
  const tracks = [
    { index: 1, ino: "ino-1", mimeType: "audio/mpeg", startOffset: 0, duration: 100, metadata: { size: 5, filename: "ch1.mp3" } },
    { index: 2, ino: "ino-2", mimeType: "audio/mpeg", startOffset: 100, duration: 100, metadata: { size: 5, filename: "ch2.mp3" } },
    { index: 3, ino: "ino-3", mimeType: "audio/mpeg", startOffset: 200, duration: 100, metadata: { size: 5, filename: "ch3.mp3" } }
  ];
  installGlobals(async (req, opts) => {
    const url = typeof req === "string" ? req : req.url;
    const hdrs = typeof req === "string" ? new Headers(opts && opts.headers) : req.headers;
    const auth = hdrs.get("authorization") || "";
    assert.ok(auth === "Bearer secret-user-token" || auth === "Bearer secret-user-token-on");
    if (url.endsWith("/api/me/items-in-progress")) {
      return new Response(JSON.stringify({ libraryItems: [{ id: "book-pre-1" }, { id: "book-pre-2" }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (url.includes("/api/items/book-pre-1")) {
      if (url.includes("/file/")) {
        return new Response("AUDIO", { status: 200, headers: { "content-length": "5", "content-type": "audio/mpeg" } });
      }
      return new Response(JSON.stringify({
        id: "book-pre-1",
        userMediaProgress: { currentTime: 150 }, // inside track 2
        media: { tracks }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/api/items/book-pre-2")) {
      return new Response(JSON.stringify({ id: "book-pre-2", media: { tracks: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return new Response("ok", { status: 200 });
  });

  // Off by default: should NOT pre-warm
  const envOff = makeEnv();
  const ctxOff = makeCtx();
  await worker.fetch(new Request("https://edge.example.com/api/me/items-in-progress", {
    headers: { authorization: "Bearer secret-user-token" }
  }), envOff, ctxOff);
  await ctxOff.flush();
  assert.equal(envOff.CACHE.store.size, 0);

  // Enabled with PREWARM_IN_PROGRESS=yes & PREWARM_MAX_BOOKS=1 & WARM_WINDOW_TRACKS=2
  const envOn = makeEnv({ PREWARM_IN_PROGRESS: "yes", PREWARM_MAX_BOOKS: "1", WARM_WINDOW_TRACKS: "2" });
  const ctxOn = makeCtx();
  const res = await worker.fetch(new Request("https://edge.example.com/api/me/items-in-progress", {
    headers: { authorization: "Bearer secret-user-token-on" }
  }), envOn, ctxOn);
  assert.equal(res.status, 200);
  await ctxOn.flush();

  // Only tracks 2 and 3 of book-pre-1 should be warmed (track 1 skipped because currentTime=150 is in track 2)
  assert.equal(envOn.CACHE.store.has("book-pre-1/track-1"), false);
  assert.equal(envOn.CACHE.store.has("book-pre-1/track-2"), true);
  assert.equal(envOn.CACHE.store.has("book-pre-1/track-3"), true);

  // Ensure raw Bearer token is NEVER stored anywhere in KV
  for (const [k, v] of envOn.KV.store.entries()) {
    assert.ok(!String(k).includes("secret-user-token-on") && !String(v).includes("secret-user-token-on"));
  }
});

test("single-file book download requires exact file match and does not fall back to track-1 for PDF/epub/cover", async () => {
  installGlobals(async (req) => {
    const url = typeof req === "string" ? req : req.url;
    if (url.endsWith("/api/me")) {
      return new Response(JSON.stringify({ id: "u1", type: "user" }), { status: 200 });
    }
    if (url.includes("/api/items/b1/file/ino_m4b")) {
      return new Response("A", { status: 206, headers: { "content-range": "bytes 0-0/9" } });
    }
    if (url.includes("/api/items/b1/file/ino_pdf/download")) {
      return new Response("PDF-BYTES", { status: 200, headers: { "content-type": "application/pdf" } });
    }
    if (url.includes("/s/item/b1/supplement.epub")) {
      return new Response("EPUB-BYTES", { status: 200, headers: { "content-type": "application/epub+zip" } });
    }
    return new Response("ok", { status: 200 });
  });

  const env = makeEnv();
  const ctx = makeCtx();
  await env.CACHE.put("b1/track-1", Buffer.from("M4B-AUDIO"), {
    httpMetadata: { contentType: "audio/mp4" }
  });
  await env.KV.put("itemmap:b1", JSON.stringify({
    count: 1,
    byIno: { ino_m4b: { key: "b1/track-1", mime: "audio/mp4", filename: "book.m4b" } },
    byFile: { "book.m4b": { key: "b1/track-1", mime: "audio/mp4", filename: "book.m4b" } }
  }));

  // Requesting the actual m4b file hits R2
  const m4bRes = await worker.fetch(new Request("https://edge.example.com/api/items/b1/file/ino_m4b/download", {
    headers: { authorization: "Bearer tok1" }
  }), env, ctx);
  assert.equal(m4bRes.status, 200);
  assert.equal(m4bRes.headers.get("x-abs-cache"), "HIT");
  assert.equal(await m4bRes.text(), "M4B-AUDIO");

  // Requesting a PDF by ino must NOT return track-1 audio
  const pdfRes = await worker.fetch(new Request("https://edge.example.com/api/items/b1/file/ino_pdf/download", {
    headers: { authorization: "Bearer tok1" }
  }), env, ctx);
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get("x-abs-cache"), "MISS-NO-STORE");
  assert.equal(await pdfRes.text(), "PDF-BYTES");

  // Requesting an epub by filename must NOT return track-1 audio
  const epubRes = await worker.fetch(new Request("https://edge.example.com/s/item/b1/supplement.epub", {
    headers: { authorization: "Bearer tok1" }
  }), env, ctx);
  assert.equal(epubRes.status, 200);
  assert.equal(epubRes.headers.get("x-abs-cache"), "MISS-NO-STORE");
  assert.equal(await epubRes.text(), "EPUB-BYTES");
});

test("VERIFY_JWT=no derives userId from origin /api/me and ignores forged JWT claims", async () => {
  installGlobals(async (req, opts) => {
    const url = typeof req === "string" ? req : req.url;
    const hdrs = typeof req === "string" ? new Headers(opts && opts.headers) : req.headers;
    const auth = hdrs.get("authorization") || "";
    if (url.endsWith("/api/me")) {
      if (auth.includes("tok-a")) {
        return new Response(JSON.stringify({ id: "user-a", type: "user" }), { status: 200 });
      }
      if (auth.includes("tok-b")) {
        return new Response(JSON.stringify({ id: "user-b", type: "user" }), { status: 200 });
      }
      return new Response("Unauthorized", { status: 401 });
    }
    if (url.endsWith("/api/me/items-in-progress")) {
      const who = auth.includes("tok-a") ? "A" : "B";
      return new Response(JSON.stringify({ user: who }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return new Response("ok", { status: 200 });
  });

  const env = makeEnv({ VERIFY_JWT: "no" });
  const ctx = makeCtx();
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  // Both tokens have unverified JWT payload claiming userId: "user-a"
  const tokA = `${b64u({ alg: "HS256" })}.${b64u({ userId: "user-a" })}.tok-a`;
  const tokB = `${b64u({ alg: "HS256" })}.${b64u({ userId: "user-a" })}.tok-b`;
  const forgedBad = `${b64u({ alg: "HS256" })}.${b64u({ userId: "user-a" })}.bad`;

  // Arbitrary 200 on /api/ping must NOT bless forgedBad
  await worker.fetch(new Request("https://edge.example.com/api/ping", {
    headers: { authorization: `Bearer ${forgedBad}` }
  }), env, ctx);
  await ctx.flush();

  const resA = await worker.fetch(new Request("https://edge.example.com/api/me/items-in-progress", {
    headers: { authorization: `Bearer ${tokA}` }
  }), env, ctx);
  await ctx.flush();
  assert.equal((await resA.json()).user, "A");

  // User B with a forged userId="user-a" claim must NOT hit User A's cache
  const resB = await worker.fetch(new Request("https://edge.example.com/api/me/items-in-progress", {
    headers: { authorization: `Bearer ${tokB}` }
  }), env, ctx);
  await ctx.flush();
  assert.equal(resB.headers.get("x-abs-cache"), "MISS");
  assert.equal((await resB.json()).user, "B");

  // Invalid token that origin /api/me rejects must not receive User A's cached data
  const resBad = await worker.fetch(new Request("https://edge.example.com/api/me/items-in-progress", {
    headers: { authorization: `Bearer ${forgedBad}` }
  }), env, ctx);
  assert.notEqual(resBad.headers.get("x-abs-cache"), "HIT");
});

test("covers are isolated per user on restricted libraries and shared for accessAllLibraries users", async () => {
  let coverOriginCalls = 0;
  installGlobals(async (req, opts) => {
    const url = typeof req === "string" ? req : req.url;
    const hdrs = typeof req === "string" ? new Headers(opts && opts.headers) : req.headers;
    const auth = hdrs.get("authorization") || "";
    if (url.endsWith("/api/me")) {
      if (auth === "Bearer restricted-a") {
        return new Response(JSON.stringify({ id: "ra", type: "user", permissions: { accessAllLibraries: false } }), { status: 200 });
      }
      if (auth === "Bearer restricted-b") {
        return new Response(JSON.stringify({ id: "rb", type: "user", permissions: { accessAllLibraries: false } }), { status: 200 });
      }
      if (auth === "Bearer all-c") {
        return new Response(JSON.stringify({ id: "ac", type: "user", permissions: { accessAllLibraries: true, accessExplicitContent: true, accessAllTags: true } }), { status: 200 });
      }
      if (auth === "Bearer all-d") {
        return new Response(JSON.stringify({ id: "ad", type: "admin", permissions: { accessAllLibraries: true, accessExplicitContent: true, accessAllTags: true } }), { status: 200 });
      }
      if (auth === "Bearer no-explicit") {
        return new Response(JSON.stringify({ id: "ne", type: "user", permissions: { accessAllLibraries: true, accessExplicitContent: false, accessAllTags: true } }), { status: 200 });
      }
      if (auth === "Bearer tag-restricted") {
        return new Response(JSON.stringify({ id: "tr", type: "user", permissions: { accessAllLibraries: true, accessExplicitContent: true, accessAllTags: false } }), { status: 200 });
      }
    }
    if (url.endsWith("/api/items/b1/cover")) {
      coverOriginCalls++;
      if (auth === "Bearer restricted-b" || auth === "Bearer no-explicit" || auth === "Bearer tag-restricted") {
        return new Response("Forbidden", { status: 403 });
      }
      return new Response("IMG-" + coverOriginCalls, { status: 200, headers: { "content-type": "image/jpeg" } });
    }
    return new Response("ok", { status: 200 });
  });

  const env = makeEnv();
  const ctx = makeCtx();

  // Restricted user A caches cover under A's key
  const covA = await worker.fetch(new Request("https://edge.example.com/api/items/b1/cover", {
    headers: { authorization: "Bearer restricted-a" }
  }), env, ctx);
  await ctx.flush();
  assert.equal(covA.status, 200);
  assert.equal(covA.headers.get("x-abs-cache"), "MISS");

  // Restricted user B must NOT get A's cached cover; goes to origin and gets 403
  const covB = await worker.fetch(new Request("https://edge.example.com/api/items/b1/cover", {
    headers: { authorization: "Bearer restricted-b" }
  }), env, ctx);
  assert.equal(covB.status, 403);

  // User C (accessAllLibraries: true) caches in shared all-libraries bucket
  const covC = await worker.fetch(new Request("https://edge.example.com/api/items/b1/cover", {
    headers: { authorization: "Bearer all-c" }
  }), env, ctx);
  await ctx.flush();
  assert.equal(covC.status, 200);
  assert.equal(covC.headers.get("x-abs-cache"), "MISS");

  // User D (full access) hits the shared all-libraries cover cache
  const covD = await worker.fetch(new Request("https://edge.example.com/api/items/b1/cover", {
    headers: { authorization: "Bearer all-d" }
  }), env, ctx);
  assert.equal(covD.status, 200);
  assert.equal(covD.headers.get("x-abs-cache"), "HIT");

  // User with accessAllLibraries=true but accessExplicitContent=false must NOT hit shared cover cache
  const covNoExp = await worker.fetch(new Request("https://edge.example.com/api/items/b1/cover", {
    headers: { authorization: "Bearer no-explicit" }
  }), env, ctx);
  assert.equal(covNoExp.status, 403);

  // User with accessAllLibraries=true but accessAllTags=false must NOT hit shared cover cache
  const covNoTag = await worker.fetch(new Request("https://edge.example.com/api/items/b1/cover", {
    headers: { authorization: "Bearer tag-restricted" }
  }), env, ctx);
  assert.equal(covNoTag.status, 403);
});

test("/__abs-cache/status requires admin role (returns 403 for regular users, 200 for admin)", async () => {
  installGlobals(async (req, opts) => {
    const url = typeof req === "string" ? req : req.url;
    const hdrs = typeof req === "string" ? new Headers(opts && opts.headers) : req.headers;
    const auth = hdrs.get("authorization") || "";
    if (url.endsWith("/api/me")) {
      if (auth === "Bearer user-tok") {
        return new Response(JSON.stringify({ id: "u1", type: "user" }), { status: 200 });
      }
      if (auth === "Bearer admin-tok") {
        return new Response(JSON.stringify({ id: "a1", type: "admin" }), { status: 200 });
      }
    }
    return new Response("Unauthorized", { status: 401 });
  });

  const env = makeEnv();
  const ctx = makeCtx();

  const noAuth = await worker.fetch(new Request("https://edge.example.com/__abs-cache/status"), env, ctx);
  assert.equal(noAuth.status, 401);

  const userRes = await worker.fetch(new Request("https://edge.example.com/__abs-cache/status", {
    headers: { authorization: "Bearer user-tok" }
  }), env, ctx);
  assert.equal(userRes.status, 403);

  const adminRes = await worker.fetch(new Request("https://edge.example.com/__abs-cache/status", {
    headers: { authorization: "Bearer admin-tok" }
  }), env, ctx);
  assert.equal(adminRes.status, 200);
  const body = await adminRes.json();
  assert.equal(body.freeTierGuard, "yes");
});

test("x-cached-at is stamped at fetch start so mid-fetch progress writes invalidate stale GET", async () => {
  let version = 1;
  installGlobals(async (req) => {
    const url = typeof req === "string" ? req : req.url;
    if (url.endsWith("/api/me")) {
      return new Response(JSON.stringify({ id: "u1", type: "user" }), { status: 200 });
    }
    if (url.endsWith("/api/me/items-in-progress")) {
      if (version === 1) {
        // Simulate slow origin GET during which a progress PATCH arrives
        await new Promise((r) => setTimeout(r, 40));
        return new Response(JSON.stringify({ version: 1 }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      return new Response(JSON.stringify({ version: 2 }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (url.endsWith("/api/me/progress/b1")) {
      version = 2;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response("ok", { status: 200 });
  });

  const env = makeEnv();
  // Prime /api/me cache so the concurrent test doesn't race on /api/me
  const ctx0 = makeCtx();
  await worker.fetch(new Request("https://edge.example.com/api/me", {
    headers: { authorization: "Bearer u1-tok" }
  }), env, ctx0);
  await ctx0.flush();

  const ctx1 = makeCtx();
  const ctx2 = makeCtx();
  const getPromise = worker.fetch(new Request("https://edge.example.com/api/me/items-in-progress", {
    headers: { authorization: "Bearer u1-tok" }
  }), env, ctx1);

  await new Promise((r) => setTimeout(r, 15));
  const patchRes = await worker.fetch(new Request("https://edge.example.com/api/me/progress/b1", {
    method: "PATCH",
    headers: { authorization: "Bearer u1-tok", "content-type": "application/json" },
    body: JSON.stringify({ currentTime: 100 })
  }), env, ctx2);
  assert.equal(patchRes.status, 200);
  await ctx2.flush();

  const slowGetRes = await getPromise;
  assert.equal((await slowGetRes.json()).version, 1);
  await ctx1.flush();

  // Subsequent GET must NOT serve version 1 from cache because fetch started before PATCH
  const ctx3 = makeCtx();
  const freshRes = await worker.fetch(new Request("https://edge.example.com/api/me/items-in-progress", {
    headers: { authorization: "Bearer u1-tok" }
  }), env, ctx3);
  assert.equal(freshRes.headers.get("x-abs-cache"), "MISS");
  assert.equal((await freshRes.json()).version, 2);
});

test("offline progress queue skips stale entries and falls back to PATCH /api/me/progress on 404 session", async () => {
  let originStatus = 503;
  let originProgress = { lastUpdate: 0, isFinished: false };
  let sessionSyncStatus = 404;
  const replayed = [];
  installGlobals(async (req, opts) => {
    const url = typeof req === "string" ? req : req.url;
    const method = typeof req === "string" ? ((opts && opts.method) || "GET") : req.method;
    if (originStatus >= 500) return new Response("Unavailable", { status: originStatus });
    if (url.endsWith("/api/me/progress/b1") && method === "GET") {
      return new Response(JSON.stringify(originProgress), { status: 200 });
    }
    if (url.endsWith("/api/session/s1/sync") && method === "POST") {
      return new Response("Session not found", { status: sessionSyncStatus });
    }
    const body = typeof req === "string" ? ((opts && opts.body) || "") : await req.text();
    replayed.push({ url, method, body });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  const secret = "offline-enc-secret";
  const env = makeEnv({ VERIFY_JWT: "yes", JWT_SECRET: secret });
  await env.KV.put("sess:s1", JSON.stringify({ item: "b1", userId: "u1", tracks: {} }));
  const jwt = await signJwt({ userId: "u1", exp: Math.floor(Date.now() / 1000) + 3600 }, secret);

  // Without encryption key, worker refuses to store plaintext tokens in queue
  const noKeyEnv = makeEnv({ VERIFY_JWT: "no", JWT_SECRET: "" });
  const noKeyRes = await worker.fetch(new Request("https://edge.example.com/api/me/progress/b1", {
    method: "PATCH",
    headers: { authorization: "Bearer tok", "content-type": "application/json" },
    body: JSON.stringify({ currentTime: 100 })
  }), noKeyEnv, makeCtx());
  assert.equal(noKeyRes.status, 503);
  assert.equal(noKeyEnv.WARM.sent.length, 0);

  // Queue a session sync while origin is down
  const qRes = await worker.fetch(new Request("https://edge.example.com/api/session/s1/sync", {
    method: "POST",
    headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
    body: JSON.stringify({ currentTime: 500, duration: 500 })
  }), env, makeCtx());
  assert.equal(qRes.status, 200);
  assert.equal(env.WARM.sent.length, 1);
  const queuedMsg = env.WARM.sent[0];
  assert.equal(queuedMsg.itemId, "b1");

  // 1) Origin recovers, and another device already updated progress AFTER queuedAt -> skip stale entry
  originStatus = 200;
  originProgress = { lastUpdate: queuedMsg.queuedAt + 5000, isFinished: false };
  let acked = 0;
  await worker.queue({
    messages: [{ body: queuedMsg, ack() { acked++; }, retry() {} }]
  }, env);
  assert.equal(acked, 1);
  assert.equal(replayed.length, 0);

  // 2) If origin has older lastUpdate and session expired (404), fallback PATCH /api/me/progress/b1 runs
  originProgress = { lastUpdate: queuedMsg.queuedAt - 5000, isFinished: false };
  await worker.queue({
    messages: [{ body: queuedMsg, ack() { acked++; }, retry() {} }]
  }, env);
  assert.equal(acked, 2);
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0].method, "PATCH");
  assert.ok(replayed[0].url.endsWith("/api/me/progress/b1"));
});

test("v3 Next.js parity: skips private/no-store SSR HTML and RSC, caches _next/static and isolates _next/image", async () => {
  let ssrCalls = 0;
  let rscCalls = 0;
  let staticCalls = 0;
  installGlobals(async (req, opts) => {
    const url = typeof req === "string" ? req : req.url;
    const hdrs = typeof req === "string" ? new Headers(opts && opts.headers) : req.headers;
    const auth = hdrs.get("authorization") || "";
    if (url.endsWith("/api/me")) {
      if (auth === "Bearer restricted-a") {
        return new Response(JSON.stringify({ id: "ra", type: "user", permissions: { accessAllLibraries: false } }), { status: 200 });
      }
      if (auth === "Bearer restricted-b") {
        return new Response(JSON.stringify({ id: "rb", type: "user", permissions: { accessAllLibraries: false } }), { status: 200 });
      }
      return new Response("Unauthorized", { status: 401 });
    }
    if (url.includes("/audiobookshelf/library/lib1") && url.includes("_rsc=")) {
      rscCalls++;
      return new Response("0:[\"rsc\"]", { status: 200, headers: { "content-type": "text/x-component" } });
    }
    if (url.endsWith("/audiobookshelf/login")) {
      ssrCalls++;
      return new Response("<html>login</html>", {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "private, no-cache, no-store, max-age=0, must-revalidate",
          "set-cookie": "theme=dark; Path=/"
        }
      });
    }
    if (url.endsWith("/audiobookshelf/_next/static/chunks/app.js") || url.endsWith("/audiobookshelf/_nuxt/app.js")) {
      staticCalls++;
      return new Response("console.log('ok')", { status: 200, headers: { "content-type": "application/javascript" } });
    }
    if (url.includes("/audiobookshelf/_next/image")) {
      if (auth === "Bearer restricted-b") return new Response("Forbidden", { status: 403 });
      return new Response("WEBP-DATA", { status: 200, headers: { "content-type": "image/webp" } });
    }
    return new Response("ok", { status: 200 });
  });

  const env = makeEnv();
  const ctx = makeCtx();

  // 1. SSR HTML with Cache-Control: private, no-store + Set-Cookie must NOT be cached
  const ssr1 = await worker.fetch(new Request("https://edge.example.com/audiobookshelf/login", {
    headers: { accept: "text/html" }
  }), env, ctx);
  await ctx.flush();
  assert.equal(ssr1.status, 200);
  assert.equal(ssr1.headers.get("x-abs-cache"), null);
  const ssr2 = await worker.fetch(new Request("https://edge.example.com/audiobookshelf/login", {
    headers: { accept: "text/html" }
  }), env, ctx);
  assert.equal(ssr2.headers.get("x-abs-cache"), null);
  assert.equal(ssrCalls, 2);

  // 2. RSC navigation request must NOT be cached
  await worker.fetch(new Request("https://edge.example.com/audiobookshelf/library/lib1?_rsc=abc", {
    headers: { accept: "text/html", rsc: "1" }
  }), env, ctx);
  await ctx.flush();
  await worker.fetch(new Request("https://edge.example.com/audiobookshelf/library/lib1?_rsc=abc", {
    headers: { accept: "text/html", rsc: "1" }
  }), env, ctx);
  assert.equal(rscCalls, 2);

  // 3. Both /_next/static/* (v3) and /_nuxt/* (v2) assets are cached as shared assets
  const st1 = await worker.fetch(new Request("https://edge.example.com/audiobookshelf/_next/static/chunks/app.js"), env, ctx);
  await ctx.flush();
  assert.equal(st1.headers.get("x-abs-cache"), "MISS");
  const st2 = await worker.fetch(new Request("https://edge.example.com/audiobookshelf/_next/static/chunks/app.js"), env, ctx);
  assert.equal(st2.headers.get("x-abs-cache"), "HIT");
  assert.equal(staticCalls, 1);

  const nuxt1 = await worker.fetch(new Request("https://edge.example.com/audiobookshelf/_nuxt/app.js"), env, ctx);
  await ctx.flush();
  assert.equal(nuxt1.headers.get("x-abs-cache"), "MISS");
  const nuxt2 = await worker.fetch(new Request("https://edge.example.com/audiobookshelf/_nuxt/app.js"), env, ctx);
  assert.equal(nuxt2.headers.get("x-abs-cache"), "HIT");

  // 4. /_next/image isolates restricted users just like /api/items/:id/cover
  const imgA = await worker.fetch(new Request("https://edge.example.com/audiobookshelf/_next/image?url=%2Fapi%2Fitems%2Fb1%2Fcover&w=256&q=75", {
    headers: { authorization: "Bearer restricted-a" }
  }), env, ctx);
  await ctx.flush();
  assert.equal(imgA.status, 200);
  assert.equal(imgA.headers.get("x-abs-cache"), "MISS");

  const imgB = await worker.fetch(new Request("https://edge.example.com/audiobookshelf/_next/image?url=%2Fapi%2Fitems%2Fb1%2Fcover&w=256&q=75", {
    headers: { authorization: "Bearer restricted-b" }
  }), env, ctx);
  assert.equal(imgB.status, 403);
});

test("rewrites same-origin Origin header to ORIGIN so Next.js Server Actions pass CSRF check", async () => {
  const seenOrigins = [];
  installGlobals(async (req, opts) => {
    const hdrs = typeof req === "string" ? new Headers(opts && opts.headers) : req.headers;
    seenOrigins.push(hdrs.get("origin"));
    return new Response("0:{}", { status: 200 });
  });

  const env = makeEnv();
  // Same-origin Server Action POST from proxy domain -> rewritten to ORIGIN
  const okRes = await worker.fetch(new Request("https://edge.example.com/audiobookshelf/library/lib1/series", {
    method: "POST",
    headers: { origin: "https://edge.example.com", "next-action": "abc123" },
    body: "[]"
  }), env, makeCtx());
  assert.equal(okRes.status, 200);
  assert.equal(seenOrigins[0], "https://origin.example.com");

  // Cross-origin POST -> Origin is NOT rewritten (preserves CSRF protection)
  await worker.fetch(new Request("https://edge.example.com/audiobookshelf/library/lib1/series", {
    method: "POST",
    headers: { origin: "https://evil.example.com", "next-action": "abc123" },
    body: "[]"
  }), env, makeCtx());
  assert.equal(seenOrigins[1], "https://evil.example.com");
});
