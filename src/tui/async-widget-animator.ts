import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { WIDGET_ANIMATION_INTERVAL_MS } from "../shared/types.ts";
import {
	ASYNC_WIDGET_SLOW_REPAINT_INTERVAL_MS,
	getAsyncWidgetRenderObservation,
	hasAsyncWidgetAnimationBridge,
	registerAsyncWidgetAnimationWakeup,
	requestAsyncWidgetAnimationRender,
} from "./render.ts";

/** Extra delay after an external render's 80 ms window so the next tick does not race the window boundary. */
const ANIMATION_COALESCE_GRACE_MS = 12;

export interface AsyncWidgetAnimatorOptions {
	hasWork: () => boolean;
	isSuspended: () => boolean;
	widgetEnabled: boolean;
	withLastUiContext: <T>(run: (ctx: ExtensionContext) => T) => T | undefined;
	now?: () => number;
}

export interface AsyncWidgetAnimator {
	prepareWakeup: (ctx: ExtensionContext) => void;
	syncAfterRender: (ctx: ExtensionContext) => void;
	stop: () => void;
	dispose: () => void;
}

export function createAsyncWidgetAnimator(options: AsyncWidgetAnimatorOptions): AsyncWidgetAnimator {
	const now = options.now ?? Date.now;
	let animationTimer: ReturnType<typeof setTimeout> | undefined;
	// True while `animationTimer` uses the 1 s slow interval; wakeups cancel it so newly exposed spinners start at 80 ms immediately.
	let animationTimerIsSlow = false;
	// Re-arms `animationTimer` when a mounted widget exposes a previously hidden spinner.
	let wakeupRegisteredUi: ExtensionContext["ui"] | undefined;
	let wakeupCleanup: (() => void) | undefined;
	// Target timestamp for the next idle animation tick; cleared on stop or external render to avoid catch-up bursts.
	let previousTickTarget: number | undefined;

	const clearAnimationWakeup = (): void => {
		wakeupCleanup?.();
		wakeupCleanup = undefined;
		wakeupRegisteredUi = undefined;
	};

	// Require an in-place repaint path (mounted widget bridge or test requestRender); never emit RPC widget snapshots.
	const canAnimateUi = (ctx: ExtensionContext): boolean => {
		if (!ctx.hasUI) return false;
		if ((ctx as { mode?: string }).mode === "rpc") return false;
		if (!options.widgetEnabled) return false;
		if (options.isSuspended()) return false;
		if (typeof (ctx.ui as { requestRender?: () => void }).requestRender === "function") return true;
		return hasAsyncWidgetAnimationBridge(ctx.ui);
	};

	// Prefer the widget bridge so container.render does not mistake self-triggered repaints for external renders.
	const requestAnimationRepaint = (ctx: ExtensionContext): void => {
		if (hasAsyncWidgetAnimationBridge(ctx.ui)) {
			requestAsyncWidgetAnimationRender(ctx.ui);
			return;
		}
		(ctx.ui as { requestRender?: () => void }).requestRender?.call(ctx.ui);
	};

	const stopAnimationTimer = (): void => {
		if (animationTimer) clearTimeout(animationTimer);
		animationTimer = undefined;
		animationTimerIsSlow = false;
		previousTickTarget = undefined;
	};

	// Require `externalAge >= 0` so backward clock steps do not suppress animation.
	const externalRenderCoversFrame = (
		observation: ReturnType<typeof getAsyncWidgetRenderObservation>,
		currentTime: number,
	): boolean => {
		if (observation?.lastExternalRenderAt === undefined) return false;
		const externalAge = currentTime - observation.lastExternalRenderAt;
		return externalAge >= 0 && externalAge < WIDGET_ANIMATION_INTERVAL_MS;
	};

	// Running work without a visible spinner can still show a live elapsed-time clock that updates every second.
	const hasWidgetMotion = (observation: ReturnType<typeof getAsyncWidgetRenderObservation>): boolean =>
		observation?.hasAnimatedGlyph !== false || observation.hasLiveClock;

	// Fall back to 1 s repaints when only the clock is live or when changed frames force full-screen Pi redraws.
	const usesSlowRepaint = (observation: ReturnType<typeof getAsyncWidgetRenderObservation>): boolean =>
		observation?.hasAnimatedGlyph === false || observation?.changeForcesFullRedraw === true;

	const scheduleAnimationTick = (ctx: ExtensionContext): void => {
		if (animationTimer) return;
		if (!options.hasWork() || !canAnimateUi(ctx)) {
			stopAnimationTimer();
			return;
		}
		const observation = getAsyncWidgetRenderObservation(ctx.ui);
		// Pause once a paint confirms neither a visible spinner nor a live clock; `"unknown"` stays armed until the next paint.
		if (!hasWidgetMotion(observation)) {
			stopAnimationTimer();
			return;
		}
		const currentTime = now();
		let delay: number;
		const slow = usesSlowRepaint(observation);
		if (slow) {
			previousTickTarget = undefined;
			delay = ASYNC_WIDGET_SLOW_REPAINT_INTERVAL_MS;
		} else if (externalRenderCoversFrame(observation, currentTime)) {
			// Coalesce with a recent external render instead of firing a separate tick.
			previousTickTarget = undefined;
			delay = Math.max(16, (observation!.lastExternalRenderAt! + WIDGET_ANIMATION_INTERVAL_MS + ANIMATION_COALESCE_GRACE_MS) - currentTime);
		} else {
			let target = previousTickTarget === undefined
				? currentTime + WIDGET_ANIMATION_INTERVAL_MS
				: previousTickTarget + WIDGET_ANIMATION_INTERVAL_MS;
			// Reset out-of-range targets so stalls do not trigger 16 ms catch-up bursts and backward
			// clock steps do not sleep for the rollback offset.
			if (target <= currentTime || target > currentTime + WIDGET_ANIMATION_INTERVAL_MS) {
				target = currentTime + WIDGET_ANIMATION_INTERVAL_MS;
			}
			previousTickTarget = target;
			delay = Math.max(16, target - currentTime);
		}
		animationTimer = setTimeout(onAnimationTick, delay);
		animationTimerIsSlow = slow;
		animationTimer.unref?.();
	};

	function onAnimationTick(): void {
		animationTimer = undefined;
		animationTimerIsSlow = false;
		options.withLastUiContext((ctx) => {
			if (!options.hasWork() || !canAnimateUi(ctx)) {
				stopAnimationTimer();
				return;
			}
			const currentTime = now();
			const observation = getAsyncWidgetRenderObservation(ctx.ui);
			if (!hasWidgetMotion(observation)) {
				stopAnimationTimer();
				return;
			}
			if (usesSlowRepaint(observation) || !externalRenderCoversFrame(observation, currentTime)) {
				requestAnimationRepaint(ctx);
			}
			scheduleAnimationTick(ctx);
		});
	}

	const ensureAnimationTimer = (): void => {
		if (animationTimer) return;
		if (!options.hasWork()) return;
		options.withLastUiContext((ctx) => scheduleAnimationTick(ctx));
	};

	const ensureAnimationWakeup = (ctx: ExtensionContext): void => {
		if (wakeupRegisteredUi === ctx.ui) return;
		clearAnimationWakeup();
		wakeupCleanup = registerAsyncWidgetAnimationWakeup(ctx.ui, () => {
			if (animationTimerIsSlow) stopAnimationTimer();
			ensureAnimationTimer();
		});
		wakeupRegisteredUi = ctx.ui;
	};

	const prepareWakeup = (ctx: ExtensionContext): void => {
		if (canAnimateUi(ctx)) ensureAnimationWakeup(ctx);
	};

	const syncAfterRender = (ctx: ExtensionContext): void => {
		if (options.hasWork() && canAnimateUi(ctx)) scheduleAnimationTick(ctx);
		else stopAnimationTimer();
	};

	const dispose = (): void => {
		stopAnimationTimer();
		clearAnimationWakeup();
	};

	return {
		prepareWakeup,
		syncAfterRender,
		stop: stopAnimationTimer,
		dispose,
	};
}
