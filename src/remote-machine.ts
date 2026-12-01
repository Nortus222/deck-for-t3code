/** Polls the tailnet collectors selected by visible Remote Machine keys. */
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface RemoteMachineData {
 version: 1;
 name: string;
 sampledAt: number;
 cpuPercent: number;
 cpuCount: number;
 memory: { totalBytes: number; availableBytes: number };
 disks: { drive: string; totalBytes: number; freeBytes: number }[];
}
export interface RemoteMachineStatus { ok: boolean; name: string; sample?: RemoteMachineData; detail?: string }
interface RemoteMachineConfig { name: string; endpoint: string }
interface HostConfig { defaultHost?: string; hosts: Map<string, RemoteMachineConfig> }
interface HostState {
 endpoint: string;
 status: RemoteMachineStatus;
 request?: AbortController;
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const capacity = (total: unknown, free: unknown): boolean => finite(total) && total > 0 && finite(free) && free >= 0 && free <= total;
const diskId = (drive: unknown): boolean => typeof drive === "string"
 && (/^[A-Z]:$/.test(drive) || (drive.startsWith("/") && !drive.includes("\0")));

/** Validate the collector's wire format before its numbers reach a key. */
export function parseRemoteMachine(value: unknown): RemoteMachineData {
 const v = value as Partial<RemoteMachineData> | null;
 if (!v || v.version !== 1 || typeof v.name !== "string" || !finite(v.sampledAt) || !finite(v.cpuPercent) || v.cpuPercent < 0 || v.cpuPercent > 100 || !finite(v.cpuCount) || v.cpuCount < 1 || !v.memory || !capacity(v.memory.totalBytes, v.memory.availableBytes) || !Array.isArray(v.disks) || !v.disks.every(d => d && diskId(d.drive) && capacity(d.totalBytes, d.freeBytes))) throw new Error("Invalid machine metrics");
 return v as RemoteMachineData;
}

async function readConfig(): Promise<unknown> {
 return JSON.parse(await readFile(join(homedir(), "Library", "Application Support", "io.github.hsalazr.deck-for-t3code", "machine-remote.json"), "utf8"));
}

function record(value: unknown): Record<string, unknown> | undefined {
 return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parseHost(value: unknown): RemoteMachineConfig | undefined {
 const host = record(value);
 if (typeof host?.name !== "string" || !host.name.trim() || typeof host.endpoint !== "string") return;
 const url = URL.parse(host.endpoint);
 if (url?.protocol === "http:" || url?.protocol === "https:") return { name: host.name, endpoint: host.endpoint };
}

function parseConfig(value: unknown): HostConfig {
 const config = record(value);
 if (config && Object.hasOwn(config, "hosts")) {
  const entries = record(config.hosts);
  if (!entries) throw new Error("Invalid remote machine hosts");
  const hosts = new Map<string, RemoteMachineConfig>();
  for (const [id, value] of Object.entries(entries)) {
   const host = parseHost(value);
   if (id && host) hosts.set(id, host);
  }
  return { defaultHost: typeof config.defaultHost === "string" ? config.defaultHost : undefined, hosts };
 }
 const host = parseHost(config);
 if (!host) throw new Error("Invalid remote machine configuration");
 return { defaultHost: "", hosts: new Map([["", host]]) };
}

const loading = (name: string): RemoteMachineStatus => ({ ok: false, name, detail: "Loading…" });
const stale = (sample: RemoteMachineData): boolean => Date.now() - sample.sampledAt > 20_000;
const STALE_DETAIL = "Machine sample is stale";

export class RemoteMachineMonitor extends EventEmitter<{ change: []; log: [string] }> {
 readonly #readConfig: () => Promise<unknown>;
 readonly #request: typeof fetch;
 readonly #hosts = new Map<string, HostState>();
 readonly #refreshSelectors = new Set<string>();
 #catalog: HostConfig | undefined;
 #configError: string | undefined;
 #wanted = new Set<string>();
 #timer: NodeJS.Timeout | undefined;
 #running = false;
 #reading = false;
 #refreshAll = false;

 constructor(options: { readConfig?: () => Promise<unknown>; request?: typeof fetch } = {}) {
  super();
  this.#readConfig = options.readConfig ?? readConfig;
  this.#request = options.request ?? fetch;
 }

 snapshot(selector = ""): RemoteMachineStatus {
  const id = selector || this.#catalog?.defaultHost;
  const name = selector || "Remote";
  if (id !== undefined) {
   const host = this.#catalog?.hosts.get(id);
   if (host) {
    const status = this.#hosts.get(id)?.status ?? loading(host.name);
    return status.ok && status.sample && stale(status.sample) ? { ...status, ok: false, detail: STALE_DETAIL } : status;
   }
  }
  if (this.#catalog || this.#configError) return { ok: false, name, detail: this.#configError ?? "Host not configured" };
  return loading(name);
 }

 async listHosts(): Promise<{ id: string; name: string }[]> {
  try {
   const { hosts } = parseConfig(await this.#readConfig());
   return [...hosts].filter(([id]) => id !== "").map(([id, host]) => ({ id, name: host.name }));
  } catch {
   return [];
  }
 }

 start(): void {
  if (this.#running) return;
  this.#running = true;
  this.#poll();
 }

 stop(): void {
  this.#running = false;
  clearTimeout(this.#timer);
  this.#refreshSelectors.clear();
  this.#discardInactive();
 }

 setWanted(selectors: Iterable<string>): void {
  const wanted = new Set(selectors);
  if (wanted.size === this.#wanted.size && [...wanted].every(selector => this.#wanted.has(selector))) return;
  const wasIdle = this.#wanted.size === 0;
  this.#wanted = wanted;
  if (wanted.size === 0) {
   clearTimeout(this.#timer);
   this.#refreshSelectors.clear();
   this.#discardInactive();
  } else if (wasIdle) {
   this.#poll();
  } else {
   void this.#reconcile();
  }
 }

 refresh(selector = ""): void {
  if (!this.#running || !this.#wanted.has(selector)) return;
  this.#refreshSelectors.add(selector);
  void this.#reconcile();
 }

 #poll(): void {
  if (!this.#running || !this.#wanted.size) return;
  this.#refreshAll = true;
  void this.#reconcile();
  this.#timer = setTimeout(() => this.#poll(), 5000);
 }

 #discardInactive(active?: ReadonlyMap<string, RemoteMachineConfig>): void {
  for (const [id, state] of this.#hosts) {
   if (active?.has(id)) continue;
   this.#hosts.delete(id);
   state.request?.abort();
  }
 }

 async #reconcile(): Promise<void> {
  if (!this.#running || !this.#wanted.size || this.#reading) return;
  this.#reading = true;
  let catalog: HostConfig | undefined;
  let error: string | undefined;
  try {
   catalog = parseConfig(await this.#readConfig());
  } catch (cause) {
   error = (cause as Error).message;
  } finally {
   this.#reading = false;
  }
  if (!this.#running || !this.#wanted.size) return;
  this.#catalog = catalog;
  if (error && error !== this.#configError) this.emit("log", `remote machine: ${error}`);
  this.#configError = error;
  const active = new Map<string, RemoteMachineConfig>();
  const refreshing = new Set<string>();
  for (const selector of this.#wanted) {
   const id = selector || catalog?.defaultHost;
   if (id === undefined) continue;
   const host = catalog?.hosts.get(id);
   if (!host) continue;
   active.set(id, host);
   if (this.#refreshAll || this.#refreshSelectors.has(selector)) refreshing.add(id);
  }
  this.#refreshAll = false;
  this.#refreshSelectors.clear();
  this.#discardInactive(active);
  for (const [id, host] of active) {
   let state = this.#hosts.get(id);
   if (state?.endpoint !== host.endpoint) {
    state?.request?.abort();
    state = { endpoint: host.endpoint, status: loading(host.name) };
    this.#hosts.set(id, state);
    refreshing.add(id);
   } else if (state.status.name !== host.name) {
    state.status = { ...state.status, name: host.name };
   }
   if (refreshing.has(id) && !state.request) void this.#fetchHost(id, state);
  }
  this.emit("change");
 }

 async #fetchHost(id: string, state: HostState): Promise<void> {
  const request = new AbortController();
  state.request = request;
  try {
   const signal = AbortSignal.any([request.signal, AbortSignal.timeout(2500)]);
   const response = await this.#request(state.endpoint, { redirect: "error", signal });
   if (!response.ok) { await response.body?.cancel(); throw new Error(`Machine endpoint returned ${response.status}`); }
   const sample = parseRemoteMachine(await response.json());
   if (stale(sample)) throw new Error(STALE_DETAIL);
   state.status = { ok: true, name: state.status.name, sample };
  } catch (error) {
   const detail = (error as Error).message;
   if (this.#hosts.get(id) === state && detail !== state.status.detail) this.emit("log", `remote machine (${state.status.name}): ${detail}`);
   state.status = { ...state.status, ok: false, detail };
  } finally {
   state.request = undefined;
   if (this.#hosts.get(id) === state) this.emit("change");
  }
 }
}
