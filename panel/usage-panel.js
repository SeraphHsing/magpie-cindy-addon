(async () => {
  const stats = document.getElementById("stats");
  if (!stats) return;
  try {
    await window.magpie?.ready;
    const summary = await window.magpie?.read?.("usage:summary", { period: "all" });
    if (!summary) {
      stats.textContent = "等待 Magpie 汇总数据…";
      return;
    }
    const reported = summary.reported || {};
    const totalCalls = Number(summary.calls || 0);
    const repCalls = Number(reported.calls || 0);
    const repTokens =
      Number(reported.input || 0) +
      Number(reported.output || 0) +
      Number(reported.cache_read || 0) +
      Number(reported.cache_write || 0);
    const repCost = Number(reported.cost || 0);

    stats.innerHTML = "";
    const items = [
      ["总请求", totalCalls.toLocaleString()],
      ["已补录 (reported)", `${repCalls.toLocaleString()} 次`],
      ["补录 Tokens", repTokens.toLocaleString()],
      ["补录费用", `$${repCost.toFixed(2)}`],
    ];
    for (const [k, v] of items) {
      const span = document.createElement("span");
      span.className = "stat";
      span.innerHTML = `${k}：<b></b>`;
      span.querySelector("b").textContent = v;
      stats.appendChild(span);
    }
  } catch (err) {
    stats.textContent = `读取失败: ${err?.message || err}`;
  }
})();
