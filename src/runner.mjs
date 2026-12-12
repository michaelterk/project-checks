import { batchCommonValidationSnapshots } from './validation-snapshots.mjs';
import { isDeepStrictEqual } from 'node:util';
import { createCoverage } from './coverage.mjs';
import { Admission } from './admission.mjs';
import { withProcessSignal } from './cancellation.mjs';
import { readFile, realpath } from 'node:fs/promises';
import { basename, join, resolve, delimiter } from 'node:path';
import { defineConfig, defaultIgnore, defaultDirectoryIgnore } from './config.mjs';
import { runCachedUnits, scanConcurrency as defaultScanConcurrency } from './cache.mjs';
import { workerLimit } from './util.mjs';
import { verificationConcurrency as defaultVerificationConcurrency } from './verification-pool.mjs';
import { commandEnvironment, runCommand } from './command.mjs';
import { createSnapshot, createSnapshotContext, discoverTests, selectTests } from './inputs.mjs';
import { digest, inside, integer } from './util.mjs';
import { createDurationHints } from './durations.mjs';
import { withProgress } from './progress.mjs';
import { excludedTests } from './test-exclusions.mjs';
import { excludeFailures } from './failure-exclusions.mjs';
import defaultConfig from '../project-checks.config.json' with { type: 'json' };

function applyExclusions(config, excluded) {
  if (!excluded.size) return;
  const select = config.select;
  config.select = id => !excluded.has(id) && selectTests({ select }, [id]).length > 0;
  if (config.files) config.files = config.files.filter(file => !excluded.has(file));
}

async function normalizeConfig(options) {
  defineConfig(options);
  const root = await realpath(resolve(options.root ?? process.cwd()));
  const config = {
    ...options,
    root,
    suite: options.suite ?? 'tests',
    testDirectory: options.testDirectory ?? 'test',
    pattern: options.pattern ?? '**/*.test.{js,mjs,cjs}',
    subprocessTimeoutMs: options.subprocessTimeoutMs ?? defaultConfig.subprocessTimeoutMs,
    inputs: options.inputs ?? ['.'],
    ignore: [...(options.ignore ?? defaultIgnore), '.project-checks', '.project-checks/**'],
    directoryIgnore: options.directoryIgnore ?? structuredClone(defaultDirectoryIgnore),
    cacheDirectory: resolve(root, options.cacheDirectory ?? '.test-cache/project-checks'),
  };
  if (inside(config.cacheDirectory, root) || inside(config.cacheDirectory, resolve(root, config.testDirectory)))
    throw new Error('cacheDirectory must not contain the project root or testDirectory');
  return config;
}

function fileSnapshot(config, validationContext) {
  const context = config.snapshotContext ?? createSnapshotContext({ signal: config.signal, inputConcurrency: config.inputConcurrency ?? config.scanConcurrency ?? defaultScanConcurrency, resources: config.resources });
  const snapshot = createSnapshot(config, context);
  const validation = validationContext ? createSnapshot(config, validationContext) : snapshot;
  let closed = false;
  const pending = new Set();
  const track = operation => {
    if (closed) return Promise.reject(new Error('File snapshot closed'));
    const result = Promise.resolve().then(operation);
    pending.add(result);
    result.then(() => pending.delete(result), () => pending.delete(result));
    return result;
  };
  const unitSnapshot = batchCommonValidationSnapshots(async () => {
    config.signal?.throwIfAborted();
    const { promise: common, resolve: observeCommon } = Promise.withResolvers();
    const prepared = await validation.prepare(undefined, { observeCommon });
    return {
      common,
      read: async id => {
        if (!prepared.files.includes(id)) throw new Error('Current test-unit discovery changed before validation');
        await prepared.unit(id);
        return { common: prepared.value.common, units: { [id]: prepared.value.units[id] }, files: prepared.files };
      },
    };
  });
  return {
    unitSnapshot: id => track(() => unitSnapshot(id)),
    prepare: inventory => track(async () => {
      const prepared = await snapshot.prepare(inventory);
      return { ...prepared, unit: id => track(() => prepared.unit(id)) };
    }),
    snapshot: () => track(validation),
    close: async () => {
      closed = true;
      await Promise.allSettled(pending);
      if (!config.snapshotContext) await context.close();
    },
  };
}

