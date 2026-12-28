/**
 * NodeSeek 签到 · Surge Panel 包装脚本
 *
 * 作用：点 Panel 右上角刷新按钮 → 拉取并执行原签到脚本 → 把「手动签到时间 / 结果 / Cookie 有效期」写回 Panel。
 * 面板示例：
 *   NodeSeek 签到 2026-12-25 14:55:12
 *   签到成功 - 2027-06-23 14:55（推算）
 *
 * Cookie 有效期取值顺序：
 *   1) 上游脚本已存「过期时间」→ 直接用；
 *   2) 上游脚本已存「抓取时间」→ 抓取时间 + cookieDays；
 *   3) 都没有 → 本脚本记住该 Cookie/登录态首次出现时间，再 + cookieDays（首次刷新当天起算）。
 *   cookieDays = null 时显示「永不过期」；要改推算天数只改下面的 cookieDays。
 *
 * 部署：本文件放在仓库 scripts/ 目录，由同仓库 modules/nodeseek-checkin.sgmodule 的 [Script] 引用。
 */

(function () {
    var CONF = {
        id: "nodeseek",
        name: "NodeSeek 签到",
        scriptUrl: "https://raw.githubusercontent.com/Yjwj205/surge-modules/main/checkin/scripts/nscheckin.js?v=20261211",
        cookieDays: 30,
        captureTimeKey: "",
        expiryKey: "NS_LOON_COOKIE_EXPIRY",
        cookieKeyHints: ["NS_LOON_COOKIE"],
        // 结果判定标记（正则）：命中 = 签到成功；markOnly 为 true 时只看这个标记，未命中即失败
        successMark: "",
        markOnly: false,
        idleMs: 20000,
        maxMs: 90000
    };

    var STATE_KEY = "sp_panel_" + CONF.id;
    var FAIL_RE = /失败|出错|异常|错误|超时|失效|过期|未登录|未配置|未找到|未抓取|缺少|未获取|无法|请重新|error|failed|invalid/i;
    var REPEAT_RE = /已签到|已经签到|已签|重复|不能重复|已领取|已经领取|今日已|已完成|已打过|已领/i;
    var OK_RE = /成功|获得|领取|已得|完成|\bok\b|✅/i;

    var finished = false;
    var msgs = [];
    var logs = [];
    var observed = {};
    var idleTimer = null;
    var hardTimer = null;
    var origDone = $done;
    var origRead = $persistentStore.read.bind($persistentStore);
    var origWrite = $persistentStore.write.bind($persistentStore);
    var origLog = console.log.bind(console);
    // 定时器兼容：个别脚本引擎（如 engine=jsc）没有 setTimeout/clearTimeout，缺了就只能靠原脚本 $done 收尾
    var hasTimer = typeof setTimeout === "function" && typeof clearTimeout === "function";
    function setTimer(fn, ms) { return hasTimer ? setTimeout(fn, ms) : 0; }
    function clearTimer(t) { if (hasTimer && t) { try { clearTimeout(t); } catch (e) {} } }

    function pad(n) { return n < 10 ? "0" + n : "" + n; }
    function fmt(ts, sec) {
        var d = new Date(ts);
        var s = d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " "
            + pad(d.getHours()) + ":" + pad(d.getMinutes());
        return sec ? s + ":" + pad(d.getSeconds()) : s;
    }

    function loadState() {
        try { return JSON.parse(origRead(STATE_KEY) || "{}") || {}; } catch (e) { return {}; }
    }
    function saveState(st) {
        try { origWrite(JSON.stringify(st), STATE_KEY); } catch (e) {}
    }

    // 记录原脚本读写过的存储项，用来识别 Cookie / 登录态
    function remember(key, value) {
        if (!key || value === undefined || value === null || value === "") return;
        observed[key] = String(value);
    }
    // Surge 6.11 起部分宿主对象为只读，改全局会抛 TypeError；先构造可写副本，执行时注入
    var scopedStore = {
        read: function (k) { var v = origRead(k); remember(k, v); return v; },
        write: function (v, k) { remember(k, v); return origWrite(v, k); }
    };
    try {
        $persistentStore.read = scopedStore.read;
        $persistentStore.write = scopedStore.write;
    } catch (e) {}

    function touch() {
        if (finished) return;
        clearTimer(idleTimer);
        idleTimer = setTimer(function () { finish(""); }, CONF.idleMs);
    }

    // 劫持通知：保留系统弹窗，同时收集结果文案
    var origNotify = $notification.post.bind($notification);
    var scopedNotification = {
        post: function (title, subtitle, body) {
            var t = [subtitle, body].filter(Boolean).join("\n") || title || "";
            t = String(t).trim();
            if (t) msgs.push(t);
            touch();
            try { origNotify(title, subtitle, body); } catch (e) {}
        }
    };
    try { $notification.post = scopedNotification.post; } catch (e) {}

    // 兜底：部分脚本只在控制台输出结果
    var scopedLog = function () {
        var t = Array.prototype.slice.call(arguments).map(String).join(" ");
        if (/签到|签收|领取|成功|失败|已签/i.test(t)) logs.push(t);
        touch();
        origLog.apply(console, arguments);
    };
    var scopedConsole = { log: scopedLog, error: scopedLog, warn: scopedLog, info: scopedLog, debug: scopedLog };
    try { console.log = scopedLog; } catch (e) {}

    // 有网络活动就续命，避免脚本长时间无输出时被提前收尾
    var scopedHttp = {};
    ["get", "post"].forEach(function (m) {
        var fn = $httpClient[m].bind($httpClient);
        var wrapped = function () {
            var args = Array.prototype.slice.call(arguments);
            // Surge 6.1.1 会复用已被节点切断的连接，导致 Broken pipe (POSIX:32)；强制不复用
            if (args[0] && typeof args[0] === "object") {
                var opts = {}, k;
                for (k in args[0]) opts[k] = args[0][k];
                var hdrs = { Connection: "close" };
                if (opts.headers) for (k in opts.headers) hdrs[k] = opts.headers[k];
                opts.headers = hdrs;
                args[0] = opts;
            }
            var cb = args[args.length - 1];
            if (typeof cb === "function") {
                args[args.length - 1] = function () { touch(); cb.apply(null, arguments); };
            }
            touch();
            return fn.apply(null, args);
        };
        scopedHttp[m] = wrapped;
        try { $httpClient[m] = wrapped; } catch (e) {}
    });

    function pickCookieKey() {
        var i, k, v;
        for (i = 0; i < CONF.cookieKeyHints.length; i++) {
            k = CONF.cookieKeyHints[i];
            if (observed[k]) return k;
            v = origRead(k);
            if (v && String(v).length >= 6) { observed[k] = String(v); return k; }
        }
        var keys = Object.keys(observed);
        var best = "";
        for (i = 0; i < keys.length; i++) {
            k = keys[i];
            if (k === STATE_KEY) continue;
            if (!/cookie|token|sid|cred|account|ck$/i.test(k)) continue;
            if (String(observed[k]).length < 12) continue;
            if (!best || String(observed[best]).length < String(observed[k]).length) best = k;
        }
        return best;
    }
    function hashOf(v) {
        var s = String(v || "");
        return s.length + "|" + s.slice(0, 16) + "|" + s.slice(-16);
    }

    // 返回 Cookie/登录态的「起始时间」：优先上游记录的抓取时间，其次首次出现时间
    function trackCookie(st, now) {
        if (CONF.captureTimeKey) {
            var ct = Number(origRead(CONF.captureTimeKey));
            if (ct > 1e12) return ct;
        }
        var key = pickCookieKey();
        if (!key) return 0;
        var h = hashOf(observed[key]);
        if (st.cookieKey === key && st.cookieHash === h && st.cookieFirst) return st.cookieFirst;
        st.cookieKey = key;
        st.cookieHash = h;
        st.cookieFirst = now;
        return now;
    }

    function cookieLine(st, now) {
        if (CONF.expiryKey) {
            var et = Number(origRead(CONF.expiryKey));
            if (et > 1e12) return fmt(et, false);
        }
        var at = trackCookie(st, now);
        if (CONF.cookieDays === null) {
            return at ? "永不过期" : "未抓取，无法判断有效期";
        }
        if (!at) return "未抓取（先打开 App 抓一次再刷新）";
        var exp = at + CONF.cookieDays * 86400000;
        if (exp <= now) return "已过期（" + fmt(exp, false) + "），请重新抓取";
        return fmt(exp, false) + "（推算）";
    }

    function classify(text) {
        if (CONF.successMark) {
            var ok = false;
            try { ok = new RegExp(CONF.successMark).test(text); } catch (e) {}
            if (CONF.markOnly) return ok ? "success" : "fail";
            if (ok) return "success";
        }
        if (!text) return "unknown";
        if (FAIL_RE.test(text)) return "fail";
        if (REPEAT_RE.test(text)) return "repeat";
        if (OK_RE.test(text)) return "success";
        return "unknown";
    }

    function finish(err) {
        if (finished) return;
        finished = true;
        clearTimer(idleTimer);
        clearTimer(hardTimer);

        var now = Date.now();
        var st = loadState();
        var uniq = [];
        (msgs.length ? msgs : logs).forEach(function (m) {
            m = String(m).trim();
            if (m && uniq.indexOf(m) < 0) uniq.push(m);
        });
        var text = uniq.join("\n");
        var level = err ? "fail" : classify(text);
        if (level !== "success" && level !== "repeat") level = "fail"; // 面板只允许三种结果，判定不明一律按失败
        var label = {
            success: "签到成功",
            repeat: "重复签到",
            fail: "签到失败"
        }[level];

        // 面板只显示一行：结果 - Cookie 到期时间（标题行已含名称与手动签到时间）
        var cookieText = cookieLine(st, now);
        var lines = [label + " - " + cookieText];

        // 签到成功/失败的具体输出写进 Surge 日志（面板不再展示细节）
        try {
            origLog("===== " + CONF.name + " 手动签到 " + fmt(now, true) + " =====");
            if (err) origLog("[ERROR] " + err);
            if (uniq.length) {
                uniq.forEach(function (m) { origLog(m); });
            } else {
                origLog("（脚本无输出）");
            }
            origLog("结果：" + label + "；到期时间：" + cookieText);
            origLog("===== " + CONF.name + " 结束 =====");
        } catch (e) {}

        st.last = now;
        st.level = level;
        saveState(st);

        var style = {
            success: ["checkmark.seal.fill", "#34C759"],
            repeat: ["checkmark.circle.fill", "#FF9F0A"],
            fail: ["xmark.seal.fill", "#FF3B30"],
            unknown: ["questionmark.circle.fill", "#8E8E93"]
        }[level] || ["questionmark.circle.fill", "#8E8E93"];

        try {
            origDone({
                title: CONF.name + " " + fmt(now, true),
                content: lines.join("\n"),
                icon: style[0],
                "icon-color": style[1]
            });
        } catch (e) {
            try { origDone(); } catch (e2) {}
        }
    }

    // 原脚本调用 $done() 时立即收尾
    function scopedDone() { finish(""); }
    try { $done = scopedDone; } catch (e) {}  // 只读时由下方 new Function 注入拦截
    hardTimer = setTimer(function () { finish(""); }, CONF.maxMs);
    touch();

    // 拉取原签到脚本并在当前环境执行（行为与定时任务一致）
    // 主源走 GitHub raw；raw 返回 503 或超时时自动回退 jsDelivr 镜像
    function sources() {
        var list = [CONF.scriptUrl];
        var m = /^https:\/\/raw\.githubusercontent\.com\/([^\/]+)\/([^\/]+)\/(?:refs\/heads\/)?([^\/]+)\/(.+)$/
            .exec(String(CONF.scriptUrl).split("?")[0]);
        if (m) list.push("https://cdn.jsdelivr.net/gh/" + m[1] + "/" + m[2] + "@" + m[3] + "/" + m[4]);
        return list;
    }

    function loadScript(i) {
        var urls = sources();
        if (i >= urls.length) return finish("拉取签到脚本失败（已尝试 " + urls.length + " 个源）");
        $httpClient.get({ url: urls[i], timeout: 20, headers: { "Cache-Control": "no-cache" } }, function (err, resp, body) {
            var code = resp && resp.status ? resp.status : 0;
            if (err || !body || (code && code !== 200)) return loadScript(i + 1);
            try {
                // 以局部变量注入宿主对象：全局只读时也能拦截 $done 并收集通知/日志
                var runner = new Function("$done", "$notification", "console", "$httpClient", "$persistentStore", body);
                runner(scopedDone, scopedNotification, scopedConsole, scopedHttp, scopedStore);
            } catch (e) {
                finish("签到脚本执行异常：" + (e && e.message ? e.message : e));
            }
        });
    }
    loadScript(0);
})();
