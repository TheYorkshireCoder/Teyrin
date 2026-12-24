import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { memoryUsage, version } from "node:process";

const TARGET_MODULES = [
  ["@teyrin/contracts", "../packages/contracts/dist/index.js"],
  ["@teyrin/context-engine", "../packages/context-engine/dist/index.js"],
  ["@teyrin/chat-runtime", "../packages/chat-runtime/dist/index.js"],
  ["@teyrin/memory", "../packages/memory/dist/index.js"],
  ["@teyrin/model-fabric", "../packages/model-fabric/dist/index.js"],
  ["@teyrin/office-writer", "../packages/office-writer/dist/index.js"],
  ["@teyrin/release-fabric", "../packages/release-fabric/dist/index.js"],
  ["@teyrin/task-runtime", "../packages/task-runtime/dist/index.js"],
];

const loopDelay = monitorEventLoopDelay({ resolution: 10 });
loopDelay.enable();

const startMemory = memoryUsage();
const totalStart = performance.now();
const modules = [];

for (const [pkg, specifier] of TARGET_MODULES) {
  const beforeMem = memoryUsage();
  const t0 = performance.now();
  await import(specifier);
  const loadMs = performance.now() - t0;
  const afterMem = memoryUsage();
  modules.push({
    package: pkg,
    loadMs: Number(loadMs.toFixed(2)),
    heapDeltaMb: Number(
      ((afterMem.heapUsed - beforeMem.heapUsed) / (1024 * 1024)).toFixed(2),
    ),
    rssDeltaMb: Number(
      ((afterMem.rss - beforeMem.rss) / (1024 * 1024)).toFixed(2),
    ),
  });
}

await new Promise((resolve) => setTimeout(resolve, 100));
const totalLoadMs = performance.now() - totalStart;
const endMemory = memoryUsage();
loopDelay.disable();

const report = {
  recordedAt: new Date().toISOString(),
  nodeVersion: version,
  totalLoadMs: Number(totalLoadMs.toFixed(2)),
  heapStartMb: Number((startMemory.heapUsed / (1024 * 1024)).toFixed(2)),
  heapEndMb: Number((endMemory.heapUsed / (1024 * 1024)).toFixed(2)),
  rssStartMb: Number((startMemory.rss / (1024 * 1024)).toFixed(2)),
  rssEndMb: Number((endMemory.rss / (1024 * 1024)).toFixed(2)),
  eventLoopLagP50Ms: Number((loopDelay.percentile(50) / 1e6).toFixed(2)),
  eventLoopLagP99Ms: Number((loopDelay.percentile(99) / 1e6).toFixed(2)),
  modules,
};

console.log(JSON.stringify(report, null, 2));
