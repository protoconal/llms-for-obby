const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { createObsidianMock, requireWithMocks } = require("../test-support/obsidian-mock");
const { CHUNK_SIZE } = require("../src/shared/constants");

const live = process.argv.includes("--live");
let trial;
async function mockEmbedding({ url, method, body }) {
  const { input } = JSON.parse(body);
  const local = trial.profile === "serial-local";
  assert.equal(method, "POST");
  assert.equal(url, local ? "http://127.0.0.1/api/embed" : "https://embedding.example/embeddings");
  if (local) {
    await delay(1);
    trial.localQueue = trial.localQueue.then(() => delay(4));
    await trial.localQueue;
  } else {
    await delay(30);
  }
  const embeddings = input.map(text => {
    let seed = 0;
    for (let i = 0; i < text.length; i++) seed = (seed + text.charCodeAt(i)) % 997;
    return Array.from({ length: 384 }, (_, i) => ((seed + i) % 997) / 997);
  });
  const json = local ? { embeddings } : { data: embeddings.map((embedding, index) => ({ index, embedding })) };
  return { status: 200, json };
}
const obsidian = createObsidianMock(live ? { Platform: { isDesktopApp: true } } : { requestUrl: mockEmbedding });
const mocks = { obsidian, "/shared/diagnostics": { ...require("../src/shared/diagnostics"), diagnostic() {} } };
const http = requireWithMocks("src/models/http", mocks);
const { EmbeddingClient } = requireWithMocks("src/models/embeddings", {
  ...mocks, "./http": { ...http, jsonRequest: async (url, method, body, key, options) => {
    trial.requests++;
    trial.peakRequests = Math.max(trial.peakRequests, ++trial.active);
    try {
      assert.ok(trial.peakRequests <= 3);
      trial.sampleHeap();
      return await http.jsonRequest(url, method, body, key,
        live ? { ...options, includeErrorDetails: false, requireNodeTransport: true } : options);
    } finally {
      trial.active--;
      trial.sampleHeap();
    }
  } }
});
const { KnowledgeBase } = requireWithMocks("src/retrieval/knowledge", mocks);
const { LocalStore, releaseLocalStores } = require("../src/retrieval/localstore");

function liveSettings() {
  const { LLM_EMBEDDING_URL: embeddingUrl, LLM_EMBEDDING_MODEL: embeddingModel, LLM_EMBEDDING_KEY: embeddingKey } = process.env;
  if (!embeddingUrl?.trim() || !embeddingModel?.trim() || !embeddingKey?.trim()) {
    throw new Error("Live indexing requires LLM_EMBEDDING_URL, LLM_EMBEDDING_MODEL, and LLM_EMBEDDING_KEY.");
  }
  let url;
  try { url = http.parseBaseUrl(embeddingUrl); }
  catch { throw new Error("LLM_EMBEDDING_URL must be an HTTPS base URL without credentials, a query, or a fragment."); }
  if (url.protocol !== "https:") throw new Error("LLM_EMBEDDING_URL must use HTTPS.");
  return { embeddingUrl: url.origin + url.pathname, embeddingModel, embeddingKey,
    embeddingProvider: "openai", requestTimeoutSeconds: 30 };
}

function scenarios() {
  const short = live ? 12 : 96;
  const long = live ? 12 : 1100;
  return [
    { name: `${short} short notes`, texts: Array.from({ length: short }, (_, i) =>
      `Synthetic note ${i}.\n${"A paragraph of ordinary text. ".repeat(10)}`), chunks: short, requests: short },
    { name: `1 note, ${long} chunks`, texts: [Array.from({ length: long }, (_, i) =>
      `Synthetic chunk ${i}: `.padEnd(CHUNK_SIZE - 1, live ? "ordinary text " : "x") + "\n").join("")],
    chunks: long, requests: live ? 1 : 3 }
  ];
}

