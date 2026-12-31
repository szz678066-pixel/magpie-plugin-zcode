// magpie-isolated-chrome-login v1 — 独立 Google Chrome 登录/授权窗口（绝不使用默认浏览器/Edge）
// 纯 Node 内置模块 + 全局 WebSocket（Bun/Node22+ 内置），无第三方依赖。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

export function chromeCandidates() {
  if (process.platform !== "win32") {
    return process.platform === "darwin"
      ? [{ name: "Chrome", path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" }]
      : [{ name: "Chrome", path: "/usr/bin/google-chrome" }, { name: "Chromium", path: "/usr/bin/chromium" }];
  }
  const pf = process.env.PROGRAMFILES || "C:\\Program Files";
  const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
  const local = process.env.LOCALAPPDATA || "";
  const list = [
    { name: "Chrome", path: `${pf}\\Google\\Chrome\\Application\\chrome.exe` },
    { name: "Chrome", path: `${pf86}\\Google\\Chrome\\Application\\chrome.exe` },
    { name: "Chrome", path: `${local}\\Google\\Chrome\\Application\\chrome.exe` },
    { name: "Chrome", path: `${pf}\\Google\\Chrome Beta\\Application\\chrome.exe` },
  ];
  // 注册表 App Paths 兜底
  for (const root of ["HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe", "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe"]) {
    try {
      const out = execFileSync("reg", ["query", root, "/ve"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] });
      const m = out.match(/REG_SZ\s+(.+chrome\.exe)/i);
      if (m) list.unshift({ name: "Chrome", path: m[1].trim() });
    } catch {}
  }
  return list;
}

export function findChromeExe() {
  for (const c of chromeCandidates()) {
    try { if (c.path && fs.existsSync(c.path)) return c.path; } catch {}
  }
  throw new Error("未找到 Google Chrome（chrome.exe）。请先安装 Google Chrome，插件不会使用 Edge 或默认浏览器登录。");
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

export function accountProfileDir(rootDir, namespace, uid) {
  const h = createHash("sha256").update(String(uid || "default")).digest("hex").slice(0, 20);
  const base = rootDir || process.env.MAGPIE_CHROME_PROFILE_ROOT || "D:/MagpieData/chrome-profiles";
  const dir = path.join(base, namespace || "default", h);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function fetchJson(url, timeoutMs = 2000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

// 直接 spawn 并保留窗口（用于「打开该账号独立浏览器」）
export function openPersistentChrome({ namespace, uid, url, extraArgs = [], rootDir }) {
  const exe = findChromeExe();
  const dir = accountProfileDir(rootDir, namespace, uid);
  const child = spawn(exe, [
    `--user-data-dir=${dir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-blink-features=AutomationControlled",
    "--new-window",
    ...extraArgs,
    url || "about:blank",
  ], { detached: true, stdio: "ignore", windowsHide: false });
  child.unref();
  return { pid: child.pid, profileDir: dir, browser: "Chrome" };
}

// 启动独立 Chrome 窗口并返回可控句柄（适合自带 loopback callback server 的 OAuth：窗口由我们自开自关）
export async function launchChromeWindow({ startUrl, namespace = "login", profileDir, rootDir, keepProfile = false, tmpRoot: tmpRootOpt } = {}) {
  if (process.env.MAGPIE_TEST_CHROME_LAUNCH_LOG) {
    const logFile = process.env.MAGPIE_TEST_CHROME_LAUNCH_LOG;
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, JSON.stringify({ event: "launch", startUrl, namespace, ts: Date.now() }) + "\n");
    return { pid: 424242, port: 0, profileDir: "", mocked: true, close: async () => {
      fs.appendFileSync(logFile, JSON.stringify({ event: "close", startUrl, ts: Date.now() }) + "\n");
    } };
  }
  if (process.env.DISABLE_REAL_CHROME_LAUNCH === "1") {
    return { pid: 0, port: 0, profileDir: "", disabled: true, close: async () => {} };
  }
  const exe = findChromeExe();
  const tmpRoot = tmpRootOpt || process.env.MAGPIE_CHROME_TMP_ROOT || (rootDir ? `${rootDir}/login-tmp` : "D:/MagpieData/chrome-login-tmp");
  fs.mkdirSync(tmpRoot, { recursive: true });
  const ownProfile = !profileDir && !keepProfile;
  const dir = profileDir || fs.mkdtempSync(path.join(tmpRoot, `${namespace.replace(/[^a-z0-9]/gi, "_")}-`));
  fs.mkdirSync(dir, { recursive: true });
  const port = await freePort();
  const child = spawn(exe, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${dir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-blink-features=AutomationControlled",
    "--window-size=1100,800",
    "--new-window",
    startUrl || "about:blank",
  ], { stdio: "ignore", windowsHide: false, detached: true });
  child.unref();

  // Wait until CDP HTTP endpoint is actually listening (Chrome 159 needs ~0.5-3s after spawn)
  {
    const deadline = Date.now() + 15000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try { await fetchJson('http://127.0.0.1:' + port + '/json/version', 800); ready = true; break; } catch {}
      await new Promise(r => setTimeout(r, 200));
    }
    if (!ready && child.exitCode !== null) throw new Error('Chrome 启动后异常退出（exit=' + child.exitCode + '）');
  }
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      const ver = await fetchJson(`http://127.0.0.1:${port}/json/version`, 1200);
      if (ver.webSocketDebuggerUrl && globalThis.WebSocket) {
        await new Promise((res) => {
          const ws = new WebSocket(ver.webSocketDebuggerUrl);
          let done = false;
          const fin = () => { if (done) return; done = true; try { ws.close(); } catch {} res(); };
          ws.onopen = () => { try { ws.send(JSON.stringify({ id: 1, method: "Browser.close" })); } catch {} setTimeout(fin, 1000); };
          ws.onmessage = (ev) => { try { if (JSON.parse(ev.data).id === 1) fin(); } catch {} };
          ws.onerror = fin;
          setTimeout(fin, 1500);
        });
      }
    } catch {}
    await new Promise(r => setTimeout(r, 500));
    if (child.exitCode === null) {
      try {
        if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 4000 });
      } catch {}
    }
    if (ownProfile) {
      for (let i = 0; i < 3; i++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await new Promise(r => setTimeout(r, 600)); }
      }
    }
  };
  return { pid: child.pid, port, profileDir: dir, close, child };
}

// 一次性 CDP 驱动登录窗口：等 URL 回调匹配或指定 Cookie 出现后 resolve，并关闭自己开的 Chrome
export async function runChromeLogin({
  startUrl,
  namespace = "login",
  profileDir,          // 不传则用 D 盘独立临时目录，登录后删除
  timeoutMs = 5 * 60 * 1000,
  signal,
  matchUrl,            // (urlStr) => boolean 命中即结束
  matchCookies,        // ({domain,cookies}) => boolean 命中即结束
  cookieDomain,        // 过滤 cookie 域名关键字
  keepProfileOnFail = false,
}) {
  const exe = findChromeExe();
  const tmpRoot = process.env.MAGPIE_CHROME_TMP_ROOT || "D:/MagpieData/chrome-login-tmp";
  fs.mkdirSync(tmpRoot, { recursive: true });
  const ownProfile = !profileDir;
  const dir = profileDir || fs.mkdtempSync(path.join(tmpRoot, `${namespace.replace(/[^a-z0-9]/gi, "_")}-`));
  fs.mkdirSync(dir, { recursive: true });
  const port = await freePort();
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${dir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-blink-features=AutomationControlled",
    "--window-size=1100,800",
    "--new-window",
    startUrl || "about:blank",
  ];
  const child = spawn(exe, args, { stdio: "ignore", windowsHide: false });
  let closed = false;
  const cleanup = async (removeDir) => {
    if (closed) return;
    closed = true;
    try {
      const ver = await fetchJson(`http://127.0.0.1:${port}/json/version`, 1500);
      if (ver.webSocketDebuggerUrl && globalThis.WebSocket) {
        await new Promise((res) => {
          const ws = new WebSocket(ver.webSocketDebuggerUrl);
          const done = () => { try { ws.close(); } catch {} res(); };
          ws.onopen = () => { try { ws.send(JSON.stringify({ id: 1, method: "Browser.close" })); } catch {} setTimeout(done, 1200); };
          ws.onmessage = (ev) => { try { const m = JSON.parse(ev.data); if (m.id === 1) done(); } catch {} };
          ws.onerror = done;
          setTimeout(done, 2000);
        });
      }
    } catch {}
    await new Promise(r => setTimeout(r, 600));
    if (child.exitCode === null && child.pid) {
      try {
        if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 5000 });
        else child.kill("SIGKILL");
      } catch {}
    }
    if (removeDir && ownProfile) {
      for (let i = 0; i < 3; i++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await new Promise(r => setTimeout(r, 800)); }
      }
    }
  };

  const deadline = Date.now() + timeoutMs;
  try {
    // 等调试端口就绪（最多 25s）
    const bootUntil = Math.min(deadline, Date.now() + 25000);
    let ready = false;
    while (Date.now() < bootUntil) {
      try { await fetchJson(`http://127.0.0.1:${port}/json/version`, 1200); ready = true; break; } catch {}
      await new Promise(r => setTimeout(r, 300));
    }
    if (!ready) throw new Error("Google Chrome 调试端口未就绪");

    let result = null;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw Object.assign(new Error("登录已取消"), { aborted: true });
      if (child.exitCode !== null) throw new Error("Google Chrome 窗口已被手动关闭");
      if (matchUrl) {
        try {
          const list = await fetchJson(`http://127.0.0.1:${port}/json/list`, 2000);
          for (const t of (Array.isArray(list) ? list : [])) {
            const u = t?.url || "";
            if (t?.type === "page" && u && matchUrl(u, t)) { result = { matchedUrl: u, target: t }; break; }
          }
          if (result) break;
        } catch {}
      }
      if (matchCookies) {
        try {
          const ver = await fetchJson(`http://127.0.0.1:${port}/json/version`, 2000);
          const wsUrl = ver.webSocketDebuggerUrl;
          const cookies = await new Promise((resolve, reject) => {
            const ws = new WebSocket(wsUrl);
            const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error("CDP timeout")); }, 4000);
            ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Storage.getCookies", params: {} }));
            ws.onmessage = (ev) => {
              try {
                const m = JSON.parse(ev.data);
                if (m.id === 1) { clearTimeout(timer); try { ws.close(); } catch {} resolve(m.result?.cookies || []); }
              } catch {}
            };
            ws.onerror = (e) => { clearTimeout(timer); reject(e); };
          });
          const scoped = cookieDomain ? cookies.filter(c => String(c.domain || "").includes(cookieDomain)) : cookies;
          const cookieMap = {};
          for (const c of scoped) cookieMap[c.name] = c.value;
          if (matchCookies(cookieMap, scoped)) { result = { cookies: cookieMap, allCookies: scoped }; break; }
        } catch {}
      }
      await new Promise(r => setTimeout(r, 1500));
    }
    if (!result) throw new Error("登录超时未完成");
    await cleanup(!keepProfileOnFail);
    return result;
  } catch (err) {
    await cleanup(!keepProfileOnFail);
    throw err;
  }
}
