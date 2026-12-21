/**
 * NodeSeek 每日自动签到 & Cookie 抓取 (Stash 专用适配版)
 */

// ================= 全局参数解析区 =================
let checkinCookie = "";
let enableCapture = true;      // 默认开启抓取
let useRandomReward = false;   // 默认关闭随机鸡腿
let requestNode = "";          // 指定策略组/策略名，留空或 none 跟随规则

const COOKIE_CACHE_KEY = "NS_LOON_COOKIE";
const COOKIE_EXPIRY_KEY = "NS_LOON_COOKIE_EXPIRY";

const HTTP_TIMEOUT = 20000;    // Stash 推荐使用毫秒（20秒）
const RETRY_MAX = 2;           // 失败后额外重试次数
const RETRY_GAP_MS = 3000;     // 重试间隔（毫秒）

const T0 = Date.now();
let showTiming = false;

// 解析 Stash 传入的 $argument 字符串
if (typeof $argument !== "undefined" && $argument) {
    try {
        const parseArg = (raw) => {
            try { return JSON.parse(raw); } catch (e) {}
            const o = {};
            String(raw).split("&").forEach((p) => {
                const i = p.indexOf("=");
                if (i > 0) {
                    const k = decodeURIComponent(p.slice(0, i)).trim();
                    let v = "";
                    try { v = decodeURIComponent(p.slice(i + 1)).trim(); }
                    catch (e) { v = p.slice(i + 1).trim(); }
                    if (v === "none" || v === "undefined" || v === "null") v = "";
                    o[k] = v;
                }
            });
            return o;
        };
        const arg = typeof $argument === "string" ? parseArg($argument) : $argument;

        checkinCookie = arg.NS_COOKIE || arg.cookie || "";

        const captureVal = arg.ENABLE_CAPTURE !== undefined ? arg.ENABLE_CAPTURE : arg.capture;
        if (captureVal !== undefined && captureVal !== "") {
            enableCapture = (captureVal === true || String(captureVal).toLowerCase() === "true");
        }

        const randomVal = arg.RANDOM_REWARD !== undefined ? arg.RANDOM_REWARD : arg.random;
        if (randomVal !== undefined && randomVal !== "") {
            useRandomReward = (randomVal === true || String(randomVal).toLowerCase() === "true");
        }

        const nodeVal = arg.requestNode !== undefined ? arg.requestNode
            : (arg.policy !== undefined ? arg.policy : arg.node);
        if (nodeVal !== undefined && nodeVal !== null) {
            requestNode = String(nodeVal).trim();
            const lc = requestNode.toLowerCase();
            if (lc === "none" || lc === "undefined" || lc === "false") requestNode = "";
        }
    } catch (e) {
        console.log("[NS签到] 参数解析异常: " + e);
    }
}

// 兼容外部存储开关覆盖
try {
    const captureSwitch = String($persistentStore.read("ns_capture_switch") || "").trim().toLowerCase();
    if (captureSwitch === "on" || captureSwitch === "true" || captureSwitch === "1") {
        enableCapture = true;
    } else if (captureSwitch === "off" || captureSwitch === "false" || captureSwitch === "0") {
        enableCapture = false;
    }
} catch (e) {}

// ===============================================

// 通知统一入口
function postNotify(title, subtitle, body) {
    const text = String(body === undefined || body === null ? "" : body);
    let noteTitle = title;
    if (showTiming) {
        const ms = Date.now() - T0;
        noteTitle = `${title} · ${ms} ms`;
        console.log(`[NS签到] ⏱ 耗时 ${ms} ms`);
    }
    try {
        $notification.post(noteTitle, subtitle, text);
    } catch (e) {
        console.log("[NS签到] 通知发送失败：" + e);
    }
}

const isGetHeader = typeof $request !== "undefined";

// 核心执行入口
(async () => {
    if (isGetHeader) {
        handleCaptureCookie();
    } else {
        await handleCheckin();
    }
})().finally(() => {
    $done({});
});

/**
 * ============================================
 * 1. 抓取与持久化请求头模块
 * ============================================
 */
