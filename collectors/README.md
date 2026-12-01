# Remote Machine collector

The collector samples CPU use, available physical RAM and disk space every five seconds. Linux releases include an executable with Node.js built in. The collector also runs as a [Node.js script](windows-machine.cjs) on Windows and Linux with Node.js 20 or later.

In the collector's config, set `listenAddress` to the remote machine's Tailscale IPv4 address and `allowedAddress` to the Mac's Tailscale IPv4 address. Run `tailscale ip -4` on each machine to find its address. The examples use placeholder addresses.

## Linux

Run `uname -m` to check your Linux machine's architecture, then download the matching archive. [Fork releases](https://github.com/Nortus222/deck-for-t3code/releases)

| `uname -m` | Archive |
| --- | --- |
| `x86_64` | `deck-machine-collector-linux-amd64.tar.gz` |
| `aarch64` | `deck-machine-collector-linux-arm64.tar.gz` |

Both archives were tested in Debian 12.15 slim containers with glibc 2.36 and no separate Node.js install. Stock Debian slim needed one extra runtime package for `libatomic.so.1`. If it is missing on your Debian system, install it with `sudo apt-get install libatomic1`.

The bundled Node.js binaries target the glibc ABI. Their documented requirements are kernel 4.18 or later, glibc 2.28 or later, and libstdc++ with `GLIBCXX_3.4.25`. [Node.js platform requirements](https://github.com/nodejs/node/blob/v26.14.0/BUILDING.md#platform-list)

Extract the downloaded archive into an installation directory. This example uses the `amd64` filename.

```sh
mkdir -p "$HOME/.local/share/deck-machine-collector"
tar -xzf deck-machine-collector-linux-amd64.tar.gz -C "$HOME/.local/share/deck-machine-collector"
cd "$HOME/.local/share/deck-machine-collector"
test -e config.json || cp config.example.json config.json
```

Edit `config.json` with the two Tailscale addresses and the collector name. Keep `"mounts": ["/"]` to start with the root filesystem. Start the collector once Tailscale is connected.

```sh
./deck-machine-collector config.json
```

Use absolute paths on the filesystems you want to measure. Mount the filesystems before starting the collector. Paths are case-sensitive. Omitting `mounts` samples `/`. RAM availability comes from `MemAvailable` in `/proc/meminfo`. Then [add the host on your Mac](#select-hosts-on-the-mac).

To run the script on Linux, copy `windows-machine.cjs` and [the sample config](config.example.json) to the Linux machine, edit your config and run `node windows-machine.cjs config.json`. For filesystems with different filesystem and transfer block sizes, use Node 24.16+ (24.x) or Node 26.1+ for accurate capacities. [Node.js filesystem API](https://nodejs.org/docs/latest/api/fs.html#statfsfrsize)

## Windows

Copy `windows-machine.cjs` to the Windows machine. Save your configuration as `windows-config.json` beside it, then run the command below from that directory.

```json
{
  "name": "Workshop",
  "listenAddress": "100.70.40.20",
  "allowedAddress": "100.70.40.10",
  "port": 17864,
  "drives": ["C:", "D:", "F:"]
}
```

```powershell
node.exe windows-machine.cjs windows-config.json
```

Existing Windows installations can keep their `collector.cjs` filename and `config.json` format. If you use the saved `launch.vbs` in `%LOCALAPPDATA%\DeckForT3CodeMachine`, run it again after a Windows restart.

Press Ctrl+C to stop a collector running in the foreground. For a hidden Windows collector, use its configured address and port to identify the listening process before stopping it. To uninstall the helper, remove its installation folder after the process stops.

## Select hosts on the Mac

Install the `.streamDeckPlugin` from the same fork release to get the **Remote Machine** action and **Host** picker. [Fork releases](https://github.com/Nortus222/deck-for-t3code/releases)

Put `machine-remote.json` in `~/Library/Application Support/io.github.hsalazr.deck-for-t3code/` on the Mac running the Stream Deck plugin:

```json
{
  "defaultHost": "windows",
  "hosts": {
    "windows": {
      "name": "Workshop",
      "endpoint": "http://100.70.40.20:17864/metrics"
    },
    "linux": {
      "name": "Build Box",
      "endpoint": "http://100.70.40.30:17864/metrics"
    }
  }
}
```

Each key in `hosts` is a stable host ID. `name` is the display name. The **Host** picker on a Remote Machine key saves the ID. **Default host** follows `defaultHost`. To migrate from a single-host `{"name":"…","endpoint":"…"}` config, copy that object under an ID in `hosts` and set `defaultHost` to that ID. Existing keys without a host selection will keep using that collector. The single-host format still works on its own.

Replace the placeholder addresses with each collector's Tailscale IPv4 address. For a Linux-only setup, remove the `windows` entry and set `defaultHost` to `linux`.

Enter a Windows drive such as `D:` or an exact Linux mount path such as `/mnt/Data` in **Disk**. An empty field uses `C:` on Windows. It uses `/` on Linux when present, or the first configured mount. To view several machines together, add a key for each and pick its host. Keys for the same host share a poll. Tap a key to refresh its host.

## Access and freshness

The collector binds to the configured tailnet IPv4 address. Only the configured TCP peer may read `GET /metrics`. Other peers receive 403, other methods receive 405, and unavailable or stale samples receive 503. Tailscale supplies transport encryption and peer authentication. Keep the collector inside your tailnet. No T3 credentials or services are involved.

The response uses protocol version 1. Its disk entries carry the Windows drive letter or Linux mount path in the same `drive` field. The plugin displays **Offline** for an unreachable collector or a sample more than 20 seconds old.

## Build the Linux archives

Run these commands from the repository root with Docker and Buildx. The builder needs native execution or emulation for the selected Linux architecture.

```sh
docker buildx build --platform linux/amd64 -f collectors/Dockerfile --output type=local,dest=dist .
docker buildx build --platform linux/arm64 -f collectors/Dockerfile --output type=local,dest=dist .
```

The Dockerfile pins the official Node.js 26.14.0 image by digest and uses `node --build-sea` to embed the same script used on Windows. Each archive includes the sample config, the project GPL license and the upstream Node.js license with third-party notices. For the collector source and build files, use the source archive for the matching GitHub release. [Node.js SEA documentation](https://nodejs.org/api/single-executable-applications.html), [Node.js 26.14.0 source](https://nodejs.org/dist/v26.14.0/node-v26.14.0.tar.xz)
