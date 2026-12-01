import assert from "node:assert/strict";
import { test } from "node:test";
import { RemoteMachineMonitor, parseRemoteMachine } from "../src/remote-machine.ts";
import { renderRemoteMachineKey } from "../src/render.ts";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function pendingResponse() {
 let resolve!: (value: Response) => void;
 const promise = new Promise<Response>(done => { resolve = done; });
 return { promise, resolve };
}
const data = () => ({ version: 1, name: "Vega", sampledAt: Date.now(), cpuPercent: 15, cpuCount: 12,
 memory: { totalBytes: 16e9, availableBytes: 1e9 }, disks: [
  { drive: "C:", totalBytes: 800e9, freeBytes: 120e9 },
  { drive: "D:", totalBytes: 1000e9, freeBytes: 600e9 },
 ] });

const linuxData = () => ({
 ...data(), name: "Atlas", cpuPercent: 42, disks: [
  { drive: "/mnt/Data", totalBytes: 1000e9, freeBytes: 600e9 },
  { drive: "/", totalBytes: 800e9, freeBytes: 120e9 },
 ],
});

const config = {
 defaultHost: "windows",
 hosts: {
  windows: { name: "Vega", endpoint: "http://windows.example/metrics" },
  linux: { name: "Atlas", endpoint: "http://linux.example/metrics" },
 },
};

test("remote CPU, RAM, and each Windows drive keep their own readings", () => {
 const sample = parseRemoteMachine(data());
 const status = { ok: true, name: "Vega", sample };
 const summary = renderRemoteMachineKey(status, "summary", "C:");
 assert.ok(summary.includes("VEGA") && summary.includes(">15<") && summary.includes(">94<") && summary.includes(">85<"));
 const disk = renderRemoteMachineKey(status, "disk", "D:");
 assert.ok(disk.includes("VEGA D:") && disk.includes(">600<") && disk.includes("40% used"));
 assert.match(renderRemoteMachineKey({ ...status, sample: { ...sample, disks: sample.disks.slice().reverse() } }, "disk", ""), /VEGA C:.*>120</);
 const offline = renderRemoteMachineKey({ ...status, ok: false }, "summary", "C:");
 assert.ok(offline.includes("Offline") && !offline.includes(">15<"));
 assert.throws(() => parseRemoteMachine({ ...data(), cpuPercent: "15" }));
});

test("Linux disk identifiers preserve case and prefer the root mount when no path is set", () => {
 const sample = parseRemoteMachine(linuxData());
 const status = { ok: true, name: "Atlas", sample };
 assert.deepEqual(sample.disks.map(disk => disk.drive), ["/mnt/Data", "/"]);
 const disk = renderRemoteMachineKey(status, "disk", "/mnt/Data");
 assert.match(disk, />ATLAS \/mnt\/Data</);
 assert.match(disk, />600</);
 assert.match(renderRemoteMachineKey(status, "disk", "/mnt/data"), /unavailable/);
 assert.match(renderRemoteMachineKey(status, "disk", ""), />120</);
 assert.match(renderRemoteMachineKey({ ...status, sample: { ...sample, disks: sample.disks.slice(0, 1) } }, "disk", ""), />600</);
 const summary = renderRemoteMachineKey(status, "summary", "/mnt/Data");
 assert.match(summary, />DISK</);
 assert.match(summary, />40</);
 assert.match(renderRemoteMachineKey({ ...status, sample: { ...sample, disks: [] } }, "summary"), />DISK</);
 const spaced = { ...sample.disks[0]!, drive: "/mnt/Data " };
 const spacedStatus = { ...status, sample: parseRemoteMachine({ ...sample, disks: [spaced] }) };
 assert.match(renderRemoteMachineKey(spacedStatus, "disk", "/mnt/Data "), />600</);
 assert.match(renderRemoteMachineKey(spacedStatus, "disk", "/mnt/Data"), /unavailable/);
 for (const drive of ["mnt/Data", "/mnt/\0Data", "c:"]) {
  assert.throws(() => parseRemoteMachine({ ...sample, disks: [{ ...sample.disks[0], drive }] }), /Invalid machine metrics/);
 }
});

test("an accepted sample expires while its host is waiting for new metrics", async t => {
 t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
 let first = true;
 const pending = pendingResponse();
 const monitor = new RemoteMachineMonitor({
  readConfig: async () => config,
  request: async () => {
   if (!first) return pending.promise;
   first = false;
   return Response.json({ ...data(), sampledAt: Date.now() - 19_000 });
  },
 });
 t.after(() => monitor.stop());
 monitor.setWanted([""]);
 monitor.start();
 await flush();
 assert.equal(monitor.snapshot().ok, true);
 t.mock.timers.tick(5000);
 await flush();
 assert.equal(monitor.snapshot().ok, false);
 assert.equal(monitor.snapshot().detail, "Machine sample is stale");
 pending.resolve(Response.json(data()));
 await flush();
 assert.equal(monitor.snapshot().ok, true);
});