function handleCaptureCookie() {
    if (!enableCapture) {
        console.log("[NS签到] 抓取开关已关闭，跳过抓取流程。");
        return;
    }

    const allHeaders = $request.headers || {};
    const getHeader = (name) => allHeaders[name] ?? allHeaders[name.toLowerCase()] ?? allHeaders[name.toUpperCase()];
    const cookie = getHeader("Cookie") || getHeader("cookie");

    if (!cookie) {
        console.log("[NS签到] ⚠️ 提取 Cookie 为空");
        postNotify("NS Cookie 获取失败", "", "未能从请求中找到 Cookie，请检查 MITM 证书是否信任并重新访问个人主页。");
    } else {
        const success = $persistentStore.write(cookie, COOKIE_CACHE_KEY);

        let expiryDateStr = "未知";
        try {
            const smacMatch = cookie.match(/smac\s*=\s*(\d+)-/);
            if (smacMatch && smacMatch[1]) {
                const loginTimestamp = parseInt(smacMatch[1], 10) * 1000;
                const expiryTimestamp = loginTimestamp + 2592000000;
                $persistentStore.write(String(expiryTimestamp), COOKIE_EXPIRY_KEY);
                expiryDateStr = formatDate(new Date(expiryTimestamp));
                console.log(`[NS签到] ✨ 自动计算并缓存 Session 过期时间: ${expiryDateStr}`);
            }
        } catch (e) {
            console.log(`[NS签到] ⚠️ 计算过期时间出错: ${e.message}`);
        }

        if (success) {
            console.log("[NS签到] ✨ 成功保存 Cookie: " + cookie.substring(0, 30) + "...");
            postNotify("NS Cookie 获取成功", "", `Cookie 已保存。\nSession 预计过期时间：${expiryDateStr}\n建议在覆写中将 ENABLE_CAPTURE 改为 false。`);
        } else {
            console.log("[NS签到] ❌ 保存 Cookie 失败");
            postNotify("NS Cookie 保存失败", "", "写入 Stash 本地存储失败。");
        }
    }
}

/**
 * ============================================
 * 2. 核心签到逻辑
 * ============================================
 */
async function handleCheckin() {
    await checkCookieExpiry();

    let finalCookie = checkinCookie || $persistentStore.read(COOKIE_CACHE_KEY);

    if (!finalCookie) {
        const msg = "📉 未检测到 Cookie 参数或本地缓存，请确保开启抓取开关并访问 NodeSeek 个人主页登录一次。";
        console.log("[NS签到] " + msg);
        postNotify("NS签到结果", "❌ 无法签到", msg);
        return;
    }

    showTiming = true;
    const url = `https://www.nodeseek.com/api/attendance?random=${useRandomReward}`;

    if (requestNode) {
        console.log(`[NS签到] 📌 请求固定策略：${requestNode}`);
    }

    const headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
        "Origin": "https://www.nodeseek.com",
        "Referer": "https://www.nodeseek.com/board",
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Content-Type": "application/json",
        "Cookie": finalCookie
    };

    const requestOpts = {
        url: url,
        method: "POST",
        headers: headers,
        body: "",
        timeout: HTTP_TIMEOUT
    };

    let lastError = null;
    for (let attempt = 0; attempt <= RETRY_MAX; attempt++) {
        if (attempt > 0) {
            const gapSec = RETRY_GAP_MS / 1000;
            console.log(`[NS签到] 🔁 ${gapSec}s 后第 ${attempt} 次重试...`);
            await sleep(RETRY_GAP_MS);
        }
        try {
            const resp = await fetchPromise(requestOpts);
            await processResponse(resp);
            return;
        } catch (error) {
            lastError = error;
            const errStr = error?.error || error?.message || String(error);
            console.log(`[NS签到] 第 ${attempt + 1}/${RETRY_MAX + 1} 次请求失败: ${errStr}`);
        }
    }

    const errStr = lastError?.error || lastError?.message || String(lastError);
    console.log(`[NS签到] 网络请求出现异常: ${errStr}`);
    postNotify("NS签到结果", "⚠️ 网络请求异常", errStr);
}

/**
 * ============================================
 * 3. 响应解析模型
 * ============================================
 */
