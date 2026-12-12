// Only callers ready before collection begins may share filesystem observations.
// Each batch owns its preparation; slow units never hold up independent units.
export function batchValidationSnapshots(prepare) {
  let pending;
  return id => new Promise((resolve, reject) => {
    if (!pending) {
      pending = [];
      setImmediate(async () => {
        const requests = pending;
        pending = undefined;
        try {
          const read = await prepare();
          for (const request of requests) {
            Promise.resolve().then(() => read(request.id)).then(request.resolve, request.reject);
          }
        } catch (error) { for (const request of requests) request.reject(error); }
      });
    }
    pending.push({ id, resolve, reject });
  });
}

const commonScanBatchSize = 32;

// Seal each batch before discovery and share its fresh common scan. Requests
// arriving during that scan wait for the next batch. Per-file work can overlap.
export function batchCommonValidationSnapshots(prepare) {
  const pending = [];
  let scheduled = false;
  let commonInFlight = false;
  const schedule = () => {
    if (scheduled || commonInFlight || !pending.length) return;
    scheduled = true;
    setImmediate(async () => {
      scheduled = false;
      commonInFlight = true;
      const requests = pending.splice(0, commonScanBatchSize);
      try {
        const { common, read } = await prepare();
        const units = requests.map(request =>
          Promise.resolve().then(() => read(request.id)).then(request.resolve, request.reject));
        // A unit starts the shared scan at its normal freshness boundary.
        // All units can also settle without starting a scan.
        await Promise.race([common, Promise.allSettled(units)]).catch(() => {});
      } catch (error) {
        for (const request of requests) request.reject(error);
      } finally {
        commonInFlight = false;
        schedule();
      }
    });
  };
  return id => new Promise((resolve, reject) => {
    pending.push({ id, resolve, reject });
    schedule();
  });
}
