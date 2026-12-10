// Pure read-only Windows storage metadata & live hub probe for offline archival (0 handles, 0 renames, fail-closed)

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const DEFAULT_RECENT_WRITE_MS = 12_000;
const DEFAULT_HUB_RECENT_NO_PORT_MS = 86_400_000;
const DEFAULT_HUB_RECENT_SYNC_MS = 43_200_000;
const DEFAULT_PORT_TIMEOUT_MS = 300;
const VERIFIED_REFUSED_HUB_TTL_MS = 60_000;
const VERIFIED_REFUSED_HUB_MAX_ENTRIES = 256;

const BASE_STORAGE_FILES = [
  'conversation_summaries.db',
  'conversation_summaries.db-wal',
  'conversation_summaries.db-shm',
  'agyhub_summaries_proto.pb',
  'antigravity_state.pbtxt',
];
const CONV_DB_FILE_RE = /\.(?:db|db-wal|db-shm)$/i;

const _verifiedRefusedHubCache = new Map();

export function clearVerifiedRefusedHubCache() {
  _verifiedRefusedHubCache.clear();
}

function pruneExpiredRefusedHubCache(now) {
  for (const [key, cachedAt] of _verifiedRefusedHubCache.entries()) {
    if (!Number.isFinite(cachedAt) || now < cachedAt || now - cachedAt > VERIFIED_REFUSED_HUB_TTL_MS) {
      _verifiedRefusedHubCache.delete(key);
    }
  }
}

function recordVerifiedRefusedHub(cacheKey, now) {
  if (!cacheKey) return;
  pruneExpiredRefusedHubCache(now);
  if (_verifiedRefusedHubCache.has(cacheKey)) {
    _verifiedRefusedHubCache.delete(cacheKey);
  }
  while (_verifiedRefusedHubCache.size >= VERIFIED_REFUSED_HUB_MAX_ENTRIES) {
    const oldestKey = _verifiedRefusedHubCache.keys().next().value;
    if (oldestKey === undefined) break;
    _verifiedRefusedHubCache.delete(oldestKey);
  }
  _verifiedRefusedHubCache.set(cacheKey, now);
}

function isVerifiedRefusedHubCached(cacheKey, now) {
  if (!cacheKey) return false;
  const cachedAt = _verifiedRefusedHubCache.get(cacheKey);
  if (!Number.isFinite(cachedAt)) return false;
  if (now < cachedAt || now - cachedAt > VERIFIED_REFUSED_HUB_TTL_MS) {
    _verifiedRefusedHubCache.delete(cacheKey);
    return false;
  }
  return true;
}

function isNotFoundErr(err) {
  return String(err?.code || '').toUpperCase() === 'ENOENT';
}

function normalizePort(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 0;
}

