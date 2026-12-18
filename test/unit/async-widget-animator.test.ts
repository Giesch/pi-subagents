import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createAsyncWidgetAnimator } from "../../src/tui/async-widget-animator.ts";
import { renderWidget } from "../../src/tui/render.ts";
import type { AsyncJobState } from "../../src/shared/types.ts";

const theme = {
	fg(_name: string, text: string): string {
		return text;
	},
	bold(text: string): string {
		return text;
	},
	getThinkingBorderColor(_level: string): (text: string) => string {
		return (text) => text;
	},
};

function runningJob(asyncId = "job-1", status: AsyncJobState["status"] = "running"): AsyncJobState {
	return {
		asyncId,
		asyncDir: `/tmp/${asyncId}`,
		status,
		mode: "single",
		agents: ["worker"],
		startedAt: 1000,
		updatedAt: 1000,
		steps: [{ index: 0, agent: "worker", status: status === "running" ? "running" : "pending" }],
	};
}

function createMountedContext(now: () => number) {
	let component: { render(width: number): string[]; dispose?(): void } | undefined;
	const tuiRenderTimes: number[] = [];
	let fullRedraws = 0;
	const ui = {
		getToolsExpanded: () => false,
		setWidget(_key: string, factory: unknown) {
			component?.dispose?.();
			component = typeof factory === "function"
				? (factory as (tui: { requestRender(): void; readonly fullRedraws: number }, th: typeof theme) => { render(width: number): string[]; dispose?(): void })(
					{
						requestRender() {
							tuiRenderTimes.push(now());
						},
						get fullRedraws() {
							return fullRedraws;
						},
					},
					theme,
				)
				: undefined;
		},
	};
	const ctx = { hasUI: true, ui } as unknown as ExtensionContext;
	return {
		ctx,
		tuiRenderTimes,
		bumpFullRedraws() {
			fullRedraws += 1;
		},
		renderExternal() {
			return component?.render(100) ?? [];
		},
		dispose() {
			component?.dispose?.();
		},
	};
}

function tickBy(timers: TestContext["mock"]["timers"], totalMs: number, stepMs = 4, onStep?: (delta: number) => void): void {
	for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
		const delta = Math.min(stepMs, totalMs - elapsed);
		onStep?.(delta);
		timers.tick(delta);
	}
}

