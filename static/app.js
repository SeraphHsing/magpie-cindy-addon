(() => {
  const KEY = window.__KEY__ || "";
  const $ = (id) => document.getElementById(id);

  let l2Items = [];
  const selected = new Set();
  let busy = false;

  function fmtNum(n) {
    return Number(n || 0).toLocaleString();
  }

  function fmtTime(iso) {
    if (!iso) return "尚未运行";
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
  }

  let keyAccepted = false;
  let reloading = false;
  function reloadForKey() {
    if (reloading) return true;
    try {
      const u = new URL(location.href);
      if (u.searchParams.has("reauth") && !keyAccepted) return false;
      u.searchParams.set("reauth", String(Date.now()));
      reloading = true;
      location.replace(u.href);
      return true;
    } catch {
      return false;
    }
  }

  async function api(url, opts = {}) {
    const headers = {
      "x-cindy-addon-key": KEY,
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(opts.headers || {}),
    };
    const res = await fetch(url, {
      ...opts,
      headers,
    });
    if (res.status === 401 && reloadForKey()) {
      return new Promise(() => {});
    }
    if (res.ok) keyAccepted = true;
    const data = await res.json();
    if (!res.ok && !data.error) {
      throw new Error(`HTTP ${res.status}`);
    }
    return data;
  }

  function setBanner(text, ok = true) {
    const el = $("l2Banner");
    if (!text) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    el.className = `banner ${ok ? "ok" : "bad"}`;
    el.textContent = text;
  }

  function updateCommitBtn() {
    const btn = $("btnCommitL2");
    btn.textContent = `确认写入选中项 (${selected.size})`;
    btn.disabled = busy || selected.size === 0;
  }

  function hideCommitConfirm() {
    const bar = $("l2Confirm");
    if (bar) bar.hidden = true;
  }

  function setBusy(flag) {
    busy = Boolean(flag);
    for (const id of ["btnDryL1", "btnSyncL1", "btnRescanL1", "btnPreviewL2", "btnRefresh"]) {
      const el = $(id);
      if (el) el.disabled = busy;
    }
    updateCommitBtn();
  }

  function renderL2Rows() {
    const body = $("l2Body");
    body.innerHTML = "";
    if (l2Items.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 8;
      td.className = "empty";
      td.textContent = "本机账本与 Cindy daily_model_usage 一致，无待补正差额。";
      tr.appendChild(td);
      body.appendChild(tr);
      updateCommitBtn();
      return;
    }

    for (const item of l2Items) {
      const tr = document.createElement("tr");

      const tdChk = document.createElement("td");
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.checked = selected.has(item.key);
      chk.addEventListener("change", () => {
        if (chk.checked) selected.add(item.key);
        else selected.delete(item.key);
        hideCommitConfirm();
        updateCommitBtn();
      });
      tdChk.appendChild(chk);

      const tdDay = document.createElement("td");
      tdDay.textContent = item.day;

      const tdAgent = document.createElement("td");
      tdAgent.textContent = item.agent;

      const tdModel = document.createElement("td");
      tdModel.className = "mono";
      tdModel.textContent = item.model;

      const tdCindy = document.createElement("td");
      tdCindy.className = "num";
      tdCindy.textContent = fmtNum(item.cindy.total);

      const tdMagpie = document.createElement("td");
      tdMagpie.className = "num";
      tdMagpie.textContent = fmtNum(item.magpie.total);

      const tdDelta = document.createElement("td");
      tdDelta.className = "num";
      tdDelta.textContent =
        `${fmtNum(item.delta.total)} (` +
        `${fmtNum(item.delta.in)} / ${fmtNum(item.delta.out)} / ${fmtNum(item.delta.cache_read)})`;

      const tdCost = document.createElement("td");
      tdCost.className = "num";
      tdCost.textContent = item.delta.costUsd > 0 ? `$${item.delta.costUsd.toFixed(4)}` : "-";

      tr.append(tdChk, tdDay, tdAgent, tdModel, tdCindy, tdMagpie, tdDelta, tdCost);
      body.appendChild(tr);
    }
    updateCommitBtn();
  }

  async function refreshStatus() {
    try {
      const s = await api("./api/status", { method: "GET" });
      if (!s?.ok || !s.config || !s.state) {
        throw new Error(s?.error || "状态响应无效");
      }
      const { config, state } = s;
      $("cardMachine").textContent = config.machineId;
      $("cardGateway").textContent = state.gatewayUrl || "等待首次探测";
      $("cardAccepted").textContent = `已写入 ${fmtNum(state.totals.accepted)} 条`;
      $("cardSyncTime").textContent = state.lastError
        ? `上次错误: ${state.lastError}`
        : `上次: 新增 ${fmtNum(state.totals.lastBatchAccepted ?? 0)} / 去重 ${fmtNum(state.totals.lastBatchDuplicates ?? 0)} · ${fmtTime(state.lastSuccessAt)}`;
      $("cardDbs").textContent = `${config.dbFiles.length} 个库 / ${config.syncIntervalSec}s`;
      $("cardCindyDir").textContent = config.cindyDir;

      const logsEl = $("logList");
      logsEl.innerHTML = "";
      if (!state.logs.length) {
        const li = document.createElement("li");
        li.textContent = "暂无同步记录";
        logsEl.appendChild(li);
      } else {
        for (const l of state.logs) {
          const li = document.createElement("li");
          const ts = document.createElement("span");
          ts.className = "mono";
          ts.textContent = fmtTime(l.t);
          const lvl = document.createElement("span");
          lvl.className = `lvl-${l.level || "info"}`;
          lvl.textContent = String(l.level || "info").toUpperCase();
          const msg = document.createElement("span");
          msg.textContent = l.message;
          li.append(ts, lvl, msg);
          logsEl.appendChild(li);
        }
      }
    } catch (err) {
      setBanner(`读取状态失败：${err.message}`, false);
    }
  }

  async function runLayer1({ dryRun = false, fullRescan = false } = {}) {
    if (busy) return;
    setBusy(true);
    setBanner(dryRun ? "正在执行 Layer 1 只读预检…" : "正在执行 Layer 1 同步…", true);
    try {
      const res = await api("./api/layer1/sync", {
        method: "POST",
        body: JSON.stringify({ dryRun, fullRescan }),
      });
      const dump = $("previewDump");
      dump.hidden = false;
      dump.textContent = JSON.stringify(res, null, 2);
      if (res.ok) {
        const msg = dryRun
          ? `Layer 1 预检完成：可补录 ${res.breakdown.total} 条（Codex ${res.breakdown.codex} / Aux ${res.breakdown.auxiliary} / Subagent ${res.breakdown.subagent}）`
          : `Layer 1 同步完成：新写入 ${res.ingest?.accepted || 0} 条，幂等跳过 ${res.ingest?.duplicates || 0} 条`;
        setBanner(msg, true);
      } else {
        setBanner(`Layer 1 失败：${res.error}`, false);
      }
      await refreshStatus();
    } catch (err) {
      setBanner(`Layer 1 请求异常：${err.message}`, false);
    } finally {
      setBusy(false);
    }
  }

  async function previewLayer2({ keepBanner = false } = {}) {
    if (busy) return;
    setBusy(true);
    hideCommitConfirm();
    if (!keepBanner) {
      setBanner("正在拉取本机 Magpie 账本并与 Cindy daily_model_usage 对比…", true);
    }
    try {
      const res = await api("./api/layer2/preview", { method: "GET" });
      if (!res.ok) {
        setBanner(`对比失败：${res.error}`, false);
        return;
      }
      l2Items = res.items || [];
      selected.clear();
      $("chkAllL2").checked = false;
      $("cardGapCount").textContent = `${res.summary.gapRows} 项`;
      $("cardGapTokens").textContent =
        `净缺口 ${fmtNum(res.summary.totalDeltaTokens)} tokens（本机账本 ${fmtNum(res.magpieLocalRowCount)} 行）`;
      renderL2Rows();
      const truncNote = res.ledgerTruncated
        ? "（警告：本机账本超过 30 万行上限，已截断，请调大抓取上限后再提交）"
        : "";
      if (!keepBanner) {
        setBanner(
          `Dry-Run 完成：发现 ${res.summary.gapRows} 项待确认差额（未写入任何记录）${truncNote}`,
          !res.ledgerTruncated,
        );
      }
    } catch (err) {
      setBanner(`Layer 2 对比异常：${err.message}`, false);
    } finally {
      setBusy(false);
    }
  }

  function requestCommitConfirm() {
    if (busy || selected.size === 0) return;
    // Sandboxed iframes without allow-modals silently block window.confirm().
    $("l2ConfirmText").textContent =
      `确定要把选中的 ${selected.size} 项按日差额写入本机 Magpie 账本（usage.jsonl）吗？`;
    $("l2Confirm").hidden = false;
  }

  async function executeCommitLayer2() {
    if (busy || selected.size === 0) return;
    const count = selected.size;
    hideCommitConfirm();
    setBusy(true);
    setBanner(`正在写入选中的 ${count} 项日差额…`, true);
    try {
      const res = await api("./api/layer2/commit", {
        method: "POST",
        body: JSON.stringify({
          selectedKeys: [...selected],
          useCindyCost: $("chkUseCindyCost").checked,
        }),
      });
      if (!res.ok) {
        setBanner(`写入失败：${res.error}`, false);
        return;
      }
      setBanner(
        `已完成写入：处理 ${res.committedItems} 项，新接收 ${res.ingest.accepted} 条，去重 ${res.ingest.duplicates} 条`,
        true,
      );
      await refreshStatus();
      setBusy(false);
      await previewLayer2({ keepBanner: true });
    } catch (err) {
      setBanner(`Layer 2 提交异常：${err.message}`, false);
    } finally {
      setBusy(false);
    }
  }

  $("btnDryL1").addEventListener("click", () => runLayer1({ dryRun: true, fullRescan: true }));
  $("btnSyncL1").addEventListener("click", () => runLayer1({ dryRun: false, fullRescan: false }));
  $("btnRescanL1").addEventListener("click", () => runLayer1({ dryRun: false, fullRescan: true }));
  $("btnPreviewL2").addEventListener("click", () => previewLayer2());
  $("btnCommitL2").addEventListener("click", requestCommitConfirm);
  $("btnConfirmCommit").addEventListener("click", executeCommitLayer2);
  $("btnCancelCommit").addEventListener("click", hideCommitConfirm);
  $("btnRefresh").addEventListener("click", refreshStatus);
  $("chkAllL2").addEventListener("change", (e) => {
    selected.clear();
    if (e.target.checked) {
      for (const item of l2Items) selected.add(item.key);
    }
    hideCommitConfirm();
    renderL2Rows();
  });

  refreshStatus();
})();
