/**
 * 顺丰速运 · Cookie 抓取日志包装（Surge）
 * 20261228b
 * 作用：执行原抓取脚本，并统一把「已获取 / 重复获取 / 已更新 / 未检测到」写入 Surge 日志。
 * 原脚本照常运行、原有日志与通知不受影响，这里只在其外层补一条标准记录。
 * 注意：http-request 类型必须 $done({}) 放行请求，任何异常都会兜底放行。
 */
(function () {
    var CONF = {
        name: "顺丰速运",
        scriptUrl: "https://raw.githubusercontent.com/sanqi37777/Surge-Modules/main/Scripts/paperclip/sfexpress/sfexpress.js",
        keyRe: /cookie|token|ck$|_ck|session|auth|uid|kps|pb3|seid|cred|login/i,
        fallbackMs: 3500
    };

    var origDone = $done;
    var origWrite = $persistentStore.write.bind($persistentStore);
    var origRead = $persistentStore.read.bind($persistentStore);
    var hasTimer = typeof setTimeout === "function" && typeof clearTimeout === "function";
    var finished = false;
    var writes = [];
    var timer = null;

    function pad(n) { return n < 10 ? "0" + n : "" + n; }
    function now() {
        var d = new Date();
        return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " "
            + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
    }
    function log(s) { try { console.log(s); } catch (e) {} }
    // Cookie/Token 只写前 12 位，避免日志里出现完整凭据
    function mask(v) {
        v = String(v == null ? "" : v);
        if (v.length <= 16) return v ? "（共 " + v.length + " 字符）" : "（空）";
        return v.slice(0, 12) + "…（共 " + v.length + " 字符）";
    }

    // 拦截写入：与旧值比较，判断是首次获取、重复获取还是值已更新
    function scopedWrite(v, k) {
        try {
            var key = String(k == null ? "" : k);
            if (key && CONF.keyRe.test(key)) {
                var prev = String(origRead(key) || "");
                var cur = String(v == null ? "" : v);
                if (cur) {
                    var state = !prev ? "new" : (prev === cur ? "same" : "changed");
                    writes.push({ key: key, state: state, preview: mask(cur) });
                }
            }
        } catch (e) {}
        return origWrite(v, k);
    }

    // 抓取结果同时发通知（Stash/Surge 都需要），日志仍照常写
    function notify(title, subtitle, body) {
        try {
            if (typeof $notification !== "undefined" && $notification && $notification.post) {
                $notification.post(title, subtitle, body);
            }
        } catch (e) {}
    }

    function report() {
        log("===== " + CONF.name + " 获取 Cookie " + now() + " =====");
        var summary = [];
        if (!writes.length) {
            log("未检测到 Cookie/Token 写入（本次请求可能不含登录态）");
            summary.push("未获取到（本次请求不含登录态）");
        } else {
            var seen = {};
            writes.forEach(function (w) {
                var sig = w.key + "|" + w.state;
                if (seen[sig]) return;
                seen[sig] = 1;
                var label = { new: "已获取", same: "重复获取", changed: "已更新" }[w.state];
                var line = label + " " + w.key + " = " + w.preview + (w.state === "same" ? "（值未变化）" : "");
                log(line);
                summary.push(label + " " + w.key);
            });
        }
        log("===== " + CONF.name + " 结束 =====");
        notify(CONF.name + " 获取 Cookie", summary.join("；"), "");
    }

    function finish(obj) {
        if (finished) return;
        finished = true;
        if (hasTimer && timer) { try { clearTimeout(timer); } catch (e) {} }
        report();
        try { origDone(obj || {}); } catch (e) {}   // http-request 必须放行，否则请求被阻塞
    }
    function scopedDone(v) { finish(v); }

    var scopedStore = {
        read: function (k) { return origRead(k); },
        write: scopedWrite
    };
    try { $persistentStore.write = scopedWrite; } catch (e) {}
    try { $done = scopedDone; } catch (e) {}

    // 兜底：脚本卡住时也要放行请求（jsc 引擎无定时器，依赖模块 timeout）
    if (hasTimer) timer = setTimeout(function () { finish({}); }, CONF.fallbackMs);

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
        if (i >= urls.length) {
            log("[ERROR] 拉取抓取脚本失败（已尝试 " + urls.length + " 个源）");
            return finish({});
        }
        $httpClient.get({ url: urls[i], timeout: 8, headers: { "Cache-Control": "no-cache" } }, function (err, resp, body) {
            var code = resp && resp.status ? resp.status : 0;
            if (err || !body || (code && code !== 200)) return loadScript(i + 1);
            try {
                var runner = new Function("$done", "$notification", "console", "$httpClient", "$persistentStore", body);
                runner(scopedDone, $notification, console, $httpClient, scopedStore);
            } catch (e) {
                log("[ERROR] 抓取脚本执行异常：" + (e && e.message ? e.message : e));
                finish({});
            }
        });
    }
    loadScript(0);
})();