describe("createAsyncWidgetAnimator", () => {
	it("paces idle animation ticks at 80 ms intervals using injected now", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"], now: 0 });
		let clock = 1000;
		const renderTimes: number[] = [];
		const ctx = {
			hasUI: true,
			ui: {
				requestRender() {
					renderTimes.push(clock);
				},
			},
		} as unknown as ExtensionContext;

		const animator = createAsyncWidgetAnimator({
			hasWork: () => true,
			isSuspended: () => false,
			widgetEnabled: true,
			withLastUiContext: (run) => run(ctx),
			now: () => clock,
		});

		try {
			animator.prepareWakeup(ctx);
			animator.syncAfterRender(ctx);
			tickBy(t.mock.timers, 400, 4, (delta) => {
				clock += delta;
			});

			assert.deepEqual(renderTimes, [1080, 1160, 1240, 1320, 1400]);
		} finally {
			animator.dispose();
		}
	});

	it("coalesces with recent external renders and waits for the 80 ms + 12 ms grace window", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
		const mounted = createMountedContext(() => Date.now());
		const animator = createAsyncWidgetAnimator({
			hasWork: () => true,
			isSuspended: () => false,
			widgetEnabled: true,
			withLastUiContext: (run) => run(mounted.ctx),
			now: () => Date.now(),
		});

		try {
			renderWidget(mounted.ctx, [runningJob("coalesce-1")]);
			mounted.renderExternal(); // sets lastExternalRenderAt = 1000
			mounted.tuiRenderTimes.length = 0;

			animator.prepareWakeup(mounted.ctx);
			animator.syncAfterRender(mounted.ctx);

			// Advance 88 ms: still inside 80 ms + 12 ms grace window -> zero self-repaints.
			tickBy(t.mock.timers, 88);
			assert.equal(mounted.tuiRenderTimes.length, 0);

			// Another external render at t = 1088 resets the coalescing window.
			mounted.renderExternal();
			tickBy(t.mock.timers, 80);
			assert.equal(mounted.tuiRenderTimes.length, 0);

			// Once external renders stop and 80 ms + 12 ms pass from 1088 (t = 1180), animator takes over.
			tickBy(t.mock.timers, 20);
			assert.ok(mounted.tuiRenderTimes.length >= 1, "animator should repaint after grace window expires");
			assert.ok(mounted.tuiRenderTimes[0]! >= 1180, `expected takeover at >=1180, got ${mounted.tuiRenderTimes[0]}`);
		} finally {
			animator.dispose();
			mounted.dispose();
		}
	});

	it("recovers cleanly from backward clock steps in both idle pacing and external-render observation", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 2000 });
		let clock = 2000;
		const mounted = createMountedContext(() => clock);
		const animator = createAsyncWidgetAnimator({
			hasWork: () => true,
			isSuspended: () => false,
			widgetEnabled: true,
			withLastUiContext: (run) => run(mounted.ctx),
			now: () => clock,
		});

		try {
			renderWidget(mounted.ctx, [runningJob("clock-1")]);
			// External render records Date.now() = 2000, while injected clock steps backward to 1500.
			mounted.renderExternal();
			mounted.tuiRenderTimes.length = 0;

			clock = 1500;
			animator.prepareWakeup(mounted.ctx);
			animator.syncAfterRender(mounted.ctx);

			// externalAge = 1500 - 2000 < 0, so external render must not suppress animation.
			tickBy(t.mock.timers, 80, 4, (delta) => {
				clock += delta;
			});
			assert.deepEqual(mounted.tuiRenderTimes, [1580]);

			// Established pacing now has previousTickTarget = 1660; step clock backward by 500 ms.
			clock = 1080;
			tickBy(t.mock.timers, 160, 4, (delta) => {
				clock += delta;
			});
			// Timer fired once at 1660 - 1580 = 80 ms (clock = 1160), reset target to 1240, and fired again at 1240.
			assert.deepEqual(mounted.tuiRenderTimes, [1580, 1160, 1240]);
		} finally {
			animator.dispose();
			mounted.dispose();
		}
	});

	it("pauses when the mounted widget has no animated glyph and re-arms via wakeup when one appears", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
		const mounted = createMountedContext(() => Date.now());
		const animator = createAsyncWidgetAnimator({
			hasWork: () => true,
			isSuspended: () => false,
			widgetEnabled: true,
			withLastUiContext: (run) => run(mounted.ctx),
			now: () => Date.now(),
		});

		try {
			// Queued job renders without a running spinner -> hasAnimatedGlyph = false.
			renderWidget(mounted.ctx, [runningJob("wakeup-1", "queued")]);
			mounted.renderExternal();
			mounted.tuiRenderTimes.length = 0;

			animator.prepareWakeup(mounted.ctx);
			animator.syncAfterRender(mounted.ctx);

			// Paused because observation.hasAnimatedGlyph === false.
			tickBy(t.mock.timers, 240);
			assert.equal(mounted.tuiRenderTimes.length, 0);

			// Structural update exposes a running spinner and invokes the registered wakeup callback.
			renderWidget(mounted.ctx, [runningJob("wakeup-1", "running")]);
			mounted.tuiRenderTimes.length = 0;

			// Without calling syncAfterRender again, wakeup re-arms the 80 ms timer.
			tickBy(t.mock.timers, 160);
			assert.ok(mounted.tuiRenderTimes.length >= 1, "wakeup must re-arm animation when a spinner appears");
		} finally {
			animator.dispose();
			mounted.dispose();
		}
	});

	it("clears both the pending timer and registered wakeup on dispose()", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
		const mounted = createMountedContext(() => Date.now());
		const animator = createAsyncWidgetAnimator({
			hasWork: () => true,
			isSuspended: () => false,
			widgetEnabled: true,
			withLastUiContext: (run) => run(mounted.ctx),
			now: () => Date.now(),
		});

		try {
			renderWidget(mounted.ctx, [runningJob("dispose-1")]);
			mounted.tuiRenderTimes.length = 0;

			animator.prepareWakeup(mounted.ctx);
			animator.syncAfterRender(mounted.ctx);

			// Dispose before the first 80 ms tick fires.
			animator.dispose();
			tickBy(t.mock.timers, 200);
			assert.equal(mounted.tuiRenderTimes.length, 0, "disposed animator must not fire pending ticks");

			// Subsequent structural widget update must not re-arm animation via stale wakeup registration.
			renderWidget(mounted.ctx, [runningJob("dispose-1", "running")]);
			mounted.tuiRenderTimes.length = 0;
			tickBy(t.mock.timers, 200);
			assert.equal(mounted.tuiRenderTimes.length, 0, "disposed animator must unregister its wakeup callback");
		} finally {
			mounted.dispose();
		}
	});

	it("throttles to 1 s when changed frames force full redraws and preempts slow timers on wakeup", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
		const mounted = createMountedContext(() => Date.now());
		const animator = createAsyncWidgetAnimator({
			hasWork: () => true,
			isSuspended: () => false,
			widgetEnabled: true,
			withLastUiContext: (run) => run(mounted.ctx),
			now: () => Date.now(),
		});

		try {
			renderWidget(mounted.ctx, [runningJob("slow-1")]);
			mounted.renderExternal();
			// Simulate Pi performing a full redraw after the changed paint.
			mounted.bumpFullRedraws();
			mounted.tuiRenderTimes.length = 0;

			animator.prepareWakeup(mounted.ctx);
			animator.syncAfterRender(mounted.ctx);

			// Should not repaint at 80 ms while full redraws are forced.
			tickBy(t.mock.timers, 900);
			assert.equal(mounted.tuiRenderTimes.length, 0, "slow mode must wait 1000 ms between repaints");

			// Fires at 1000 ms.
			tickBy(t.mock.timers, 100);
			assert.equal(mounted.tuiRenderTimes.length, 1, "slow mode must repaint at 1000 ms");

			// Paint again without bumping fullRedraws so the widget returns to normal fast redraws,
			// then trigger a structural update wakeup while a slow timer is still pending.
			mounted.tuiRenderTimes.length = 0;
			tickBy(t.mock.timers, 80);
			assert.equal(mounted.tuiRenderTimes.length, 0, "still waiting on 1 s timer before wakeup");
			mounted.renderExternal(); // clears changeForcesFullRedraw after settling
			renderWidget(mounted.ctx, [runningJob("slow-1", "running")]); // triggers wakeup
			mounted.tuiRenderTimes.length = 0;
			tickBy(t.mock.timers, 100);
			assert.ok(mounted.tuiRenderTimes.length >= 1, "wakeup must preempt a pending 1 s timer and resume 80 ms animation");
		} finally {
			animator.dispose();
			mounted.dispose();
		}
	});
});
