/**
 * 酷狗概念版 定时签到（包装脚本）
 * 作用：原签到脚本只发通知、不写日志，这里执行原脚本并把过程与通知内容同步写入 Surge 日志
 * 模块 [Script] 里以 type=cron 引用本脚本
 */
(function () {
    var CONF = {
        name: "酷狗概念版签到",
        scriptUrl: "https://raw.githubusercontent.com/BOBOLAOSHIV587/Rules/main/Task/KuGou_CV/JS/JS-1/KuGou_CV.js",
        maxMs: 60000
    };

    var origDone = typeof $done === "function" ? $done : function () {};
    var origPost = ($notification && $notification.post) ? $notification.post.bind($notification) : function () {};
    var origLog = console.log.bind(console);
    var hasTimer = typeof setTimeout === "function" && typeof clearTimeout === "function";
    var finished = false;
    var hardTimer = null;
    var lines = [];

    function pad(n) { return n < 10 ? "0" + n : "" + n; }
    function fmt(ts, sec) {
        var d = new Date(ts);
        var s = d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " "
            + pad(d.getHours()) + ":" + pad(d.getMinutes());
        return sec ? s + ":" + pad(d.getSeconds()) : s;
    }
    function log(s) { try { origLog(s); } catch (e) {} }

    // 只有三种结论：签到成功 / 签到失败 / 重复签到
    function verdict() {
        var t = lines.join(" | ").replace(/(失败|错误|异常|未成功)\s*[:：]?\s*0(?![0-9])/g, "");
        if (!t) return "签到失败（脚本无输出）";
        if (/签到成功|成功\s*[:：]?\s*[1-9]/.test(t)) return "签到成功";
        if (/已签到|重复|已领取/.test(t)) return "重复签到";
        if (/失败|错误|异常|未找到|缺少|未抓取/.test(t)) return "签到失败";
        return "签到成功";
    }

    function finish(err) {
        if (finished) return;
        finished = true;
        if (hasTimer && hardTimer) { try { clearTimeout(hardTimer); } catch (e) {} }
        if (err) log("[异常] " + err);
        log("结果：" + verdict());
        log("===== " + CONF.name + " 定时任务结束 " + fmt(Date.now(), true) + " =====");
        try { origDone(); } catch (e) {}
    }

    // 原脚本的通知同步写进日志
    function captureNotify(title, subtitle, body) {
        var msg = [title, subtitle, body].filter(function (x) { return x; }).join(" | ");
        lines.push(msg);
        log("[通知] " + msg);
        try { origPost(title, subtitle, body); } catch (e) {}
    }
    var scopedNotification = { post: captureNotify };
    try { $notification.post = captureNotify; } catch (e) {}
    // 少数脚本在 $notify 下判断环境
    try {
        if (typeof $notify === "function") {
            var origNotify = $notify;
            $notify = function (title, subtitle, body) {
                captureNotify(title, subtitle, body);
            };
        }
    } catch (e) {}

    log("===== " + CONF.name + " 定时任务开始 " + fmt(Date.now(), true) + " =====");

    // 原脚本调用 $done() 时立即收尾
    function scopedDone() { finish(""); }
    try { $done = scopedDone; } catch (e) {}
    // 定时脚本只需拦截通知与收尾，console/http/store 直接透传原对象
    var scopedConsole = console;
    var scopedHttp = $httpClient;
    var scopedStore = $persistentStore;
    var scopedNotify = (typeof $notify === "function") ? $notify : captureNotify;
    if (hasTimer) hardTimer = setTimeout(function () { finish("执行超时"); }, CONF.maxMs);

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
                var runner = new Function("$done", "$notification", "console", "$httpClient", "$persistentStore", "$notify", body);
                runner(scopedDone, scopedNotification, scopedConsole, scopedHttp, scopedStore, scopedNotify);
            } catch (e) {
                finish("签到脚本执行异常：" + (e && e.message ? e.message : e));
            }
        });
    }

    loadScript(0);
})();
