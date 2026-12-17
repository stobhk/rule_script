/*
 * V2EX 每日登录奖励签到（Surge 模块脚本，Stash 亦可直接运行）
 *
 * 逻辑来源：jckling/Daily-Bonus 的 checkin/v2ex.py
 *   1. GET  https://www.v2ex.com/mission/daily
 *        · 页面含「你要查看的页面需要先登录」→ Cookie 失效
 *        · 页面含「每日登录奖励已领取」  → 今日已签，顺带取「已连续登录 N 天」
 *        · 否则正则取 once=(\d+) 作为领取令牌
 *   2. GET  https://www.v2ex.com/mission/daily/redeem?once=<token>
 *        · 「已成功领取每日登录奖励 N 铜币」→ 成功
 *        · 若响应被 Cloudflare 拦掉但奖励已到账，脚本会回查 /mission/daily 二次确认
 *   3. GET  https://www.v2ex.com/balance （可选，参数 BALANCE）
 *        · 补一条今日奖励与账户余额，作为到账佐证
 *
 * Cookie：
 *   基底 = 抓取保存的 Cookie（键 v2ex_cookie），没有则用参数 COOKIE 整串
 *   参数 PB3_SESSION / A2 手动填了则逐项覆盖同名项
 *   上游只需要 PB3_SESSION、A2、V2EX_LANG、V2EX_TAB，但这里保留全部（cf_clearance 等
 *   对过 Cloudflare 有用，多余的 Cookie V2EX 会忽略）
 *
 * 运行模式（argument 的 mode，缺省自动判断）：
 *   checkin —— cron / generic：查状态 → 未签则领取
 *   panel   —— 被 [Panel] 引用的 generic：同 checkin，用 $done({...}) 回写面板
 *   capture —— http-request：浏览 v2ex 时抓 Cookie 保存
 */
