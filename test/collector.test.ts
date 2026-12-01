import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import type { PathLike, StatsFs } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";

type CollectorConfig = { name: string; listenAddress: unknown; allowedAddress: unknown; port: number; drives?: unknown; mounts?: unknown };
const collectorFile = fileURLToPath(new URL("../collectors/windows-machine.cjs", import.meta.url));
const { createMetricsServer, validateConfig, sample } = createRequire(import.meta.url)(collectorFile) as {
 createMetricsServer(options: { allowedAddress: string; getSnapshot: () => unknown }): Server;
 validateConfig(config: CollectorConfig, platform: "win32" | "linux"): unknown;
 sample(config: unknown, previous: { idle: number; total: number }): Promise<{ snapshot: { version: number; memory: unknown; disks: unknown } }>;
};

const config = { name: "Acme", listenAddress: "100.64.0.0", allowedAddress: "100.127.255.255", port: 0 };
const previous = { idle: 0, total: 0 };
const stats = (blocks: number, bavail: number): StatsFs => ({ type: 0, bsize: 4096, blocks, bfree: bavail, bavail, files: 0, ffree: 0 });

test("collector CLI rejects an address outside the tailnet range before binding", async (t) => {
 const directory = await fs.mkdtemp(join(os.tmpdir(), "machine-collector-"));
 t.after(() => fs.rm(directory, { recursive: true, force: true }));
 const configFile = join(directory, "config.json");
 await fs.writeFile(configFile, JSON.stringify({ ...config, listenAddress: "100.63.255.255", drives: ["C:"] }));
 const result = spawnSync(process.execPath, [collectorFile, configFile], { encoding: "utf8", timeout: 5000 });
 assert.equal(result.status, 1);
 assert.match(result.stderr, /Tailnet IPv4 addresses are required/);
});

test("collector validates both endpoints as canonical IPv4 addresses in 100.64.0.0/10", () => {
 assert.doesNotThrow(() => validateConfig(config, "linux"));
 for (const address of ["100.63.255.255", "100.128.0.0", "100.64.256.1", "100.064.0.1", "100.64.0.1\n", ["100.64.0.1"]]) {
  assert.throws(() => validateConfig({ ...config, listenAddress: address }, "linux"), /Tailnet IPv4/);
  assert.throws(() => validateConfig({ ...config, allowedAddress: address }, "linux"), /Tailnet IPv4/);
 }
});

test("Linux collector samples exact mount paths and reports MemAvailable in bytes", async (t) => {
 const filesystems = new Map<string, StatsFs & { frsize?: number }>([
  ["/", stats(2000, 500)],
  ["/mnt/Data", { ...stats(4000, 1000), bsize: 65_536, frsize: 4096 }],
  ["/mnt/data", stats(8000, 2000)],
 ]);
 t.mock.method(fs, "statfs", async (path: PathLike) => {
  const result = filesystems.get(String(path));
  assert.ok(result, `Unexpected statfs path: ${path}`);
  return result;
 });
 t.mock.method(fs, "readFile", async (path: PathLike) => {
  assert.equal(path, "/proc/meminfo");
  return "MemTotal:  524288 kB\nMemFree:     4096 kB\nMemAvailable: 262144 kB\n";
 });
 t.mock.method(os, "totalmem", () => 536_870_912);
 t.mock.method(os, "freemem", () => 4_194_304);

 const { snapshot } = await sample(validateConfig({ ...config, mounts: ["/", "/mnt/Data", "/mnt/data"] }, "linux"), previous);
 assert.equal(snapshot.version, 1);
 assert.deepEqual(snapshot.memory, { totalBytes: 536_870_912, availableBytes: 268_435_456 });
 assert.deepEqual(snapshot.disks, [
  { drive: "/", totalBytes: 8_192_000, freeBytes: 2_048_000 },
  { drive: "/mnt/Data", totalBytes: 16_384_000, freeBytes: 4_096_000 },
  { drive: "/mnt/data", totalBytes: 32_768_000, freeBytes: 8_192_000 },
 ]);
});

test("Linux collector samples root when mounts is omitted", async (t) => {
 t.mock.method(fs, "statfs", async (path: PathLike) => {
  assert.equal(path, "/");
  return stats(2000, 500);
 });
 t.mock.method(fs, "readFile", async () => "MemAvailable: 262144 kB\n");
 const { snapshot } = await sample(validateConfig(config, "linux"), previous);
 assert.deepEqual(snapshot.disks, [{ drive: "/", totalBytes: 8_192_000, freeBytes: 2_048_000 }]);
});

test("Linux collector rejects invalid mount config and Windows drive letters", () => {
 for (const mounts of [null, "/", [""], ["mnt/data"], ["C:"], [1], ["/mnt/\0data"]]) {
  assert.throws(() => validateConfig({ ...config, mounts }, "linux"), /mounts/i);
 }
 assert.throws(() => validateConfig({ ...config, drives: ["C:"], mounts: ["/"] }, "linux"), /drives/i);
});

test("Linux collector rejects a sample when MemAvailable is missing", async (t) => {
 t.mock.method(fs, "statfs", async () => stats(2000, 500));
 t.mock.method(fs, "readFile", async () => "MemFree: 4096 kB\n");
 await assert.rejects(sample(validateConfig(config, "linux"), previous), /MemAvailable/);
});

test("Windows collector accepts legacy drive config and samples physical free memory", async (t) => {
 t.mock.method(fs, "statfs", async (path: PathLike) => {
  assert.equal(path, "C:\\");
  return stats(2000, 500);
 });
 t.mock.method(os, "totalmem", () => 536_870_912);
 t.mock.method(os, "freemem", () => 4_194_304);
 const { snapshot } = await sample(validateConfig({ ...config, drives: ["C:"] }, "win32"), previous);
 assert.equal(snapshot.version, 1);
 assert.deepEqual(snapshot.memory, { totalBytes: 536_870_912, availableBytes: 4_194_304 });
 assert.deepEqual(snapshot.disks, [{ drive: "C:", totalBytes: 8_192_000, freeBytes: 2_048_000 }]);
});

test("collector permits only its designated tailnet peer and read-only metrics route", async (t) => {
 const server = createMetricsServer({ allowedAddress: "127.0.0.1", getSnapshot: () => ({ sampledAt: Date.now(), cpuPercent: 15 }) });
 await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
 t.after(() => server.close());
 const address = server.address() as { port: number };
 const url = `http://127.0.0.1:${address.port}`;
 const response = await fetch(url + "/metrics");
 assert.equal(response.status, 200);
 assert.equal((await response.json() as { cpuPercent: number }).cpuPercent, 15);
 assert.equal((await fetch(url + "/metrics", { method: "POST" })).status, 405);
 assert.equal((await fetch(url + "/other")).status, 404);
 const blocked = createMetricsServer({ allowedAddress: "100.70.40.10", getSnapshot: () => ({ sampledAt: Date.now() }) });
 await new Promise<void>(resolve => blocked.listen(0, "127.0.0.1", resolve));
 t.after(() => blocked.close());
 assert.equal((await fetch(`http://127.0.0.1:${(blocked.address() as { port: number }).port}/metrics`)).status, 403);
});

test("collector never serves an old cached sample as current", async (t) => {
 const server = createMetricsServer({ allowedAddress: "127.0.0.1", getSnapshot: () => ({ sampledAt: Date.now() - 30_000 }) });
 await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
 t.after(() => server.close());
 const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/metrics`);
 assert.equal(response.status, 503);
});
