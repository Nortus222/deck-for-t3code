// Read-only machine metrics, bound to one tailnet address and one allowed peer.
const http = require('node:http');
const { isIPv4 } = require('node:net');
const os = require('node:os');
const fs = require('node:fs/promises');

function createMetricsServer({ allowedAddress, getSnapshot }) {
 return http.createServer((req, res) => {
  const address = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (address !== allowedAddress) { res.writeHead(403); return res.end('{"error":"forbidden"}'); }
  if (req.method !== 'GET') { res.writeHead(405); return res.end('{"error":"read only"}'); }
  if (req.url !== '/metrics') { res.writeHead(404); return res.end('{"error":"not found"}'); }
  const snapshot = getSnapshot();
  if (!snapshot || Date.now() - snapshot.sampledAt > 20_000) { res.writeHead(503); return res.end('{"error":"warming up or stale"}'); }
  res.end(JSON.stringify(snapshot));
 });
}

const cpuTimes = () => os.cpus().reduce((all, c) => {
 all.idle += c.times.idle;
 all.total += Object.values(c.times).reduce((n, value) => n + value, 0);
 return all;
}, { idle: 0, total: 0 });

async function sample(config, previous) {
 const times = cpuTimes();
 const delta = times.total - previous.total;
 const cpuPercent = delta > 0 ? Math.min(100, Math.max(0, 100 * (1 - (times.idle - previous.idle) / delta))) : 0;
 const disks = await Promise.all(config.diskTargets.map(async ({ drive, path }) => {
  const s = await fs.statfs(path);
  const blockSize = config.platform === 'linux' && s.frsize > 0 ? s.frsize : s.bsize;
  return { drive, totalBytes: s.blocks * blockSize, freeBytes: s.bavail * blockSize };
 }));
 const availableBytes = config.platform === 'linux' ? await linuxAvailableMemory() : os.freemem();
 return { times, snapshot: { version: 1, name: config.name, sampledAt: Date.now(), cpuPercent, cpuCount: os.cpus().length, memory: { totalBytes: os.totalmem(), availableBytes }, disks } };
}

async function linuxAvailableMemory() {
 const meminfo = await fs.readFile('/proc/meminfo', 'utf8');
 const match = /^MemAvailable:[ \t]+(\d+)[ \t]+kB$/m.exec(meminfo);
 if (!match) throw new Error('MemAvailable is missing from /proc/meminfo');
 return Number(match[1]) * 1024;
}

function isTailnetIPv4(address) {
 if (typeof address !== 'string' || !address.startsWith('100.') || !isIPv4(address)) return false;
 const secondOctet = Number(address.split('.')[1]);
 return secondOctet >= 64 && secondOctet <= 127;
}

function validateConfig(config, platform = process.platform) {
 if (!isTailnetIPv4(config.listenAddress) || !isTailnetIPv4(config.allowedAddress)) throw new Error('Tailnet IPv4 addresses are required');
 if (platform === 'linux') {
  if (Object.hasOwn(config, 'drives')) throw new Error('Linux collectors use mounts. Remove drives from the configuration.');
  const mounts = Object.hasOwn(config, 'mounts') ? config.mounts : ['/'];
  if (!Array.isArray(mounts) || mounts.some(mount => typeof mount !== 'string' || !mount.startsWith('/') || mount.includes('\0'))) {
   throw new Error('mounts must be an array of absolute POSIX paths');
  }
  return { ...config, platform, diskTargets: mounts.map(drive => ({ drive, path: drive })) };
 }
 if (!Array.isArray(config.drives) || config.drives.some(d => !/^[A-Z]:$/.test(d))) throw new Error('Drive letters are required');
 return { ...config, platform, diskTargets: config.drives.map(drive => ({ drive, path: drive + '\\' })) };
}

async function main() {
 const config = validateConfig(JSON.parse(await fs.readFile(process.argv[2], 'utf8')));
 let previous = cpuTimes();
 let snapshot;
 let timer;
 async function tick() {
  try {
   const next = await sample(config, previous);
   previous = next.times;
   snapshot = next.snapshot;
  } catch (error) { console.error(new Date().toISOString(), error.message); }
  timer = setTimeout(tick, 5000);
 }
 timer = setTimeout(tick, 1000);
 const server = createMetricsServer({ allowedAddress: config.allowedAddress, getSnapshot: () => snapshot });
 server.on('error', error => { console.error(error.message); process.exit(1); });
 server.listen({ port: config.port, host: config.listenAddress }, () => console.log('Machine collector listening on tailnet', config.listenAddress, config.port));
 for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { clearTimeout(timer); server.close(() => process.exit(0)); });
}

module.exports = { createMetricsServer, validateConfig, sample };
if (require.main === module) main().catch(error => { console.error(error.message); process.exit(1); });