async function run(profile, provider, scenario, concurrent) {
  const { texts, chunks, requests } = scenario;
  const files = texts.map((text, index) => ({ path: `note-${index}.md`, extension: "md", stat: { mtime: 1, size: text.length } }));
  const byFile = new Map(files.map((file, index) => [file, texts[index]]));
  const local = profile === "serial-local";
  const settings = { collection: "bench", ...(provider || { embeddingModel: "synthetic",
    embeddingProvider: local ? "ollama" : "openai",
    embeddingUrl: local ? "http://127.0.0.1" : "https://embedding.example" }) };
  let written = "";
  const adapter = { read: async () => '{"collections":{}}', write: async (_, content) => { written = content; } };
  const store = new LocalStore(settings, adapter, "benchmark.json");
  const models = new EmbeddingClient(settings, { discover: async () => null, warn: async () => {} });
  const kb = new KnowledgeBase({ getMarkdownFiles: () => files, cachedRead: async file => byFile.get(file) },
    models, store, null, { embeddingPrivacy: settings });
  global.gc?.();
  const heapBefore = process.memoryUsage().heapUsed;
  let heapHigh = heapBefore;
  trial = { profile, requests: 0, active: 0, peakRequests: 0, localQueue: Promise.resolve(),
    sampleHeap: () => { heapHigh = Math.max(heapHigh, process.memoryUsage().heapUsed); } };
  const start = performance.now();
  try {
    if (concurrent && files.length > 1) {
      // Only the one-batch notes fan out; a large note already uses the request budget on its own.
      assert.equal(chunks, files.length);
      const controller = new AbortController();
      let next = 0;
      async function indexNotes() {
        try {
          while (!controller.signal.aborted && next < files.length) {
            assert.equal(await kb.indexFile(files[next++], [], undefined, controller.signal), true);
          }
        } catch (error) {
          controller.abort(error);
        }
      }
      await Promise.all([indexNotes(), indexNotes(), indexNotes()]);
      if (controller.signal.aborted) throw controller.signal.reason;
      await store.flush();
    } else {
      assert.equal(await kb.index(), files.length);
    }
    const ms = performance.now() - start;
    trial.sampleHeap();
    if (live) assert.ok(trial.requests >= requests, "Live run made fewer embedding requests than expected");
    else assert.equal(trial.requests, requests);
    assert.equal(trial.active, 0);
    const stored = JSON.parse(written).collections.bench;
    assert.equal(Object.keys(stored.chunks).length, chunks);
    assert.ok(stored.dimensions > 0);
    // Providers need not return byte-identical floats for the same text across requests.
    const contents = live ? Object.fromEntries(Object.entries(stored.chunks).map(([id, { path, text }]) =>
      [id, { path, text }])) : stored.chunks;
    return { ms, result: { dimensions: stored.dimensions, contents }, requests: trial.requests,
      peak: trial.peakRequests, heapMiB: (heapHigh - heapBefore) / 1048576 };
  } finally {
    releaseLocalStores();
  }
}

const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
async function main() {
  const provider = live ? liveSettings() : null;
  const rows = [];
  for (const profile of live ? ["live"] : ["serial-local", "latency-remote"]) {
    for (const scenario of scenarios()) {
      const runs = [[], []];
      for (let round = 0; round < (live ? 3 : 4); round++) {
        const pair = [];
        for (const mode of round % 2 ? [1, 0] : [0, 1]) pair[mode] = await run(profile, provider, scenario, mode === 1);
        assert.deepEqual(pair[0].result, pair[1].result);
        if (live || round > 0) pair.forEach(({ ms, requests, peak, heapMiB }, mode) =>
          runs[mode].push({ ms, requests, peak, heapMiB }));
      }
      const [baseline, prototype] = runs.map(run => median(run.map(sample => sample.ms)));
      const report = (mode, field) => median(runs[mode].map(sample => sample[field]));
      rows.push({ profile, workload: scenario.name, "baseline ms": Math.round(baseline), "prototype ms": Math.round(prototype),
        "time saved": `${Math.round(100 * (baseline - prototype) / baseline)}%`,
        requests: `${report(0, "requests")} -> ${report(1, "requests")}`,
        "peak in flight": `${report(0, "peak")} -> ${report(1, "peak")}`,
        "sampled heap MiB": `${report(0, "heapMiB").toFixed(1)} -> ${report(1, "heapMiB").toFixed(1)}` });
    }
  }
  console.table(rows);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
