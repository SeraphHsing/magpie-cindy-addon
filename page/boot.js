(async () => {
  const DEFAULT_PORT = 3468;
  const words = {
    en: {
      title: "Cindy Usage Sync",
      ready: "Service located, opening dashboard…",
      readyLocal: "Ready — opening local dashboard…",
      nobridge: "No host bridge — opening local dashboard…",
      err: (m) => `Bridge error: ${m} — falling back to local…`,
    },
    zh: {
      title: "Cindy 用量同步",
      ready: "已定位同步服务，正在进入控制台…",
      readyLocal: "已就绪，正在打开本机控制台…",
      nobridge: "未检测到宿主桥接，直接打开本机控制台…",
      err: (m) => `桥接响应异常：${m} —— 回退到本机端口…`,
    },
  };
  let lang = String(navigator.language || "zh").toLowerCase().startsWith("zh") ? "zh" : "en";
  let port = DEFAULT_PORT;
  let theme = "";
  const bar = document.getElementById("bar");
  const msg = document.getElementById("msg");
  const setBar = (pct, bad) => {
    if (!bar) return;
    bar.style.width = `${pct}%`;
    bar.parentElement?.classList.toggle("bad", !!bad);
  };
  const say = (text, bad) => {
    if (!msg) return;
    msg.textContent = text;
    msg.classList.toggle("bad", !!bad);
  };

  setBar(20);
  const creep = setInterval(() => {
    const cur = parseFloat(bar?.style.width || "20");
    setBar(Math.min(45, cur + 3));
  }, 300);

  let service = "";
  let bridgeErr = "";
  const hasBridge = !!window.magpie;
  try {
    const current = await window.magpie?.ready;
    if (current) {
      if (typeof current.lang === "string" && current.lang) {
        lang = current.lang.toLowerCase().startsWith("zh") ? "zh" : "en";
      }
      if (typeof current.dark === "boolean") {
        theme = current.dark ? "dark" : "light";
      }
    }
  } catch (e) {
    bridgeErr = e?.message || "bridge handshake failed";
  }

  try {
    const opts = await window.magpie?.options?.get?.();
    const n = Number(opts?.port);
    if (Number.isInteger(n) && n > 0 && n < 65536) port = n;
  } catch {}

  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && (/^https?:\/\//i.test(s) || (s.startsWith("/") && !s.startsWith("//")))) {
      service = s;
    }
  } catch {}

  clearInterval(creep);
  const w = words[lang];
  document.title = w.title;
  const heading = document.querySelector(".box b");
  if (heading) heading.textContent = w.title;

  if (bridgeErr) {
    setBar(35, true);
    say(w.err(bridgeErr), true);
  } else if (!hasBridge) {
    setBar(75);
    say(w.nobridge);
  } else {
    setBar(80);
    say(service ? w.ready : w.readyLocal);
  }

  let target = service || `http://127.0.0.1:${port}/`;
  try {
    const u = new URL(target, location.href);
    u.searchParams.set("lang", lang);
    if (theme) u.searchParams.set("theme", theme);
    target = u.href;
  } catch {
    target += `${target.includes("?") ? "&" : "?"}lang=${lang}${theme ? `&theme=${theme}` : ""}`;
  }

  document.getElementById("go")?.setAttribute("content", `0;url=${target}`);
  setTimeout(() => {
    try { location.replace(target); } catch {}
  }, 250);
})();