async function processResponse(resp) {
    const status = resp.status;
    const body = resp.body || "";
    let msg = "";

    try {
        const obj = JSON.parse(body);
        msg = obj?.message ? String(obj.message) : "";
        console.log(`[NS签到] JSON返回报文解析 message: ${msg || "无"}`);
    } catch (e) {
        console.log(`[NS签到] 响应体非JSON格式: ${body.substring(0, 150)}...`);
    }

    const content = msg || body.substring(0, 150) || "服务端未返回任何有效内容";

    if (/已完成签到|已经签到|已签到|重复操作|请勿重复/.test(content)) {
        console.log(`[NS签到] ✅ 今日已签到: ${content}`);
        postNotify("NS活动签到", "✅ 今日已签到", content);
        return;
    }

    if (status >= 200 && status < 300) {
        const notifyStr = msg || "您已签到成功或已经签过到了";
        console.log(`[NS签到] ✅ 签到响应成功: ${notifyStr}`);
        postNotify("NS活动签到", "✅ 签到成功", notifyStr);
    } else if (status === 403) {
        const notifyStr = `遭受 Cloudflare 或系统风控，请尝试在 requestNode 指定其他干净节点\n拦截详情：${content}`;
        console.log(`[NS签到] ⚠️ 403风控拦截: ${notifyStr}`);
        postNotify("NS活动签到", "⚠️ 403 风控拦截", notifyStr);
    } else if (status === 500) {
        const notifyStr = `服务器发生内部报错(500)\n内容：${content}`;
        console.log(`[NS签到] ❌ 500错误: ${notifyStr}`);
        postNotify("NS活动签到", "❌ 服务器内部错误", notifyStr);
    } else {
        const notifyStr = `请求返回了异常状态码: ${status}\n内容：${content}`;
        console.log(`[NS签到] ❓ 未知异常: ${notifyStr}`);
        postNotify("NS活动签到", `❓ 未知请求异常 (${status})`, notifyStr);
    }
}

/**
 * ============================================
 * 4. 辅助函数区
 * ============================================
 */
function fetchPromise(request) {
    return new Promise((resolve, reject) => {
        const method = (request.method || "GET").toUpperCase();
        const options = {
            url: request.url,
            headers: request.headers || {}
        };

        // Stash 支持通过 policy 参数指定策略组/节点
        if (requestNode) {
            options.policy = requestNode;
        }

        if (request.timeout) {
            options.timeout = request.timeout;
        }

        if (request.body !== undefined && request.body !== null) {
            options.body = request.body;
        }

        const callback = (error, response, data) => {
            if (error) {
                reject(error);
            } else {
                resolve({
                    status: response.status || response.statusCode,
                    body: data,
                    headers: response.headers
                });
            }
        };

        if (method === "POST") {
            $httpClient.post(options, callback);
        } else {
            $httpClient.get(options, callback);
        }
    });
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatDate(date) {
    const y = date.getFullYear();
    const M = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    const h = String(date.getHours()).padStart(2, '0');
    const m = String(date.getMinutes()).padStart(2, '0');
    return `${y}-${M}-${d} ${h}:${m}`;
}

async function checkCookieExpiry() {
    const cachedExpiry = $persistentStore.read(COOKIE_EXPIRY_KEY);
    if (!cachedExpiry) return;

    const expiryMs = parseInt(cachedExpiry, 10);
    if (isNaN(expiryMs)) return;

    const now = Date.now();
    const remainMs = expiryMs - now;
    const remainHours = remainMs / (1000 * 60 * 60);
    const expiryDateStr = formatDate(new Date(expiryMs));

    if (remainMs <= 0) {
        const warnMsg = `Session Cookie 已于 ${expiryDateStr} 过期，请重新登录 NodeSeek 抓取 Cookie。`;
        console.log(`[NS签到] 🔴 ${warnMsg}`);
        postNotify("NS签到警告", "🔴 Cookie 已过期", warnMsg);
    } else if (remainHours < 48) {
        const hours = Math.floor(remainHours);
        const warnMsg = `Session Cookie 将在约 ${hours} 小时后过期（${expiryDateStr}），请尽快刷新！`;
        console.log(`[NS签到] 🟡 ${warnMsg}`);
        postNotify("NS签到警告", "🟡 Cookie 即将过期", warnMsg);
    } else {
        const days = Math.floor(remainHours / 24);
        console.log(`[NS签到] ✅ Cookie 过期检测正常，剩余约 ${days} 天 (${expiryDateStr} 过期)`);
    }
}