export async function createFileSnapshot(options = {}) {
  return fileSnapshot(await normalizeConfig(options));
}

export async function runTests(options = {}, lifecycle = {}) {
  return withProgress(options, progress => withProcessSignal(options.signal, signal => runTestsWithSignal({ ...options, progress, signal }, lifecycle)));
}

function snapshotDigest(snapshot) {
  return digest(JSON.stringify([snapshot.common,
    Object.keys(snapshot.units).sort().map(id => [id, snapshot.units[id]])]));
}

async function runTestsWithSignal(options, { retained, normalPhase, cacheScan, queueScan, executeFiles, deferFinalVerification, receipt, stream }) {
  const config = await normalizeConfig(options);
  const { root } = config;
  if (config.coverage?.report) config.ignore = [...config.ignore, config.coverage.report, `${config.coverage.report}.*.tmp`];
  const diagnostics = config.diagnostics;
  const span = (stage, operation, fields) =>
    diagnostics ? diagnostics.span(config.suite, stage, operation, fields) : operation();
  const inventory = await span('test-discovery', () => options.snapshotContext?.discoverInventory(config) ?? discoverTests(config));
  const selection = selectTests({ ...config, files: undefined }, inventory);
  const selectedFiles = selectTests({ ...config, files: options.files ?? selection }, inventory);
  if (selectedFiles.some(id => !selection.includes(id))) throw new Error('File is outside the selected suite');
  if (!selectedFiles.length) throw new Error(`No test files found in ${config.testDirectory}`);
  const excluded = await excludedTests(root);
  const files = selectedFiles.filter(file => !excluded.has(file));
  if (files.length !== selectedFiles.length && options.logger !== false)
    (options.logger ?? console).log(`${config.suite}: excluded ${selectedFiles.length - files.length} obsolete test files (.project-checks/excluded-tests)`);
  const frameworkAction = options.engine === 'playwright' && options.frameworkArgs?.length && files.length;
  const total = frameworkAction ? 1 : files.length;
  diagnostics?.files(config.suite, total);
  diagnostics?.event('inventory', { suite: config.suite, root, files: frameworkAction ? ['framework-action'] : files });
  config.progress && config.progress.files(config.suite, total);
  if (!files.length) {
    await queueScan?.([], config.scanConcurrency ?? defaultScanConcurrency);
    await cacheScan?.({ total: 0, cached: 0, jobs: [], verificationConcurrency: workerLimit(config.verificationConcurrency ?? defaultVerificationConcurrency, 'verificationConcurrency') });
    await executeFiles?.();
    options.signal?.throwIfAborted();
    return { exitCode: 0, total: 0, passed: 0, failed: 0, cached: 0, excluded: selectedFiles.length, results: [] };
  }
  applyExclusions(config, excluded);
  const context = config.snapshotContext ?? createSnapshotContext({ signal: config.signal, inputConcurrency: config.inputConcurrency ?? config.scanConcurrency ?? defaultScanConcurrency, resources: config.resources });
  config.snapshotContext = context;
  let inputs, artifacts, fixture;
  let before;
  const admission = options.admission ?? new Admission(options.resources ?? {}, files.length + 1, { signal: config.signal, workers: options.workers });
  if (!options.admission) diagnostics?.observeAdmission?.(admission);
  let deferred = false;
  const close = async () => {
    try { await fixture?.close?.(); }
    finally { try { await artifacts?.close(); } finally { await inputs?.close(); } }
  };
  try {
    const hints = await span('duration-hints', () => createDurationHints(config));
    const env = commandEnvironment(options.env);
    env.PROJECT_CHECKS_SUBPROCESS_TIMEOUT_MS = String(config.subprocessTimeoutMs);
    if (config.normalizeNpmEnvironment) {
      for (const name of ['INIT_CWD', 'NODE', 'npm_execpath', 'npm_node_execpath', 'npm_config_local_prefix', 'npm_config_prefix', 'npm_config_user_agent']) delete env[name];
      env.PATH = [join(root, 'node_modules/.bin'), ...(env.PATH ?? '').split(delimiter).filter(directory => !directory.endsWith('/node_modules/.bin') && !directory.endsWith('/node-gyp-bin'))].join(delimiter);
    }
    const logger = options.logger === false ? null : (options.logger ?? console);
    const template = options.command ?? [process.execPath, '--test', '--test-concurrency=1', '{file}'];
    const fileArgument = id => options.engine === 'playwright' ? `${resolve(root, id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$` : id;
    const units = files.map(id => {
      const memoryMiB = typeof config.memoryMiB === 'function' ? integer(config.memoryMiB(id), 'memoryMiB') : config.memoryMiB;
      return { id, memoryMiB, command: typeof template === 'function' ? template(id) : template.map(argument => argument.replaceAll('{file}', fileArgument(id))) };
    });
    const nodeTest = options.engine === 'node' || (!options.engine && units.every(unit => unit.command.includes('--test') && /^node(?:\.exe)?$/.test(basename(unit.command[0]))));
    const pythonTest = !options.engine && units.every(unit => /^python[0-9.]*(?:\.exe)?$/.test(basename(unit.command[0])));
    const filters = options.filters ?? [];
    if (filters.length && !nodeTest) throw new Error('Node filters require a Node test suite');
    if (filters.length) {
      config.cache = false;
      for (const unit of units) unit.command.splice(unit.command.indexOf('--test') + 1, 0, ...filters);
    }
    const definition = config.coverage ?? (nodeTest ? {} : pythonTest ? { provider: 'python', python: units[0].command[0] } : false);
    // Commands, partial selections, coverage and prerequisites keep their normal gates.
    const contract = receipt && !options.failureExclusions &&
      !options.files && !excluded.size && !filters.length && !options.frameworkArgs?.length &&
      config.cache !== false && definition === false
      ? digest(JSON.stringify([config.root, config.suite, process.execPath, process.versions,
        Object.entries(env).sort(), units.map(unit => [unit.id, unit.command])])) : undefined;
    const streamMisses = stream && files.length > 1 && config.cache !== false && !options.frameworkArgs?.length ? stream : undefined;
    const freshContext = streamMisses?.validationContext();
    if (contract && deferFinalVerification && receipt.previous?.contract === contract && /^[a-f0-9]{64}$/.test(receipt.previous.inputs)) {
      inputs = fileSnapshot(config, freshContext);
      before = await inputs.snapshot();
    }
    if (before && snapshotDigest(before) === receipt.previous.inputs) {
      await queueScan([], config.scanConcurrency ?? defaultScanConcurrency);
      await cacheScan({ total, cached: total, jobs: [],
        verificationConcurrency: workerLimit(config.verificationConcurrency ?? defaultVerificationConcurrency, 'verificationConcurrency') });
      fixture = await options.setup?.({ signal: config.signal });
      await executeFiles();
      retained.push({ close, receipt: receipt.previous, verify: async () => {
        if (!isDeepStrictEqual(before, await inputs.snapshot())) throw new Error('Check inputs changed during invocation');
        for (const id of files) {
          diagnostics?.file(config.suite, id, 'cache-hit');
          config.progress && config.progress.file(config.suite, id, 'cache-hit');
        }
        logger?.log(`Reused verified release checks: ${config.suite} (${total} files)`);
      } });
      deferred = true;
      return { exitCode: 0, total, passed: 0, failed: 0, cached: total, workers: 0, inputsChanged: false,
        results: files.map(id => ({ id, exitCode: 0, cached: true })) };
    }
    // Partial files can contribute coverage; filters never contribute complete evidence.
    if (definition !== false && !filters.length) {
      config.coverage = definition;
      artifacts = await createCoverage(config, env, freshContext);
      for (const unit of units) {
        unit.command = artifacts.command(unit.command);
        unit.identity = JSON.stringify([unit.command, artifacts.identity]);
      }
    }
    if (!cacheScan) fixture = await options.setup?.({ signal: config.signal });
    let setup;
    const prepareExecution = cacheScan ? () => setup ??= Promise.resolve().then(async () => {
      config.signal.throwIfAborted();
      fixture = await options.setup?.({ signal: config.signal });
    }) : undefined;
    if (options.engine === 'playwright' && options.frameworkArgs?.length) {
      if (typeof template === 'function') throw new Error('Playwright actions require a command template');
      const action = { id: 'framework-action', memoryMiB: typeof config.memoryMiB === 'function' ? Math.max(...units.map(unit => unit.memoryMiB)) : config.memoryMiB, command: [...template.flatMap(argument => argument.includes('{file}')
        ? (options.files?.length || excluded.size ? files.map(id => argument.replaceAll('{file}', fileArgument(id))) : []) : [argument]), ...options.frameworkArgs] };
      return await runCachedUnits({
        suite: `${config.suite}/action`, cache: false, scanConcurrency: config.scanConcurrency, verificationConcurrency: config.verificationConcurrency, resources: {}, admission, signal: config.signal, logger,
        progress: config.progress ? {
          files: () => config.progress.files(config.suite, 1),
          file: (_, ...args) => config.progress.file(config.suite, ...args),
        } : false,
        units: [action], snapshot: async () => ({ common: 'uncached-action', units: { 'framework-action': 'uncached-action' } }),
        retryTimeouts: config.retryTimeouts, normalPhase,
        execute: (unit, { reportTimeout }) => (fixture?.execute ?? runCommand)(unit.command, {
          cwd: root, env, signal: config.signal, playwrightTest: true, onTimeout: reportTimeout, timeoutMs: config.timeoutMs,
        }),
      }, { queueScan, cacheScan, prepareExecution, executeFiles });
    }
    const retryTimeouts = options.retryTimeouts ?? false;
    const retryTimeoutMs = options.retryTimeoutMs ?? 60000;
    inputs ??= fileSnapshot(config, freshContext);
    // Leaves publish their final verdict only after invocation-wide verification.
    const deferFinal = Boolean(retained && deferFinalVerification);
    if (!options.snapshotContext) context.beginScanGeneration();
    const initialSnapshot = await inputs.prepare(inventory);
    before = initialSnapshot.value;
    const prepareUnit = initialSnapshot.unit;
    initialSnapshot.unit = async id => hints.identify(id, await prepareUnit(id));
    let snapshotCalls = 1;
    let lastSnapshotSeconds = 0;
    const result = await runCachedUnits({
      cacheDirectory: config.cacheDirectory,
      suite: options.suite ?? 'tests',
      units,
      workers: options.workers,
      scanConcurrency: config.scanConcurrency,
      inputConcurrency: config.inputConcurrency,
      verificationConcurrency: config.verificationConcurrency,
      resources: options.resources ?? {},
      cache: config.cache ?? true,
      signal: options.signal,
      logger,
      retryTimeouts,
      normalPhase,
      admission,
      ...(artifacts ? { saveEvidence: artifacts.saveEvidence, restoreEvidence: artifacts.restoreEvidence } : {}),
      diagnostics,
      progress: config.progress,
      snapshot: () => {
        const call = ++snapshotCalls;
        const started = performance.now();
        return span(
          'snapshot-recheck',
          () => span('snapshot-inputs', inputs.snapshot, { call }),
          { call },
        ).finally(() => {
          lastSnapshotSeconds = (performance.now() - started) / 1000;
        });
      },
      execute: async (unit, { retry, reportTimeout }) => {
        const started = performance.now();
        diagnostics?.file(config.suite, unit.id, 'file-start', { retry });
        let status;
        try {
          const execute = fixture?.execute ?? runCommand;
          status = await execute(unit.command, {
            cwd: root,
            env: artifacts ? await artifacts.environment(unit) : env,
            retry, reportTimeout,
            signal: options.signal,
            stdio: options.stdio ?? 'inherit',
            logger,
            timeoutMs: options.timeoutMs,
            nodeTest,
            playwrightTest: options.engine === 'playwright',
            testTimeoutMs: retry ? retryTimeoutMs : undefined,
            onTimeout: reportTimeout,
          });
        } finally {
          diagnostics?.file(config.suite, unit.id, 'file-end', {
            status: status ?? 'interrupted',
            seconds: (performance.now() - started) / 1000,
          });
        }
        if (status === 0) hints.record(unit.id, (performance.now() - started) / 1000);
        return status;
      },
    }, { queueScan, cacheScan, prepareExecution, executeFiles, stream: streamMisses, artifactContext: context, validationContext: freshContext, initialSnapshot,
      unitSnapshot: id => span('unit-input-validation', () => inputs.unitSnapshot(id), { file: id }),
      deferFinalVerification: deferFinal,
      afterScan: async () => {
        if (!options.snapshotContext) await context.finishScanGeneration();
        diagnostics?.event('file-estimates', { suite: config.suite, files: files.map(file => ({ file, seconds: hints.priority(file) })) });
      }, priority: hints.priority });
    diagnostics?.event('snapshot-final', { suite: config.suite, call: snapshotCalls, seconds: lastSnapshotSeconds });
    if (!result.inputsChanged && !deferFinal) await hints.save();
    const verify = async () => {
      if (!isDeepStrictEqual(before, await span('suite-final-inputs', inputs.snapshot))) throw new Error('Check inputs changed during invocation');
      if (artifacts) await span('coverage-source-verification', artifacts.verifySources);
    };
    let aggregated = false, reconciled = false, saveCoverage = false;
    const reconcile = async () => {
      const changed = await excludeFailures(result, options.failureExclusions, config.suite, config.progress);
      if (reconciled && !changed) return result;
      reconciled = true;
      const complete = files.length === selection.filter(file => !excluded.has(file)).length;
      if (!result.exitCode && artifacts && complete && !aggregated) {
        const eligible = units.filter(unit => !result.excludedFiles?.includes(unit.id));
        if (eligible.length) {
          await admission.acquire({ signal: config.signal });
          try {
            result.exitCode = await span('coverage-aggregate', () => artifacts.aggregate(eligible, before));
            // The published snapshot can wait for other leaves. Source/domain
            // verification still brackets the aggregate and final acceptance.
            if (!result.exitCode && deferFinal) await span('coverage-source-verification', artifacts.verifySources);
          }
          finally { admission.release(); }
        }
        aggregated = true;
      }
      saveCoverage = !result.exitCode && artifacts && complete && !result.excluded;
      if (!result.exitCode && !deferFinal) {
        await verify();
        if (saveCoverage) await artifacts.saveSummary(before);
      }
      return result;
    };
    if (!retained) await options.failureExclusions?.close();
    await reconcile();
    if (retained) {
      retained.push({ verify, close, reconcile: options.failureExclusions ? reconcile : undefined,
        ...(contract ? { receipt: { contract, inputs: snapshotDigest(before) } } : {}),
        complete: deferFinal && !result.inputsChanged ? async invocationPassed => {
          if (saveCoverage) await artifacts.saveSummary(before);
          if (invocationPassed) await hints.save();
        } : undefined });
      deferred = true;
    }
    return result;
  } finally {
    try { if (!deferred) await close(); }
    finally {
      if (!options.snapshotContext) await context.close();
      if (!options.admission) admission.close();
    }
    options.signal?.throwIfAborted();
  }
}

export async function reportCoverage(options) {
  const config = await normalizeConfig(options);
  applyExclusions(config, await excludedTests(config.root));
  if (config.coverage === false) return null;
  config.coverage ??= {};
  if (config.coverage.report) config.ignore = [...config.ignore, config.coverage.report, `${config.coverage.report}.*.tmp`];
  const inputs = fileSnapshot({ ...config, files: undefined });
  try {
    const file = config.coverage.report ? resolve(config.root, config.coverage.report) : join(config.cacheDirectory, 'coverage', encodeURIComponent(config.suite), 'latest.json');
    let summary;
    try { summary = JSON.parse(await readFile(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    return { suite: config.suite, minimum: { lines: 80, branches: 80, functions: 80, ...config.coverage.minimum },
      actual: summary?.actual, stale: !summary || !isDeepStrictEqual(summary.definition, config.coverage) || !isDeepStrictEqual(summary.snapshot, await inputs.snapshot()), measuredAt: summary?.measuredAt };
  } finally { await inputs.close(); }
}
