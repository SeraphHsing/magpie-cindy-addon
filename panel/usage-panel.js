(async () => {
  const stats = document.getElementById("stats");
  if (!stats) return;
  try {
    await window.magpie?.ready;
    const summary = await window.magpie?.read?.("usage:summary", { period: "30d" });
    if (!summary) {
      stats.textContent = "等待 Magpie 汇总数据…";
      return;
    }
    const calls = Number(summary.calls || 0);
    const totalTokens =
      Number(summary.input || 0) +
      Number(summary.output || 0) +
      Number(summary.cacheRead || 0);
    const cost = Number(summary.cost || 0);

    stats.innerHTML = "";
    const items = [
      ["近 30 天总请求", calls.toLocaleString()],
      ["近 30 天 Tokens", totalTokens.toLocaleString()],
      ["近 30 天估算费用", `$${cost.toFixed(2)}`],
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