function isPidAlive(pid, killFn) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    killFn(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function probeStorageFilesSync(convDir, { fsImpl, now, recentWriteWindowMs }) {
  const resolvedConvDir = path.resolve(convDir);
  const baseDir = path.dirname(resolvedConvDir);

  let baseDirSt;
  let convDirSt;
  try {
    baseDirSt = fsImpl.lstatSync(baseDir);
    convDirSt = fsImpl.lstatSync(resolvedConvDir);
  } catch {
    return { busy: true, reason: 'invalid-or-missing-dir' };
  }
  if (
    !baseDirSt ||
    baseDirSt.isSymbolicLink() ||
    !baseDirSt.isDirectory() ||
    !convDirSt ||
    convDirSt.isSymbolicLink() ||
    !convDirSt.isDirectory()
  ) {
    return { busy: true, reason: 'invalid-or-missing-dir' };
  }

  for (const file of BASE_STORAGE_FILES) {
    let st;
    try {
      st = fsImpl.lstatSync(path.join(baseDir, file));
    } catch (err) {
      if (isNotFoundErr(err)) continue;
      return { busy: true, reason: 'probe-exception', file };
    }
    if (st.isSymbolicLink()) return { busy: true, reason: 'symlink-storage-file', file };
    if (!st.isFile()) return { busy: true, reason: 'probe-exception', file };
    if (!Number.isFinite(st.mtimeMs) || now - st.mtimeMs < recentWriteWindowMs) {
      return { busy: true, reason: 'recent-metadata-write', file };
    }
  }

  if (!Number.isFinite(convDirSt.mtimeMs) || now - convDirSt.mtimeMs < recentWriteWindowMs) {
    return { busy: true, reason: 'recent-conv-write', file: path.basename(resolvedConvDir) };
  }

  let entries;
  try {
    entries = fsImpl.readdirSync(resolvedConvDir);
  } catch (err) {
    if (isNotFoundErr(err)) return { busy: true, reason: 'invalid-or-missing-dir' };
    return { busy: true, reason: 'conv-db-probe-error' };
  }

  const walShmFiles = [];
  const dbFiles = [];
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : String(entry?.name || '');
    if (!CONV_DB_FILE_RE.test(name)) continue;
    const full = path.join(resolvedConvDir, name);
    let st;
    try {
      st = fsImpl.lstatSync(full);
    } catch (err) {
      if (isNotFoundErr(err)) continue;
      return { busy: true, reason: 'conv-db-probe-error', file: name };
    }
    if (st.isSymbolicLink()) return { busy: true, reason: 'conv-db-probe-error', file: name };
    if (!st.isFile()) continue;
    if (!Number.isFinite(st.mtimeMs)) return { busy: true, reason: 'conv-db-probe-error', file: name };
    if (/\.db$/i.test(name)) dbFiles.push({ name, mtimeMs: st.mtimeMs });
    else walShmFiles.push({ name, mtimeMs: st.mtimeMs });
  }

  for (const wf of walShmFiles) {
    if (now - wf.mtimeMs < recentWriteWindowMs) {
      return { busy: true, reason: 'recent-conv-write', file: wf.name };
    }
  }

  dbFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const df of dbFiles.slice(0, 5)) {
    if (now - df.mtimeMs < recentWriteWindowMs) {
      return { busy: true, reason: 'recent-conv-write', file: df.name };
    }
  }

  return null;
}

export function sampleStorageSettleSnapshot(convDir, fsImpl = fs) {
  if (!convDir || typeof convDir !== 'string' || !convDir.trim()) return null;
  try {
    const resolvedConvDir = path.resolve(convDir);
    const baseDir = path.dirname(resolvedConvDir);
    const baseDirSt = fsImpl.lstatSync(baseDir);
    const convDirSt = fsImpl.lstatSync(resolvedConvDir);
    if (
      !baseDirSt ||
      baseDirSt.isSymbolicLink() ||
      !baseDirSt.isDirectory() ||
      !convDirSt ||
      convDirSt.isSymbolicLink() ||
      !convDirSt.isDirectory()
    ) {
      return null;
    }

    const baseFiles = {};
    for (const file of BASE_STORAGE_FILES) {
      let st;
      try {
        st = fsImpl.lstatSync(path.join(baseDir, file));
      } catch (err) {
        if (isNotFoundErr(err)) {
          baseFiles[file] = Object.freeze({ exists: false, size: 0, mtimeMs: 0 });
          continue;
        }
        return null;
      }
      if (st.isSymbolicLink() || !st.isFile() || !Number.isFinite(st.mtimeMs)) return null;
      baseFiles[file] = Object.freeze({
        exists: true,
        size: Number.isFinite(Number(st.size)) ? Number(st.size) : 0,
        mtimeMs: Number(st.mtimeMs),
      });
    }

    const entries = fsImpl.readdirSync(resolvedConvDir);
    const convList = [];
    for (const entry of entries) {
      const name = typeof entry === 'string' ? entry : String(entry?.name || '');
      if (!CONV_DB_FILE_RE.test(name)) continue;
      const full = path.join(resolvedConvDir, name);
      let st;
      try {
        st = fsImpl.lstatSync(full);
      } catch {
        return null;
      }
      if (st.isSymbolicLink()) return null;
      if (!st.isFile()) continue;
      if (!Number.isFinite(st.mtimeMs)) return null;
      convList.push({
        name,
        size: Number.isFinite(Number(st.size)) ? Number(st.size) : 0,
        mtimeMs: Number(st.mtimeMs),
      });
    }
    convList.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const convFiles = {};
    for (const item of convList) {
      convFiles[item.name] = Object.freeze({ exists: true, size: item.size, mtimeMs: item.mtimeMs });
    }

    const convDirMtimeMs = Number.isFinite(convDirSt.mtimeMs) ? Number(convDirSt.mtimeMs) : 0;
    const fingerprint = JSON.stringify({ convDirMtimeMs, baseFiles, convFiles });
    return Object.freeze({
      convDirMtimeMs,
      baseFiles: Object.freeze(baseFiles),
      convFiles: Object.freeze(convFiles),
      fingerprint,
    });
  } catch {
    return null;
  }
}