(function () {
  "use strict";

  var BASE = "https://www.v2ex.com";
  var KEY_COOKIE = "v2ex_cookie";
  var KEY_SEEN = "v2ex_capture_seen";
  var NEEDED = ["PB3_SESSION", "A2", "V2EX_LANG", "V2EX_TAB"];
  var TZ_OFFSET = 8 * 3600 * 1000;

  var UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

  /* ---------------- 参数 / 存储 / 通知 ---------------- */

  function lowerKeys(obj) {
    var out = {};
    for (var k in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) out[String(k).toLowerCase()] = obj[k];
    }
    return out;
  }

  function parseArgs(raw) {
    var out = {};
    if (!raw) return out;
    if (typeof raw === "object") return lowerKeys(raw);
    var s = String(raw).trim();
    if (!s) return out;
    try {
      if (s.charAt(0) === "{") return lowerKeys(JSON.parse(s));
    } catch (e) { /* 继续按 k=v 解析 */ }
    s.split("&").forEach(function (kv) {
      var i = kv.indexOf("=");
      if (i < 0) return;
      var k = kv.slice(0, i).trim();
      var v = kv.slice(i + 1).trim();
      try { k = decodeURIComponent(k); } catch (e) {}
      try { v = decodeURIComponent(v); } catch (e) {}
      if (v === "true") v = true;
      else if (v === "false") v = false;
      out[k.toLowerCase()] = v;
    });
    return out;
  }

  var args = parseArgs(typeof $argument === "undefined" ? "" : $argument);
  var notifyOn = args.notify !== false && args.notify !== "false";
  var balanceOn = args.balance !== false && args.balance !== "false";
  var mode = args.mode ? String(args.mode) : "";
  // Surge 面板脚本触发时 $trigger 为 "button"（点刷新）或 "auto-interval"
  var trigger = typeof $trigger === "undefined" ? "" : String($trigger);
  var panelMode = mode === "panel" || (!mode && (trigger === "button" || trigger === "auto-interval"));

  // 模块参数默认值用 none 占位（Surge 要求每个参数都有值），这里统一当空值
  function nz(v) {
    var s = String(v === undefined || v === null ? "" : v).trim();
    if (/^(none|null|nil|undefined|-|false)$/i.test(s)) return "";
    return s;
  }

  function store(k) {
    try { return $persistentStore.read(k) || ""; } catch (e) { return ""; }
  }
  function save(k, v) {
    try { return $persistentStore.write(String(v), k); } catch (e) { return false; }
  }
  function log() {
    try { console.log("[v2ex] " + [].slice.call(arguments).join(" ")); } catch (e) {}
  }

  var lines = [];
  var brief = [];
  var failed = false;

  // panelToo=false 时只进通知/日志，不进面板内容（面板只放结论）
  function note(text, panelToo) {
    lines.push(text);
    if (panelToo !== false) brief.push(text);
    log(text.replace(/\n/g, " / "));
  }

  function fail(text) {
    failed = true;
    note(text);
  }

  function push(title, body, ok) {
    if (!notifyOn) { log("通知已关闭:", title, body); return; }
    try { $notification.post(title, "", body || ""); } catch (e) {}
  }

  function pad2(n) { return (n < 10 ? "0" : "") + n; }

  function hhmm() {
    var d = new Date(Date.now() + TZ_OFFSET);
    return pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
  }

  function todayCompact() {
    var d = new Date(Date.now() + TZ_OFFSET);
    return "" + d.getUTCFullYear() + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate());
  }

  // 面板模式回写 title/content/icon，普通模式 $done({}) 释放
  function finish() {
    var summary = lines.join("\n") || "今日已签到，无需重复签到";
    var panelText = brief.join("\n") || summary;
    if (panelMode) {
      try {
        $done({
          title: "V2EX 签到 " + hhmm(),
          content: panelText,
          icon: failed ? "xmark.seal.fill" : "checkmark.seal.fill",
          "icon-color": failed ? "#FF3B30" : "#34C759"
        });
      } catch (e) {}
      return;
    }
    try { $done({}); } catch (e) {}
  }

  /* ---------------- Cookie ---------------- */

  function cookieEntries(str) {
    var list = [];
    String(str || "").split(";").forEach(function (kv) {
      var i = kv.indexOf("=");
      if (i < 0) return;
      var name = kv.slice(0, i).trim();
      if (!name) return;
      list.push([name, kv.slice(i + 1).trim()]);
    });
    return list;
  }

  function cookieMap(str) {
    var map = {};
    cookieEntries(str).forEach(function (e) { map[e[0]] = e[1]; });
    return map;
  }

  function headerOf(headers, name) {
    if (!headers) return "";
    if (Object.prototype.toString.call(headers) === "[object Array]") {
      var low = name.toLowerCase();
      for (var i = 0; i < headers.length; i++) {
        var h = headers[i] || {};
        if (String(h.field || h.name || "").toLowerCase() === low) return h.value || "";
      }
      return "";
    }
    for (var k in headers) {
      if (k && k.toLowerCase() === name.toLowerCase()) return headers[k];
    }
    return "";
  }

  // 手动参数逐项覆盖基底 Cookie，其余项原样保留
  function resolveCookie() {
    var captured = String(store(KEY_COOKIE) || "").trim();
    var wholeArg = nz(args.cookie);
    var base = captured || wholeArg;

    var manual = {
      "PB3_SESSION": nz(args.pb3_session),
      "A2": nz(args.a2)
    };

    var seen = {};
    var overridden = [];
    var result = [];

    cookieEntries(base).forEach(function (e) {
      var name = e[0];
      var value = e[1];
      if (manual[name]) {
        if (value !== manual[name]) overridden.push(name);
        value = manual[name];
      }
      result.push(name + "=" + value);
      seen[name] = true;
    });

    Object.keys(manual).forEach(function (name) {
      if (!manual[name] || seen[name]) return;
      result.push(name + "=" + manual[name]);
      overridden.push(name);
      seen[name] = true;
    });

    var missing = ["A2"].filter(function (n) { return !seen[n]; });

    var source = [];
    if (captured) source.push("抓取保存");
    if (wholeArg) source.push("参数 COOKIE");
    if (overridden.length) source.push("手动覆盖 " + overridden.join("/"));

    return {
      cookie: result.join("; "),
      missing: missing,
      source: source.length ? source.join(" + ") : "无",
      hasSession: !!seen["PB3_SESSION"]
    };
  }

  function headers(cookie) {
    return {
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      "Cookie": cookie,
      "Referer": BASE + "/",
      "User-Agent": UA
    };
  }

  /* ---------------- 抓 Cookie ---------------- */

  function capture() {
    var cookie = headerOf($request.headers, "Cookie");
    var url = String(($request && $request.url) || "");
    log("命中请求:", url);

    if (!cookie) {
      log("本次请求无 Cookie，跳过");
      save(KEY_SEEN, JSON.stringify({ t: Date.now(), ok: false, keys: [], url: url }));
      finish();
      return;
    }

    var map = cookieMap(cookie);
    // 诊断记录：无论是否登录都留痕，签到脚本据此判断「有没有抓到请求」
    save(KEY_SEEN, JSON.stringify({
      t: Date.now(),
      ok: !!map["A2"],
      keys: Object.keys(map),
      url: url
    }));

    if (!map["A2"]) {
      log("未包含 A2（未登录或页面为游客态），忽略；字段:", Object.keys(map).join(","));
      finish();
      return;
    }

    var prev = store(KEY_COOKIE);
    if (prev === cookie) { finish(); return; }

    save(KEY_COOKIE, cookie);
    var keys = Object.keys(map).filter(function (k) { return NEEDED.indexOf(k) >= 0; });
    log("已保存 Cookie，字段:", keys.join(","));

    if (!prev) {
      push("V2EX Cookie", "✅ 已获取登录 Cookie", "必要字段：" + keys.join("、") + "\n之后每天会自动签到");
    } else {
      var oldMap = cookieMap(prev);
      if (oldMap["A2"] && oldMap["A2"] !== map["A2"]) {
        push("V2EX Cookie", "🔄 登录态已更新", "A2 变化，已覆盖保存");
      } else {
        log("Cookie 已刷新（A2 未变）");
      }
    }
    finish();
  }

  // 未抓到 Cookie 时，根据诊断记录给出可执行的排查结论
  function captureDiagnosis() {
    var raw = store(KEY_SEEN);
    if (!raw) {
      return "从未捕获到任何 v2ex 请求：请确认 MitM 证书已安装并信任、浏览器关闭 HTTP/3（QUIC）、"
        + "然后强制刷新 https://www.v2ex.com/ 再看 Surge 日志中有无 [v2ex] 命中请求";
    }
    var seen;
    try { seen = JSON.parse(raw); } catch (e) { return "抓取记录损坏，请重新浏览 v2ex 触发抓取"; }

    var keys = (seen.keys || []).join(",") || "无";
    if (seen.ok) {
      return "曾抓到含 A2 的请求，但保存的 Cookie 现在读取不到 A2，请重新访问 v2ex 触发一次抓取";
    }
    return "已捕获到请求（" + (seen.url || "") + "）但 Cookie 里没有 A2，字段：" + keys
      + "；说明浏览器当前处于未登录状态，请先登录 v2ex 再刷新页面";
  }

  /* ---------------- 签到 ---------------- */

  function getPage(url, cb) {
    $httpClient.get({ url: url, headers: headers(currentCookie), timeout: 20 }, function (error, resp, data) {
      if (error) { cb(String(error), null, null); return; }
      cb(null, resp || {}, String(data || ""));
    });
  }

  var currentCookie = "";

  function stepMission(cookie, cb) {
    currentCookie = cookie;
    log("GET /mission/daily");
    getPage(BASE + "/mission/daily", function (error, resp, html) {
      if (error) { cb({ state: "error", detail: "请求失败：" + error }); return; }

      if (html.indexOf("你要查看的页面需要先登录") >= 0) {
        cb({ state: "noauth" });
        return;
      }
      if (html.indexOf("每日登录奖励已领取") >= 0) {
        var streak = /已连续登录 (\d+) 天/.exec(html);
        cb({ state: "done", streak: streak ? streak[1] : "" });
        return;
      }
      var m = /once=(\d+)/.exec(html);
      if (m) { cb({ state: "ready", once: m[1] }); return; }

      cb({ state: "error", detail: "无法获取 once 参数（HTTP " + (resp && resp.status) + "，页面结构可能已变更）" });
    });
  }

  function stepRedeem(once, cb) {
    log("GET /mission/daily/redeem?once=" + once);
    getPage(BASE + "/mission/daily/redeem?once=" + once, function (error, resp, html) {
      if (error) { cb({ ok: false, detail: String(error) }); return; }

      var m = /已成功领取每日登录奖励 (\d+) 铜币/.exec(html);
      if (m) { cb({ ok: true, coins: m[1] }); return; }
      if (html.indexOf("每日登录奖励已领取") >= 0) { cb({ ok: true, already: true }); return; }
      cb({ ok: false, detail: "HTTP " + (resp && resp.status) + "，未匹配到奖励文案" });
    });
  }

  // 余额区按「图标文件名」锚定，避免依赖数字出现顺序
  // V2EX 结构形如：<div class="balance_area bigger"> 5 <img src="/static/img/gold@2x.png"> 20 <img ...silver...> 1234 <img ...bronze...> </div>
  // 某种币为 0 时该图标与数字会整体省略，所以缺失项按 0 处理
  function parseBalance(html) {
    var area = /class="balance_area[^"]*"[\s\S]{0,2000}?<\/div>/.exec(html);
    var scope = area ? area[0] : "";
    if (!scope) { log("未找到 balance_area 区块"); return null; }

    var coins = { gold: "", silver: "", bronze: "" };
    var found = 0;

    function grab(re, coinPos, numPos) {
      var m;
      while ((m = re.exec(scope))) {
        var coin = m[coinPos];
        var num = m[numPos];
        if (!coins[coin]) { coins[coin] = num; found++; }
      }
    }

    // 数字在前、图标在后
    grab(/(\d+)\s*<img[^>]*\/(gold|silver|bronze)[^>]*>/g, 2, 1);
    // 图标在前、数字在后
    if (found === 0) grab(/<img[^>]*\/(gold|silver|bronze)[^>]*>\s*(?:&nbsp;)?\s*(\d+)/g, 1, 2);
    // 兜底：仍是 0 个则退回「按顺序取文本数字」
    if (found === 0) {
      var nums = scope.replace(/<[^>]+>/g, " ").match(/\d+/g) || [];
      if (nums.length === 1) coins.bronze = nums[0];
      else if (nums.length === 2) { coins.silver = nums[0]; coins.bronze = nums[1]; }
      else if (nums.length >= 3) { coins.gold = nums[0]; coins.silver = nums[1]; coins.bronze = nums[2]; }
    }

    if (!coins.gold && !coins.silver && !coins.bronze) return null;
    log("余额解析：gold=" + (coins.gold || 0) + " silver=" + (coins.silver || 0) + " bronze=" + (coins.bronze || 0));
    return coins;
  }

  // 可选：/balance 补一条余额与今日奖励（best effort，失败不影响结论）
  function stepBalance(cb) {
    log("GET /balance");
    getPage(BASE + "/balance", function (error, resp, html) {
      if (error) { log("余额页请求失败：" + error); cb(); return; }

      var today = todayCompact();
      var reward = new RegExp("(?:" + today + "|" + today.replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3") + ") 的每日登录奖励 (\\d+) 铜币").exec(html);
      if (reward) note("今日奖励：" + reward[1] + " 铜币");

      var coins = parseBalance(html);
      if (coins) {
        note("账户余额：" + (coins.gold || 0) + " 金币 / " + (coins.silver || 0) + " 银币 / " + (coins.bronze || 0) + " 铜币");
      } else {
        log("余额区块解析失败，跳过余额展示（不影响签到结论）");
      }
      cb();
    });
  }

  function doCheckin() {
    var resolved = resolveCookie();

    if (!resolved.cookie || resolved.missing.length) {
      fail("❌ Cookie 不完整，缺少 " + resolved.missing.join(" / ") + "，请先浏览一次 v2ex 抓取或填参数 A2");
      note(captureDiagnosis());
      push("V2EX 签到", lines.join("\n"), false);
      finish();
      return;
    }
    note("Cookie 来源：" + resolved.source, false);
    if (!resolved.hasSession) log("提示：没有 PB3_SESSION，若签到失败请重新抓一次 Cookie");

    stepMission(resolved.cookie, function (r) {
      if (r.state === "error") {
        fail("❌ " + r.detail);
        push("V2EX 签到", lines.join("\n"), false);
        finish();
        return;
      }

      if (r.state === "noauth") {
        fail("❌ 登录失败，Cookie 可能已经失效（请重新登录 v2ex 抓取）");
        push("V2EX 签到", lines.join("\n"), false);
        finish();
        return;
      }

      if (r.state === "done") {
        note("ℹ️ 今日已签到，无需重复签到");
        if (r.streak) note("累计登录：" + r.streak + " 天");
        if (!balanceOn) { push("V2EX 签到", lines.join("\n"), true); finish(); return; }
        stepBalance(function () { push("V2EX 签到", lines.join("\n"), true); finish(); });
        return;
      }

      stepRedeem(r.once, function (res) {
        if (res.ok) {
          note(res.already ? "✅ 签到成功（今日已领取）" : "✅ 签到成功，获得 " + res.coins + " 铜币");
          if (!balanceOn) { push("V2EX 签到", lines.join("\n"), true); finish(); return; }
          stepBalance(function () { push("V2EX 签到", lines.join("\n"), true); finish(); });
          return;
        }

        // redeem 响应可能被 Cloudflare 拦截但奖励已到账：回查 mission 页二次确认
        log("领取响应异常（" + res.detail + "），回查 mission 页确认");
        stepMission(resolved.cookie, function (r2) {
          if (r2.state === "done") {
            note("✅ 签到成功（奖励已到账）");
            if (r2.streak) note("累计登录：" + r2.streak + " 天");
            if (!balanceOn) { push("V2EX 签到", lines.join("\n"), true); finish(); return; }
            stepBalance(function () { push("V2EX 签到", lines.join("\n"), true); finish(); });
            return;
          }
          fail("❌ 签到失败：" + res.detail);
          push("V2EX 签到", lines.join("\n"), false);
          finish();
        });
      });
    });
  }

  /* ---------------- 入口 ---------------- */

  var hasRequest = typeof $request !== "undefined" && $request && $request.headers;
  if (mode === "capture" || (!mode && hasRequest)) {
    capture();
  } else {
    doCheckin();
  }
})();