test("remote monitor reads while wanted and marks stale or disconnected readings offline", async (t) => {
 t.mock.timers.enable({ apis: ["setTimeout"] });
 let calls = 0;
 let stale = false;
 let offline = false;
 const monitor = new RemoteMachineMonitor({
  readConfig: async () => config.hosts.windows,
  request: async () => { calls++; if (offline) throw new Error("unreachable"); return Response.json({ ...data(), sampledAt: stale ? Date.now() - 30_000 : Date.now() }); },
 });
 t.after(() => monitor.stop());
 monitor.start();
 assert.equal(calls, 0);
 monitor.setWanted([""]);
 await flush();
 assert.equal(monitor.snapshot().ok, true);
 assert.equal(monitor.snapshot().sample?.disks[1]?.drive, "D:");
 stale = true;
 t.mock.timers.tick(5000);
 await flush();
 assert.equal(monitor.snapshot().ok, false);
 offline = true;
 t.mock.timers.tick(5000);
 await flush();
 assert.equal(monitor.snapshot().ok, false);
 assert.equal(monitor.snapshot().detail, "unreachable");
 monitor.setWanted([]);
 const before = calls;
 t.mock.timers.tick(20_000);
 assert.equal(calls, before);
});

test("one config read polls both active hosts concurrently and coalesces the default alias", async t => {
 t.mock.timers.enable({ apis: ["setTimeout"] });
 let reads = 0;
 const requested: string[] = [];
 const { promise, resolve } = pendingResponse();
 const monitor = new RemoteMachineMonitor({
  readConfig: async () => { reads++; return config; },
  request: async url => {
   requested.push(String(url));
   return url === config.hosts.windows.endpoint ? promise : Response.json(linuxData());
  },
 });
 t.after(() => monitor.stop());
 monitor.setWanted(["", "windows", "linux", "unknown"]);
 monitor.start();
 await flush();
 assert.equal(reads, 1);
 assert.deepEqual(requested, [config.hosts.windows.endpoint, config.hosts.linux.endpoint]);
 assert.equal(monitor.snapshot("linux").sample?.cpuPercent, 42);
 assert.equal(monitor.snapshot("unknown").ok, false);
 resolve(new Response(null, { status: 503 }));
 await flush();
 assert.equal(monitor.snapshot().detail, "Machine endpoint returned 503");
 assert.deepEqual(monitor.snapshot("windows"), monitor.snapshot());
 assert.equal(monitor.snapshot("linux").ok, true);
});

test("inspector lists configured IDs and names while a malformed host stays offline", async t => {
 const requested: string[] = [];
 const unknown = "http://unknown.example/metrics";
 const monitor = new RemoteMachineMonitor({
  readConfig: async () => ({
   ...config, hosts: { ...config.hosts, broken: { name: "Broken", endpoint: "missing scheme" } },
  }),
  request: async url => {
   requested.push(String(url));
   return Response.json(linuxData());
  },
 });
 t.after(() => monitor.stop());
 assert.deepEqual(await monitor.listHosts(), [{ id: "windows", name: "Vega" }, { id: "linux", name: "Atlas" }]);
 monitor.setWanted(["broken", "linux", unknown]);
 monitor.start();
 await flush();
 assert.deepEqual(requested, [config.hosts.linux.endpoint]);
 assert.equal(monitor.snapshot("broken").ok, false);
 assert.equal(monitor.snapshot("linux").ok, true);
 assert.equal(monitor.snapshot("windows").ok, false);
 assert.equal(monitor.snapshot(unknown).ok, false);
});

test("config changes replace the default sample and discard late results for a prior endpoint", async t => {
 t.mock.timers.enable({ apis: ["setTimeout"] });
 const pending = pendingResponse();
 const replacement = pendingResponse();
 const newEndpoint = "http://new-linux.example/metrics";
 const requested: string[] = [];
 let current = config;
 const monitor = new RemoteMachineMonitor({
  readConfig: async () => current,
  request: async url => {
   requested.push(String(url));
   if (url === newEndpoint) return replacement.promise;
   if (url === config.hosts.windows.endpoint) return Response.json(data());
   return pending.promise;
  },
 });
 t.after(() => monitor.stop());
 monitor.setWanted(["", "linux"]);
 monitor.start();
 await flush();
 assert.equal(monitor.snapshot().sample?.name, "Vega");

 current = { defaultHost: "linux", hosts: { ...config.hosts, linux: { ...config.hosts.linux, endpoint: newEndpoint } } };
 t.mock.timers.tick(5000);
 await flush();
 assert.deepEqual(requested, [config.hosts.windows.endpoint, config.hosts.linux.endpoint, newEndpoint]);
 assert.equal(monitor.snapshot().name, "Atlas");
 assert.equal(monitor.snapshot().sample, undefined);
 pending.resolve(Response.json({ ...linuxData(), cpuPercent: 99 }));
 await flush();
 assert.equal(monitor.snapshot("linux").sample, undefined);
 replacement.resolve(Response.json(linuxData()));
 await flush();
 assert.equal(monitor.snapshot().sample?.cpuPercent, 42);
 assert.deepEqual(monitor.snapshot(), monitor.snapshot("linux"));
});