function collectLiveHubCandidatesSync(baseDir, { fsImpl, now, recentWriteWindowMs, killFn, selfPid }) {
  const daemonDir = path.join(baseDir, 'daemon');
  let entries;
  try {
    entries = fsImpl.readdirSync(daemonDir);
  } catch (err) {
    if (isNotFoundErr(err)) return { error: null, candidates: [] };
    return { error: { busy: true, reason: 'probe-exception' }, candidates: [] };
  }

  const candidates = [];
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : String(entry?.name || '');
    if (!/^hub_.*\.json$/i.test(name)) continue;
    const full = path.join(daemonDir, name);
    let st;
    try {
      st = fsImpl.lstatSync(full);
    } catch (err) {
      if (isNotFoundErr(err)) continue;
      return { error: { busy: true, reason: 'probe-exception' }, candidates: [] };
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;

    let rawText;
    try {
      rawText = fsImpl.readFileSync(full, 'utf8');
    } catch (err) {
      if (isNotFoundErr(err)) continue;
      return { error: { busy: true, reason: 'probe-exception' }, candidates: [] };
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      if (!Number.isFinite(st.mtimeMs) || now - st.mtimeMs < recentWriteWindowMs) {
        return { error: { busy: true, reason: 'hub-json-active', file: name }, candidates: [] };
      }
      continue;
    }

    const pid = Number(parsed?.pid);
    if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid) continue;
    if (!isPidAlive(pid, killFn)) continue;

    const httpsPort = normalizePort(parsed?.httpsPort);
    const httpPort = normalizePort(parsed?.httpPort);
    const ports = Array.from(new Set([httpsPort, httpPort].filter((p) => p > 0)));
    const sizeVal = Number.isFinite(Number(st.size)) ? Number(st.size) : 0;
    const cacheKey = `${path.resolve(full)}|${st.mtimeMs}|${sizeVal}|${pid}|${ports.join(',')}`;
    candidates.push({ pid, mtimeMs: st.mtimeMs, ports, cacheKey });
  }
  return { error: null, candidates };
}

function normalizePortProbeResult(res) {
  if (res && typeof res === 'object') {
    if (typeof res.status === 'string') return res.status;
    if (res.refused === true || res.unreachable === true) return 'refused';
    if (res.alive === true || res.connected === true) return 'connected';
  }
  if (res === false) return 'refused';
  if (res === true) return 'connected';
  return 'error';
}

function probeLoopbackPortAsync(port, { probePortFn = null, timeoutMs = DEFAULT_PORT_TIMEOUT_MS } = {}) {
  if (typeof probePortFn === 'function') {
    return Promise.resolve()
      .then(() => probePortFn(port))
      .then((res) => normalizePortProbeResult(res))
      .catch((err) => (err?.code === 'ECONNREFUSED' ? 'refused' : 'error'));
  }
  return new Promise((resolve) => {
    let settled = false;
    let sock = null;
    const done = (status) => {
      if (settled) return;
      settled = true;
      try { sock?.destroy(); } catch {}
      resolve(status);
    };
    try {
      sock = net.connect({ host: '127.0.0.1', port });
      sock.setTimeout(Math.max(50, timeoutMs));
      sock.once('connect', () => done('connected'));
      sock.once('timeout', () => done('timeout'));
      sock.once('error', (err) => done(err?.code === 'ECONNREFUSED' ? 'refused' : 'error'));
    } catch {
      done('error');
    }
  });
}

