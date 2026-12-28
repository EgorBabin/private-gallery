import { flushReadyPushBatches } from '../utils/pushService.js';

const PUSH_BATCH_INTERVAL_DEFAULT_MS = 15 * 1000; // 15 seconds
const rawPushBatchIntervalMs = Number(
    process.env.PUSH_BATCH_INTERVAL_MS || PUSH_BATCH_INTERVAL_DEFAULT_MS,
);
const PUSH_BATCH_INTERVAL_MS =
    Number.isFinite(rawPushBatchIntervalMs) && rawPushBatchIntervalMs >= 1000
        ? Math.floor(rawPushBatchIntervalMs)
        : PUSH_BATCH_INTERVAL_DEFAULT_MS;

export function startPushBatchWorker(deps = {}) {
    const flushFn = deps.flushReadyPushBatches || flushReadyPushBatches;
    const intervalMs =
        Number.isFinite(Number(deps.intervalMs)) && Number(deps.intervalMs) > 0
            ? Math.floor(Number(deps.intervalMs))
            : PUSH_BATCH_INTERVAL_MS;

    let timer = null;
    let activeRun = null;
    let stopped = false;
    const abortController = new AbortController();

    const runOnce = async () => {
        if (stopped || activeRun) {
            return activeRun;
        }

        activeRun = (async () => {
            try {
                const result = await flushFn({
                    signal: abortController.signal,
                });
                if (
                    result?.batches > 0 ||
                    result?.expired > 0 ||
                    result?.failed > 0
                ) {
                    console.log('[push-worker] batch flush result', result);
                }
            } catch (err) {
                if (!stopped && err?.name !== 'AbortError') {
                    console.error(
                        '[push-worker] batch flush iteration failed:',
                        err?.message || err,
                    );
                }
            } finally {
                activeRun = null;
            }
        })();

        return activeRun;
    };

    timer = setInterval(() => {
        void runOnce();
    }, intervalMs);
    if (typeof timer.unref === 'function') {
        timer.unref();
    }

    return async function stopPushBatchWorker() {
        stopped = true;
        abortController.abort();
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        if (activeRun) {
            await activeRun;
        }
    };
}
