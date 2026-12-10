// Obsidian Prism -- Ch25 Composer Draft Persistence Client
// 纯文本草稿跨重启保存：clientId+rev 隔离、用户编辑意图门禁、URL 先变补删与队列级补偿重试
(function (root) {
  'use strict';
  var G = root || (typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : null);
  if (!G) return;
  var dom = (typeof window !== 'undefined' && window && window.__agPrismComposerDraftsDom) ||
    G.__agPrismComposerDraftsDom ||
    (typeof require === 'function' ? require('./composer-drafts-dom.js') : null);
  if (!dom) return;

  var readEditorPlainText = dom.readEditorPlainText, writeEditorPlainText = dom.writeEditorPlainText;
  var stripForSave = dom.stripForSave, isEmptyText = dom.isEmptyText;
  var resolveDraftScopeKey = dom.resolveDraftScopeKey, findComposers = dom.findComposers;

  var BINDING_NAME = '__agPrismComposerDraftsRpc';
  var RPC_TIMEOUT_MS = 6000, DEBOUNCE_MS = 250, DELETE_RETRY_MS = 150, USER_INTENT_WINDOW_MS = 1500;
  var CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  var HISTORY_METHODS = ['pushState', 'replaceState'];
  // @host-compat composerEditor
  var SEND_SEL = '[data-testid="input-send-button"],[data-testid="send-button"],button[aria-label*="Send" i],button[type="submit"]';

  var isFn = function (val) { return typeof val === 'function'; };
  var isStr = function (val) { return typeof val === 'string'; };
  var T = function (fn, ms) { try { return typeof setTimeout === 'function' ? setTimeout(fn, ms) : 0; } catch { return 0; } };
  var CT = function (id) { try { if (id) clearTimeout(id); } catch {} };
  var noop = function () {};

  function buildClientId(nowMs, customId) {
    if (isStr(customId) && CLIENT_ID_RE.test(customId)) return customId;
    var stamp = Math.abs(Math.floor(Number(nowMs()) || 0)).toString(36);
    return (stamp + '_' + (Math.random().toString(36).slice(2, 8) || '0')).slice(0, 64);
  }

  function createBridge(win) {
    var seq = 0, disposed = false, pending = new Map();
    var resolve = function (id, res) {
      var entry = pending.get(Number(id));
      if (!entry) return false;
      pending.delete(Number(id)); CT(entry.timer); entry.resolve(res);
      return true;
    };
    var call = function (action, payload, timeoutMs) {
      if (disposed) return Promise.resolve({ ok: false, error: 'bridge_disposed' });
      var fn = (win && isFn(win[BINDING_NAME])) ? win[BINDING_NAME] : (typeof G[BINDING_NAME] === 'function' ? G[BINDING_NAME] : null);
      if (!isFn(fn)) return Promise.resolve({ ok: false, error: 'bridge_offline' });
      var id = ++seq, ms = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : RPC_TIMEOUT_MS;
      return new Promise(function (resFn) {
        var timer = T(function () { resolve(id, { ok: false, error: 'rpc_timeout' }); }, ms);
        if (timer && timer.unref) timer.unref();
        pending.set(id, { resolve: resFn, timer: timer });
        try { fn(JSON.stringify({ id: id, action: action, payload: payload || {} })); }
        catch (err) { resolve(id, { ok: false, error: 'rpc_throw', message: String((err && err.message) || err) }); }
      });
    };
    var clearPending = function (reason) {
      pending.forEach(function (entry) { CT(entry.timer); try { entry.resolve({ ok: false, error: reason || 'cancelled' }); } catch {} });
      pending.clear();
    };
    return { call: call, resolve: resolve, clearPending: clearPending, dispose: function () { disposed = true; clearPending('bridge_disposed'); }, isDisposed: function () { return disposed; } };
  }

  function classifyKeyDown(ev) {
    if (!ev || ev.isComposing || ev.keyCode === 229 || !isStr(ev.key) || !ev.key) return 0;
    var rawKey = ev.key, lower = rawKey.toLowerCase();
    if (lower === 'backspace' || lower === 'delete') return 2;
    if (ev.ctrlKey || ev.metaKey) {
      if (ev.altKey) return 0;
      if (lower === 'x' || lower === 'z') return 2;
      return (lower === 'v' || lower === 'y') ? 1 : 0;
    }
    if (ev.altKey) return 0;
    return (lower === 'enter' || rawKey.length === 1) ? 1 : 0;
  }

  function isDeletionBeforeInput(ev) {
    var inputType = String((ev && ev.inputType) || '');
    if (/^delete/i.test(inputType) || inputType === 'insertFromCut' || inputType === 'historyUndo' || inputType === 'historyRedo') return true;
    if (inputType === 'insertReplacementText') return !ev || ev.data === '' || ev.data == null;
    return Boolean(ev && 'data' in ev && ev.data === '' && (!inputType || /^insert/i.test(inputType)));
  }

  function createRuntime(env) {
    var opts = env && typeof env === 'object' ? env : {};
    var win = opts.window || opts.win || G;
    var doc = opts.document || opts.doc || (win && win.document) || null;
    if (!doc) return null;

    var nowMs = isFn(opts.now) ? opts.now : function () { return Date.now(); };
    var clientId = buildClientId(nowMs, opts.clientId);
    var ownedBridge = (!opts.bridge && !isFn(opts.call)) ? createBridge(win) : null;
    if (ownedBridge) {
      [win, G].forEach(function (target) {
        if (!target) return;
        try { target.__agPrismComposerDraftsBridge = ownedBridge; } catch {}
        try { target.__agPrismComposerDraftsResolve = ownedBridge.resolve; } catch {}
      });
    }
    var callBridge = function (action, payload, ms) {
      if (isFn(opts.bridge && opts.bridge.call)) return Promise.resolve(opts.bridge.call(action, payload, ms));
      if (isFn(opts.call)) return Promise.resolve(opts.call(action, payload, ms));
      return ownedBridge.call(action, payload, ms);
    };

    var destroyed = false, active = false;
    var instances = new Map(), scopeQueues = new Map(), retryTimers = new Set();
    var globalCleanups = [], mo = null, domBusUnsub = null, routeTimer = 0, patchedHistory = null;
    var nextBindGen = 1, routeEpoch = 0, lastRouteUrl = '';

    function getScopeQueue(scopeKey) {
      var queue = scopeQueues.get(scopeKey);
      if (!queue) { queue = { rev: 0, latestWriteRev: 0, inFlight: 0, tail: Promise.resolve() }; scopeQueues.set(scopeKey, queue); }
      return queue;
    }

    function enqueueScopeOp(scopeKey, isWrite, snapRef, runFn) {
      var queue = getScopeQueue(scopeKey);
      var settle = function () { queue.inFlight = Math.max(0, queue.inFlight - 1); };
      var exec = function () {
        if (destroyed) return Promise.resolve({ ok: false, error: 'destroyed' });
        if (isWrite && snapRef && snapRef.rev < queue.latestWriteRev) return Promise.resolve({ ok: true, skippedStale: true });
        queue.inFlight += 1;
        var raw;
        try { raw = Promise.resolve(runFn()); } catch (err) { raw = Promise.reject(err); }
        return raw.then(function (res) { settle(); return res; }, function (err) { settle(); throw err; });
      };
      var chained = queue.inFlight === 0 ? exec() : queue.tail.catch(noop).then(exec);
      queue.tail = chained.catch(noop);
      return chained;
    }

    function clearRetryTimers() { retryTimers.forEach(CT); retryTimers.clear(); }
    function readRouteUrl() { var loc = dom.safeLocation(win, doc); return loc ? (loc.pathname + loc.search + loc.hash) : ''; }
    function syncUrlEpoch() {
      var curUrl = readRouteUrl();
      if (curUrl === lastRouteUrl) return false;
      lastRouteUrl = curUrl; routeEpoch += 1; return true;
    }
    var cfgOn = function (cfg) { return Boolean(cfg && (cfg.composerDrafts === 'on' || cfg.composerDrafts === true)); };
    function track(bucket, el, type, handler, capture) {
      if (!el || !isFn(el.addEventListener)) return;
      el.addEventListener(type, handler, Boolean(capture));
      bucket.push(function () { try { el.removeEventListener(type, handler, Boolean(capture)); } catch {} });
    }
    function flushCleanups(bucket) { while (bucket.length) { try { bucket.pop()(); } catch {} } }
    function clearDeleteProbe(inst) { CT(inst.deleteTimer); inst.deleteTimer = 0; inst.pendingDeleteProbe = null; }
    function clearDebounce(inst) { CT(inst.debounceTimer); inst.debounceTimer = 0; }
    function hasUserDeleteIntent(inst) {
      return Boolean(inst && (inst.pendingDeleteProbe || (inst.lastUserEditAt > 0 && (nowMs() - inst.lastUserEditAt) <= USER_INTENT_WINDOW_MS)));
    }
    function makeSnap(scopeKey, text, empty) {
      return { scopeKey: scopeKey, text: text, empty: empty, updatedAt: nowMs(), consumed: false };
    }
    function scheduleMicroAndTimer(inst, timerKey, delayMs, fn) {
      CT(inst[timerKey]);
      Promise.resolve().then(fn);
      inst[timerKey] = T(function () { inst[timerKey] = 0; fn(); }, delayMs);
    }

    function applyConfirmedWrite(inst, snap) {
      if (!inst || inst.disposed) return;
      inst.lastConfirmedText = snap.empty ? '' : snap.text;
      inst.knownHasDraft = !snap.empty;
      if (inst.dirtySnapshot === snap) inst.dirty = false;
    }
    function markSnapDirty(inst, snap, queue, targetRev) {
      if (targetRev !== queue.latestWriteRev || !inst || inst.disposed) return;
      snap.consumed = false;
      if (!inst.dirtySnapshot || inst.dirtySnapshot === snap) { inst.dirty = true; inst.dirtySnapshot = snap; }
    }

    function scheduleDeleteRetry(inst, snap, queue, payload, targetRev) {
      if (snap.retried || destroyed || queue.latestWriteRev !== targetRev) return;
      snap.retried = true;
      var timerId = 0;
      timerId = T(function () {
        if (timerId) retryTimers.delete(timerId);
        if (destroyed || queue.latestWriteRev !== targetRev) return;
        runWriteRpc(inst, snap, queue, 'drafts-delete', payload, targetRev);
      }, DELETE_RETRY_MS);
      if (timerId) { if (timerId.unref) timerId.unref(); retryTimers.add(timerId); }
    }

    function runWriteRpc(inst, snap, queue, action, payload, targetRev) {
      snap.consumed = true;
      var onFail = function () {
        if (targetRev !== queue.latestWriteRev) return;
        if (snap.empty && !snap.retried && !destroyed) scheduleDeleteRetry(inst, snap, queue, payload, targetRev);
        else markSnapDirty(inst, snap, queue, targetRev);
      };
      return enqueueScopeOp(snap.scopeKey, true, { rev: targetRev }, function () {
        return callBridge(action, payload);
      }).then(function (res) {
        if (targetRev !== queue.latestWriteRev) return;
        if (res && res.ok !== false && res.stale !== true) { applyConfirmedWrite(inst, snap); return; }
        if (res && res.stale === true) return;
        onFail();
      }).catch(onFail);
    }

    function commitSnapshot(inst, snap) {
      if (!snap || !snap.scopeKey || snap.consumed || destroyed) return;
      if ((!snap.empty && snap.text === inst.lastConfirmedText && !inst.dirty) || (snap.empty && inst.lastConfirmedText === '' && !inst.dirty && !inst.knownHasDraft)) return;
      var queue = getScopeQueue(snap.scopeKey), targetRev = ++queue.rev;
      snap.rev = targetRev; queue.latestWriteRev = targetRev;
      var action = snap.empty ? 'drafts-delete' : 'drafts-upsert';
      var payload = snap.empty
        ? { scopeKey: snap.scopeKey, clientId: clientId, rev: targetRev }
        : { scopeKey: snap.scopeKey, text: snap.text, updatedAt: snap.updatedAt || nowMs(), clientId: clientId, rev: targetRev };
      runWriteRpc(inst, snap, queue, action, payload, targetRev);
    }

    function canCommitEmptyDelete(inst) {
      if (destroyed || !active || !inst || inst.disposed || inst.isApplying) return false;
      if (inst.dirtySnapshot && inst.dirtySnapshot.empty && inst.dirtySnapshot.consumed) return false;
      if (!inst.boundScopeKey || !inst.editor || inst.editor.isConnected === false) return false;
      if (routeEpoch !== inst.boundEpoch || getLiveScope(inst) !== inst.boundScopeKey) return false;
      if (!hasUserDeleteIntent(inst) || !isEmptyText(readEditorPlainText(inst.editor))) return false;
      return Boolean(inst.pendingDeleteProbe || inst.lastConfirmedText !== '' || inst.dirty || inst.knownHasDraft);
    }

    function flushInstance(inst) {
      if (!inst) return;
      clearDebounce(inst);
      if (canCommitEmptyDelete(inst)) { clearDeleteProbe(inst); commitDeleteScope(inst, inst.boundScopeKey); return; }
      if (inst.dirty && inst.dirtySnapshot && inst.dirtySnapshot.scopeKey === inst.boundScopeKey) commitSnapshot(inst, inst.dirtySnapshot);
    }

    function getLiveScope(inst) { return inst && inst.editor ? resolveDraftScopeKey(doc, win, inst.rootEl, inst.editor, instances.size || 1) : null; }
    function ensureFreshBinding(inst) {
      if (!inst || destroyed || !active) return null;
      var curLive = getLiveScope(inst);
      if (curLive && curLive !== inst.boundScopeKey) { refreshTargets(); return instances.get(inst.editor) || null; }
      return inst;
    }

    function scheduleInstanceSave(inst) {
      inst = ensureFreshBinding(inst);
      if (destroyed || !active || !inst || inst.disposed || inst.isApplying) return;
      var text = stripForSave(readEditorPlainText(inst.editor));
      if (nowMs() < inst.suppressEchoUntil && text === inst.lastConfirmedText) return;
      inst.suppressEchoUntil = 0; inst.lastUserEditAt = nowMs();
      var empty = isEmptyText(text);
      if (!empty) clearDeleteProbe(inst);
      if (inst.submitIntent && inst.submitIntent.ed === inst.editor && inst.submitIntent.scopeKey === inst.boundScopeKey && inst.submitIntent.gen === inst.bindGen) {
        if (empty) inst.submitIntent.clearedToEmpty = true;
        else if ((nowMs() - inst.submitIntent.at) > 50) inst.submitIntent = null;
      }
      var snap = makeSnap(inst.boundScopeKey, text, empty);
      inst.dirty = true; inst.dirtySnapshot = snap; clearDebounce(inst);
      if (empty) { clearDeleteProbe(inst); commitSnapshot(inst, snap); return; }
      inst.debounceTimer = T(function () { inst.debounceTimer = 0; commitSnapshot(inst, snap); }, DEBOUNCE_MS);
    }

    function commitDeleteScope(inst, scopeKey) {
      clearDebounce(inst);
      var snap = makeSnap(scopeKey, '', true);
      inst.dirty = true; inst.dirtySnapshot = snap;
      commitSnapshot(inst, snap);
    }

    function deleteScopeImmediately(inst, scopeKey) {
      if (!inst || !scopeKey || destroyed || inst.submitDeletedScope === scopeKey) return;
      inst.submitDeletedScope = scopeKey; commitDeleteScope(inst, scopeKey);
    }

    function verifyEmptyAfterDelete(inst, probe) {
      if (!probe || !probe.hadNonEmptyText || destroyed || !active || !inst || inst.disposed || inst.isApplying) return;
      if (inst.pendingDeleteProbe !== probe || inst.editor !== probe.ed || inst.editor.isConnected === false) return;
      if (inst.bindGen !== probe.gen || inst.boundScopeKey !== probe.scope || routeEpoch !== probe.epoch) return;
      if (getLiveScope(inst) !== probe.scope) return;
      if (!isEmptyText(readEditorPlainText(inst.editor)) || (inst.lastConfirmedText === '' && !inst.dirty && !inst.knownHasDraft)) return;
      inst.pendingDeleteProbe = null; commitDeleteScope(inst, probe.scope);
    }

    function scheduleDeleteProbe(inst) {
      if (destroyed || !active || !inst || inst.disposed || inst.isApplying) return;
      if (isEmptyText(readEditorPlainText(inst.editor))) return;
      var expectedScope = getLiveScope(inst) || inst.boundScopeKey, expectedGen = inst.bindGen, expectedEpoch = routeEpoch;
      if (!expectedScope || expectedScope !== inst.boundScopeKey) return;
      clearDebounce(inst);
      var probe = { ed: inst.editor, scope: expectedScope, gen: expectedGen, epoch: expectedEpoch, hadNonEmptyText: true };
      inst.pendingDeleteProbe = probe;
      scheduleMicroAndTimer(inst, 'deleteTimer', 25, function () { verifyEmptyAfterDelete(inst, probe); });
    }

    function isConfirmedHomeRedirect(inst, expectedScope, nextScope, edCleared) {
      var si = inst && inst.submitIntent;
      return Boolean(
        si && expectedScope && expectedScope.indexOf('home:') === 0 && nextScope && nextScope.indexOf('c:') === 0 &&
        si.ed === inst.editor && si.scopeKey === expectedScope && si.gen === inst.bindGen &&
        si.hadNonEmptyText === true && (edCleared || si.clearedToEmpty) && (nowMs() - si.at) <= 1200
      );
    }

    function verifySubmitCleared(inst, expectedScope, expectedGen) {
      if (destroyed || !active || !inst || inst.disposed) return;
      if (inst.boundScopeKey !== expectedScope || (expectedGen && inst.bindGen !== expectedGen)) return;
      var edEmpty = isEmptyText(readEditorPlainText(inst.editor));
      if (edEmpty && inst.submitIntent && inst.submitIntent.scopeKey === expectedScope && inst.submitIntent.gen === expectedGen) {
        inst.submitIntent.clearedToEmpty = true;
      }
      var curLive = getLiveScope(inst);
      if (curLive && curLive !== expectedScope) {
        if (isConfirmedHomeRedirect(inst, expectedScope, curLive, edEmpty)) deleteScopeImmediately(inst, expectedScope);
        refreshTargets(); return;
      }
      if (edEmpty) deleteScopeImmediately(inst, expectedScope);
    }

    var seenSubmitEvents = typeof WeakSet === 'function' ? new WeakSet() : null;
    function onSubmitIntent(inst, ev) {
      if (!ev || !inst || inst.disposed || (seenSubmitEvents && seenSubmitEvents.has(ev))) return;
      if (ev.type === 'keydown') {
        if (ev.key !== 'Enter' || ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey || ev.isComposing || ev.keyCode === 229) return;
        if (ev.target && ev.target !== inst.editor && !(inst.editor.contains && inst.editor.contains(ev.target))) return;
      }
      if (seenSubmitEvents) { try { seenSubmitEvents.add(ev); } catch {} }
      inst = ensureFreshBinding(inst);
      if (!inst || inst.disposed) return;
      var expectedScope = inst.boundScopeKey, expectedGen = inst.bindGen;
      var hadNonEmpty = !isEmptyText(stripForSave(readEditorPlainText(inst.editor)));
      inst.submitIntent = hadNonEmpty ? { ed: inst.editor, scopeKey: expectedScope, gen: expectedGen, hadNonEmptyText: true, clearedToEmpty: false, at: nowMs() } : null;
      inst.submitDeletedScope = '';
      scheduleMicroAndTimer(inst, 'submitTimer', 30, function () { verifySubmitCleared(inst, expectedScope, expectedGen); });
    }

    function canLoadDraft(inst, includeFailed) {
      var st = inst && inst.loadState;
      return Boolean(inst && inst.boundScopeKey && (st === 'idle' || (includeFailed && st === 'failed')) &&
        !inst.dirty && !inst.isApplying && isEmptyText(readEditorPlainText(inst.editor)));
    }

    function loadInstanceDraft(inst) {
      if (!inst || !inst.boundScopeKey || destroyed || !active || inst.disposed || inst.loadState === 'loading') return;
      var reqScope = inst.boundScopeKey, reqGen = inst.bindGen, reqEpoch = routeEpoch;
      inst.loadState = 'loading';
      enqueueScopeOp(reqScope, false, null, function () { return callBridge('drafts-load', { scopeKey: reqScope }); }).then(function (res) {
        if (destroyed || !active || inst.disposed || inst.bindGen !== reqGen) return;
        var curLive = getLiveScope(inst);
        if (routeEpoch !== reqEpoch || (curLive && curLive !== reqScope)) { inst.loadState = 'idle'; refreshTargets(); return; }
        if (!res || res.ok === false) { inst.loadState = 'failed'; return; }
        var text = isStr(res.text) ? res.text : '';
        if (!text || inst.boundScopeKey !== reqScope || inst.dirty || inst.isApplying || !isEmptyText(readEditorPlainText(inst.editor))) {
          inst.loadState = 'loaded'; return;
        }
        inst.isApplying = true;
        var wroteOk = false;
        try { wroteOk = Boolean(writeEditorPlainText(win, doc, inst.editor, text)); } catch {} finally { inst.isApplying = false; }
        if (wroteOk) {
          inst.lastConfirmedText = stripForSave(text);
          inst.knownHasDraft = true;
          inst.suppressEchoUntil = nowMs() + 40;
          inst.loadState = 'loaded';
        } else { inst.loadState = 'failed'; }
      }).catch(function () { if (!inst.disposed && inst.bindGen === reqGen) inst.loadState = 'failed'; });
    }

    function unbindInstance(inst, flush) {
      if (!inst) return;
      if (flush) flushInstance(inst);
      inst.disposed = true; inst.pendingDeleteProbe = null;
      CT(inst.debounceTimer); CT(inst.submitTimer); CT(inst.deleteTimer);
      inst.debounceTimer = inst.submitTimer = inst.deleteTimer = 0;
      flushCleanups(inst.cleanups);
      instances.delete(inst.editor);
    }

    function checkEmptiedNow(inst) {
      if (!canCommitEmptyDelete(inst)) return;
      clearDeleteProbe(inst);
      commitDeleteScope(inst, inst.boundScopeKey);
    }

    function mountInstance(rootEl, ed, scopeKey) {
      var inst = {
        rootEl: rootEl, editor: ed, boundScopeKey: scopeKey, bindGen: nextBindGen++, boundEpoch: routeEpoch,
        loadState: 'idle', dirty: false, dirtySnapshot: null, lastConfirmedText: '',
        knownHasDraft: false, suppressEchoUntil: 0, lastUserEditAt: 0,
        debounceTimer: 0, submitTimer: 0, deleteTimer: 0, submitIntent: null, submitDeletedScope: '',
        pendingDeleteProbe: null, isApplying: false, disposed: false, cleanups: [],
      };
      var onInput = function () { if (!inst.isApplying) scheduleInstanceSave(inst); };
      var onKeyDown = function (ev) {
        if (!ev || (ev.target && ev.target !== ed && !(ed.contains && ed.contains(ev.target)))) return;
        var keyKind = classifyKeyDown(ev);
        if (!inst.isApplying && keyKind > 0) inst.lastUserEditAt = nowMs();
        if (keyKind === 2) scheduleDeleteProbe(inst);
        onSubmitIntent(inst, ev);
      };
      var onDocSubmit = function (ev) {
        var target = ev && ev.target;
        if (!ev || (target && rootEl && target !== rootEl && !(rootEl.contains && rootEl.contains(target)) && !(target.contains && target.contains(ed)))) return;
        onSubmitIntent(inst, ev);
      };
      track(inst.cleanups, ed, 'beforeinput', function (ev) {
        if (inst.isApplying) return;
        inst.lastUserEditAt = nowMs();
        if (isDeletionBeforeInput(ev)) scheduleDeleteProbe(inst);
      });
      ['input', 'compositionend', 'paste'].forEach(function (evName) { track(inst.cleanups, ed, evName, onInput); });
      track(inst.cleanups, ed, 'cut', function () {
        if (inst.isApplying) return;
        inst.lastUserEditAt = nowMs(); onInput(); scheduleDeleteProbe(inst);
      });
      track(inst.cleanups, ed, 'keyup', function (ev) {
        if (!ev || (ev.target && ev.target !== ed && !(ed.contains && ed.contains(ev.target)))) return;
        checkEmptiedNow(inst);
      });
      track(inst.cleanups, ed, 'blur', function () { flushInstance(inst); });
      [ed, doc].forEach(function (target) { track(inst.cleanups, target, 'keydown', onKeyDown, true); });
      track(inst.cleanups, doc, 'submit', onDocSubmit, true);
      var EdMO = (win && win.MutationObserver) || G.MutationObserver || null;
      if (isFn(EdMO)) {
        try {
          var edMo = new EdMO(function () { checkEmptiedNow(inst); });
          edMo.observe(ed, { childList: true, subtree: true });
          inst.cleanups.push(function () { try { edMo.disconnect(); } catch {} });
        } catch {}
      }
      if (rootEl) {
        track(inst.cleanups, rootEl, 'click', function (ev) {
          var target = ev && ev.target;
          if (target && target.closest && target.closest(SEND_SEL)) onSubmitIntent(inst, ev);
        }, true);
        track(inst.cleanups, rootEl, 'submit', function (ev) { onSubmitIntent(inst, ev); }, true);
      }
      instances.set(ed, inst);
      loadInstanceDraft(inst);
      return inst;
    }

    function refreshTargets() {
      if (destroyed || !active) return;
      syncUrlEpoch();
      var pairs = findComposers(doc), nextMap = new Map(), firstConvScope = '';
      for (var idx = 0; idx < pairs.length; idx++) {
        var sk = resolveDraftScopeKey(doc, win, pairs[idx].rootEl, pairs[idx].editor, pairs.length);
        if (sk) {
          nextMap.set(pairs[idx].editor, { rootEl: pairs[idx].rootEl, scopeKey: sk });
          if (!firstConvScope && sk.indexOf('c:') === 0) firstConvScope = sk;
        }
      }
      var scopeChanged = false;
      instances.forEach(function (inst, ed) {
        var next = nextMap.get(ed);
        if (!next || next.scopeKey !== inst.boundScopeKey || ed.isConnected === false) {
          if (next && next.scopeKey !== inst.boundScopeKey) scopeChanged = true;
          var oldScope = inst.boundScopeKey, targetScope = (next && next.scopeKey) || firstConvScope;
          if (isConfirmedHomeRedirect(inst, oldScope, targetScope, isEmptyText(readEditorPlainText(ed)))) {
            unbindInstance(inst, false); deleteScopeImmediately(inst, oldScope);
          } else { unbindInstance(inst, true); }
        } else { inst.rootEl = next.rootEl; }
      });
      if (scopeChanged) routeEpoch += 1;
      nextMap.forEach(function (info, ed) {
        var existing = instances.get(ed);
        if (!existing) mountInstance(info.rootEl, ed, info.scopeKey);
        else if (canLoadDraft(existing, false)) loadInstanceDraft(existing);
      });
    }

    function flushAllDirty() { instances.forEach(flushInstance); }
    function onVisibility() { try { if (doc.visibilityState === 'hidden' || doc.hidden === true) flushAllDirty(); } catch {} }
    function scheduleDomRefresh() { CT(routeTimer); routeTimer = T(function () { routeTimer = 0; if (!destroyed && active) refreshTargets(); }, 30); }

    function onRouteChange() {
      instances.forEach(function (inst) {
        if (inst.pendingDeleteProbe && inst.pendingDeleteProbe.scope === inst.boundScopeKey &&
            !inst.disposed && !inst.isApplying && inst.editor && inst.editor.isConnected !== false &&
            isEmptyText(readEditorPlainText(inst.editor))) {
          commitDeleteScope(inst, inst.boundScopeKey);
        }
        clearDeleteProbe(inst);
      });
      syncUrlEpoch();
      scheduleDomRefresh();
    }

    function patchHistory() {
      if (patchedHistory) return;
      var H = (win && win.history) || null;
      if (!H) return;
      var orig = {}, wrapped = {}, rec = { history: H, orig: orig, wrapped: wrapped, active: true };
      HISTORY_METHODS.forEach(function (name) {
        var fn = H[name];
        if (!isFn(fn)) return;
        orig[name] = fn;
        var wrappedFn = function () {
          var ret = fn.apply(H, arguments);
          if (rec.active && !destroyed && active) onRouteChange();
          return ret;
        };
        try { H[name] = wrappedFn; if (H[name] === wrappedFn) wrapped[name] = wrappedFn; } catch {}
      });
      patchedHistory = rec;
    }

    function restoreHistory() {
      try {
        if (patchedHistory && patchedHistory.history) {
          patchedHistory.active = false;
          var H = patchedHistory.history;
          HISTORY_METHODS.forEach(function (name) {
            if (patchedHistory.wrapped[name] && H[name] === patchedHistory.wrapped[name]) H[name] = patchedHistory.orig[name];
          });
        }
      } catch {}
      patchedHistory = null;
    }

    function subscribeDom() {
      if (destroyed || domBusUnsub) return;
      var bus = (win && (win.__agPrismDomBus || win.__agDomBus)) || G.__agPrismDomBus || null;
      if (bus && isFn(bus.subscribe)) {
        try {
          domBusUnsub = bus.subscribe('composer-drafts-dom', scheduleDomRefresh, {
            doc: doc, win: win, priority: 'low', throttleMs: 120, ignoreEditor: true,
            observeOptions: { childList: true, subtree: true },
          });
          return;
        } catch { domBusUnsub = null; }
      }
      var MO = (win && win.MutationObserver) || G.MutationObserver || null;
      if (!MO) return;
      try {
        mo = new MO(scheduleDomRefresh);
        mo.observe((doc.documentElement || doc.body), { childList: true, subtree: true });
        domBusUnsub = function () { try { mo && mo.disconnect(); } catch {} mo = null; };
      } catch { mo = null; }
    }

    function retryPendingLoad() {
      if (destroyed || !active) return 0;
      refreshTargets();
      var retried = 0;
      instances.forEach(function (inst) { if (canLoadDraft(inst, true)) { retried += 1; loadInstanceDraft(inst); } });
      return retried;
    }

    function start() {
      active = true; lastRouteUrl = readRouteUrl();
      ['pagehide', 'beforeunload'].forEach(function (evName) { track(globalCleanups, win, evName, flushAllDirty); });
      track(globalCleanups, doc, 'visibilitychange', onVisibility);
      ['popstate', 'hashchange'].forEach(function (evName) { track(globalCleanups, win, evName, onRouteChange); });
      subscribeDom(); patchHistory(); refreshTargets();
    }

    function stop() {
      active = false;
      instances.forEach(function (inst) { unbindInstance(inst, true); });
      clearRetryTimers(); flushCleanups(globalCleanups);
      if (domBusUnsub) { try { domBusUnsub(); } catch {} domBusUnsub = null; }
      if (mo) { try { mo.disconnect(); } catch {} mo = null; }
      CT(routeTimer); routeTimer = 0; restoreHistory();
    }

    function sync(nextCfg) {
      if (destroyed) return getStatus();
      var cfg = nextCfg || opts.config || null;
      if (cfg && !cfgOn(cfg)) { stop(); return getStatus(); }
      if (!active) start(); else retryPendingLoad();
      return getStatus();
    }

    function getStatus() { return { status: destroyed ? 'destroyed' : (active ? 'active' : 'idle') }; }
    function getDebugState() {
      var keys = [];
      instances.forEach(function (inst) { keys.push(inst.boundScopeKey); });
      return { destroyed: destroyed, status: getStatus().status, active: active, clientId: clientId, scopeKey: keys[0] || '', scopeKeys: keys, hasTarget: instances.size > 0, instanceCount: instances.size };
    }
    function destroy() {
      if (destroyed) return;
      stop(); destroyed = true; scopeQueues.clear();
      if (ownedBridge) ownedBridge.dispose();
    }

    if ((opts.config && cfgOn(opts.config)) || opts.enabled) start();
    return {
      sync: sync, destroy: destroy, retryPendingLoad: retryPendingLoad, getStatus: getStatus, getDebugState: getDebugState,
      refreshTarget: function () { if (!destroyed && active) refreshTargets(); return getDebugState(); },
      __prismCodeHash: '',
    };
  }

  createRuntime.mountComposerDrafts = createRuntime;
  G.__agPrismComposerDraftsFactory = createRuntime;
  if (typeof window !== 'undefined' && window && window !== G) window.__agPrismComposerDraftsFactory = createRuntime;
  if (typeof module === 'object' && module.exports) {
    module.exports = {
      createRuntime: createRuntime, resolveDraftScopeKey: resolveDraftScopeKey,
      readEditorPlainText: readEditorPlainText, writeEditorPlainText: writeEditorPlainText,
      findComposer: dom.findComposer, findComposers: findComposers,
      isEmptyText: isEmptyText, sanitizeScopeId: dom.sanitizeScopeId,
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