function resolveProbeCtx(opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const killFn = typeof opts.killFn === 'function' ? opts.killFn : process.kill;
  const selfPid = Number.isInteger(Number(opts.selfPid)) && Number(opts.selfPid) > 0 ? Number(opts.selfPid) : process.pid;
  const rawRecent = opts.recentWriteWindowMs !== undefined && opts.recentWriteWindowMs !== null
    ? opts.recentWriteWindowMs
    : opts.recentWriteMs;
  const recentWriteWindowMs =
    rawRecent !== undefined && rawRecent !== null && Number.isFinite(Number(rawRecent))
      ? Number(rawRecent)
      : DEFAULT_RECENT_WRITE_MS;
  const hubRecentNoPortMs = Number.isFinite(Number(opts.hubRecentNoPortMs))
    ? Number(opts.hubRecentNoPortMs)
    : DEFAULT_HUB_RECENT_NO_PORT_MS;
  const hubRecentSyncMs = Number.isFinite(Number(opts.hubRecentSyncMs))
    ? Number(opts.hubRecentSyncMs)
    : DEFAULT_HUB_RECENT_SYNC_MS;
  const portTimeoutMs = Number.isFinite(Number(opts.portTimeoutMs)) ? Number(opts.portTimeoutMs) : DEFAULT_PORT_TIMEOUT_MS;
  return {
    fsImpl,
    now: nowFn(),
    killFn,
    selfPid,
    recentWriteWindowMs,
    hubRecentNoPortMs,
    hubRecentSyncMs,
    portTimeoutMs,
  };
}

export function probeWindowsStorageBusySync(convDir, opts = {}) {
  if (!convDir || typeof convDir !== 'string' || !convDir.trim()) {
    return { busy: true, reason: 'missing-conv-dir' };
  }
  try {
    const ctx = resolveProbeCtx(opts);
    const fileHit = probeStorageFilesSync(convDir, ctx);
    if (fileHit) return fileHit;

    const baseDir = path.dirname(path.resolve(convDir));
    const { error, candidates } = collectLiveHubCandidatesSync(baseDir, ctx);
    if (error) return error;

    const probePortSyncFn = typeof opts.probePortSyncFn === 'function' ? opts.probePortSyncFn : null;
    for (const cand of candidates) {
      if (probePortSyncFn && cand.ports.length > 0) {
        for (const port of cand.ports) {
          let status = 'error';
          try {
            status = normalizePortProbeResult(probePortSyncFn(port));
          } catch (err) {
            status = err?.code === 'ECONNREFUSED' ? 'refused' : 'error';
          }
          if (status !== 'refused') return { busy: true, reason: 'hub-alive', pid: cand.pid, port };
        }
        continue;
      }
      if (!probePortSyncFn && cand.ports.length > 0 && isVerifiedRefusedHubCached(cand.cacheKey, ctx.now)) {
        continue;
      }
      if (ctx.hubRecentSyncMs > 0 && ctx.now - cand.mtimeMs < ctx.hubRecentSyncMs) {
        return { busy: true, reason: 'hub-pid-recent-alive', pid: cand.pid };
      }
    }
    return { busy: false, reason: 'clear' };
  } catch {
    return { busy: true, reason: 'probe-exception' };
  }
}

export async function probeWindowsStorageBusyAsync(convDir, opts = {}) {
  if (!convDir || typeof convDir !== 'string' || !convDir.trim()) {
    return { busy: true, reason: 'missing-conv-dir' };
  }
  try {
    const ctx = resolveProbeCtx(opts);
    const fileHit = probeStorageFilesSync(convDir, ctx);
    if (fileHit) return fileHit;

    const baseDir = path.dirname(path.resolve(convDir));
    const { error, candidates } = collectLiveHubCandidatesSync(baseDir, ctx);
    if (error) return error;

    const probePortFn = typeof opts.probePortFn === 'function' ? opts.probePortFn : null;
    for (const cand of candidates) {
      if (cand.ports.length > 0) {
        for (const port of cand.ports) {
          const status = await probeLoopbackPortAsync(port, { probePortFn, timeoutMs: ctx.portTimeoutMs });
          if (status !== 'refused') return { busy: true, reason: 'hub-alive', pid: cand.pid, port };
        }
        recordVerifiedRefusedHub(cand.cacheKey, ctx.now);
        continue;
      }
      if (ctx.hubRecentNoPortMs > 0 && ctx.now - cand.mtimeMs < ctx.hubRecentNoPortMs) {
        return { busy: true, reason: 'hub-pid-alive-no-port', pid: cand.pid };
      }
    }
    return { busy: false, reason: 'clear' };
  } catch {
    return { busy: true, reason: 'probe-exception' };
  }
}
