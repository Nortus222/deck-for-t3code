import assert from "node:assert/strict";
import { test } from "node:test";

import { renderUsageKey } from "../src/render.ts";
import { parseProviders } from "../src/t3/usage-monitor.ts";
import { formatDuration, metricsOf, pace, pickMetric, type UsageWindow } from "../src/usage.ts";

const WEEK = 10080;
const now = Date.parse("2026-11-03T12:00:00Z");
const week = (usedPercent: number, daysLeft: number, extra: Partial<UsageWindow> = {}): UsageWindow => ({
	id: "seven_day",
	label: "Weekly",
	usedPercent,
	windowDurationMins: WEEK,
	resetsAt: new Date(now + daysLeft * 86_400_000).toISOString(),
	...extra,
});

test("pace compares usage with the share of the window elapsed", () => {
	// 3.5 days into 7 = 50% elapsed.
	assert.equal(pace(week(50, 3.5), now).state, "on");
	const ahead = pace(week(70, 3.5), now);
	assert.equal(ahead.state, "ahead");
	assert.equal(Math.round(ahead.delta!), 20);
	const under = pace(week(10, 3.5), now);
	assert.equal(under.state, "under");
	assert.equal(Math.round(under.elapsed!), 50);
	assert.equal(pace(week(2, 7), now).state, "on"); // window just started, within tolerance
	assert.equal(pace(week(4, 7), now).state, "ahead");
	assert.equal(pace({ id: "x", label: "x", usedPercent: 30 }, now).state, "unknown");
});

test("metrics flatten providers and default to the plain weekly window", () => {
	const providers = parseProviders({
		providers: [
			{ instanceId: "codex", driver: "codex", displayName: "Codex", usageLimits: { windows: [] } },
			{ instanceId: "claudeAgent", driver: "claudeAgent", displayName: "Claude", usageLimits: { checkedAt: "t", windows: [week(4, 6, { id: "seven_day_fable", label: "Weekly · Fable" }), week(4, 6)] } },
			{ instanceId: "opencode", usageLimits: { windows: [], unavailable: { reason: "unsupported" } } },
		],
	});
	assert.equal(providers.length, 1);
	const metrics = metricsOf(providers);
	assert.deepEqual(metrics.map((m) => m.key), ["claudeAgent:seven_day_fable", "claudeAgent:seven_day"]);
	assert.equal(pickMetric(metrics, undefined)!.key, "claudeAgent:seven_day");
	assert.equal(pickMetric(metrics, "claudeAgent:seven_day_fable")!.label, "Weekly · Fable");
	assert.equal(pickMetric(metrics, "claudeAgent:gone"), undefined); // a saved pick that vanished isn't silently swapped
});

test("usage tile shows remaining %, the pace marker and time to reset", () => {
	const metric = { key: "k", provider: "Claude", label: "Weekly · Fable", window: week(70, 3.5) };
	const markup = renderUsageKey({ metric, pace: pace(metric.window, now), ok: true, loading: false });
	assert.ok(markup.includes(">30<"));
	assert.ok(markup.includes("20% ahead"));
	assert.ok(markup.includes("WEEKLY · FABLE"));
	assert.ok(markup.includes("resets in 3d 12h"));
	assert.equal(formatDuration(90 * 60_000), "1h 30m");
});

test("ring style: a segment per day (weekly) or hour (5-hour), % left in the middle, no pace text", async () => {
	const { ringSegments } = await import("../src/render.ts");
	assert.equal(ringSegments(10080), 7);
	assert.equal(ringSegments(300), 5);
	assert.equal(ringSegments(undefined), 1);
	const metric = { key: "k", provider: "Claude", label: "Weekly", window: week(62, 3.5) };
	const ring = renderUsageKey({ metric, pace: pace(metric.window, now), ok: true, loading: false, style: "ring" });
	assert.equal((ring.match(/stroke="#5A6270"/g) ?? []).length, 7); // 7 day tracks
	assert.ok(ring.includes(">38<"));
	assert.ok(!ring.includes("resets in") && !ring.includes("ahead") && !ring.includes("under"));
	assert.ok(ring.includes('stroke="#F5A524"')); // ahead → amber fill
	const five = { key: "k", provider: "Claude", label: "5-hour", window: week(30, 0.1, { windowDurationMins: 300 }) };
	const fiveRing = renderUsageKey({ metric: five, pace: pace(five.window, now), ok: true, loading: false, style: "ring" });
	assert.equal((fiveRing.match(/stroke="#5A6270"/g) ?? []).length, 5);
});

// The actual metric IDs and values reported by the local T3 server.
test("saved Claude and Codex keys render their own percent left in both styles", () => {
	const providers = parseProviders({ providers: [
		{ instanceId: "codex", displayName: "Codex", usageLimits: { windows: [week(23, 5, { id: "primary" })] } },
		{ instanceId: "claudeAgent", displayName: "Claude", usageLimits: { windows: [week(70, 2), week(0, 2, { id: "seven_day_fable" })] } },
	] });
	for (const [key, left, provider] of [["claudeAgent:seven_day", 30, "CLAUDE"], ["codex:primary", 77, "CODEX"]] as const) {
		const metric = pickMetric(metricsOf(providers), key)!;
		for (const style of ["bar", "ring"] as const) {
			const svg = renderUsageKey({ metric, pace: pace(metric.window, now), ok: true, loading: false, style });
			assert.ok(svg.includes(`>${left}<`), `${key} ${style} should show ${left}% left`);
			assert.ok(svg.includes("left"));
			assert.ok(svg.includes(provider));
		}
	}
});

test("remaining bar and pace marker use the same direction", () => {
	const metric = { key: "k", provider: "Claude", label: "Weekly", window: week(70, 2.1) };
	const svg = renderUsageKey({ metric, pace: pace(metric.window, now), ok: true, loading: false });
	assert.ok(svg.includes('width="36.0" height="10"')); // 30% allowance left
	assert.ok(svg.includes('x="46.5" y="75"')); // 30% of time left
});

test("usage monitor follows provider changes automatically even with unchanged checkedAt", async (t) => {
	const { UsageMonitor } = await import("../src/t3/usage-monitor.ts");
	const { RpcAccess } = await import("../src/t3/rpc.ts");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let used = 69;
	const rpc = new RpcAccess(() => ({ home: "/unused", cli: "/unused", custom: true }));
	t.mock.method(rpc, "open", async () => ({
		set onopen(fn: () => void) { queueMicrotask(fn); },
		onmessage: undefined as ((event: { data: string }) => void) | undefined,
		close() {},
		send(this: { onmessage?: (event: { data: string }) => void }) {
			this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: {
				providers: [{ instanceId: "claudeAgent", usageLimits: { checkedAt: "same", windows: [week(used, 2)] } }],
			} } }) });
		},
	} as unknown as WebSocket));
	const monitor = new UsageMonitor(rpc);
	t.after(() => monitor.stop());
	let changed = new Promise<void>((resolve) => monitor.once("change", () => resolve()));
	monitor.start();
	monitor.setWanted(true);
	await changed;
	assert.equal(monitor.snapshot.providers[0]!.windows[0]!.usedPercent, 69);
	// An unchanged timestamp must not postpone the next read beyond 30 seconds.
	for (const value of [69, 70]) {
		used = value;
		changed = new Promise<void>((resolve) => monitor.once("change", () => resolve()));
		t.mock.timers.tick(30_000);
		await changed;
		assert.equal(monitor.snapshot.providers[0]!.windows[0]!.usedPercent, value);
	}
});
