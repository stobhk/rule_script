/**
 * iKuuu Cookie 自动抓取（Surge 适配版）
 */
(function () {
  "use strict";

  var STORE_COOKIE = "ikuuu_org_cookie";
  var RUNTIME_SWITCH = "ikuuu_capture_switch";
  var VALID_CK = /(?:^|;\s*)(?:auth|uid|key|session|remember_[^=;]*)=[^;]/i;

  function parseParams(input) {
    var obj = {};
    if (!input) return obj;
    if (typeof input === "object") return input;
    var parts = String(input).split("&");
    for (var i = 0; i < parts.length; i++) {
      var eq = parts[i].indexOf("=");
      if (eq < 0) continue;
      var key = parts[i].slice(0, eq).trim();
      var val = parts[i].slice(eq + 1).trim();
      try { key = decodeURIComponent(key); } catch (e) {}
      try { val = decodeURIComponent(val); } catch (e) {}
      obj[key] = val;
    }
    return obj;
  }

  function asBool(v, def) {
    if (v === undefined || v === null || v === "") return def;
    if (typeof v === "boolean") return v;
    var s = String(v).trim().toLowerCase();
    if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
    if (s === "false" || s === "0" || s === "no" || s === "off") return false;
    return def;
  }

  var cfg = parseParams(typeof $argument !== "undefined" ? $argument : "");
  var enableNotify = asBool(cfg.notify, true);
  var modCapture = asBool(cfg.capture, true);

  function isCaptureOn() {
    var rt = "";
    try { rt = String($persistentStore.read(RUNTIME_SWITCH) || "").trim().toLowerCase(); } catch (e) {}
    if (rt === "on" || rt === "true" || rt === "1") return true;
    if (rt === "off" || rt === "false" || rt === "0") return false;
    return modCapture;
  }

  if (!isCaptureOn()) {
    return $done({});
  }

  var headers = ($request && $request.headers) || {};
  var ck = "";
  for (var k in headers) {
    if (k && k.toLowerCase() === "cookie" && headers[k]) {
      ck = String(headers[k]).trim();
      break;
    }
  }

  if (!ck || !VALID_CK.test(ck)) {
    return $done({});
  }

  var prev = "";
  try { prev = String($persistentStore.read(STORE_COOKIE) || ""); } catch (e) {}
  if (prev === ck) {
    return $done({});
  }

  var ok = false;
  try { ok = $persistentStore.write(ck, STORE_COOKIE); } catch (e) {}

  if (ok) {
    var ttlText = "";
    var m = ck.match(/expire_in=(\d{9,})/);
    if (m) {
      var diff = Number(m[1]) * 1000 - Date.now();
      if (diff > 0) {
        ttlText = diff >= 86400000
          ? "剩余有效：约 " + (diff / 86400000).toFixed(1) + " 天\n"
          : "剩余有效：约 " + Math.max(1, Math.round(diff / 3600000)) + " 小时\n";
      }
    }
    if (enableNotify) {
      $notification.post(
        "iKuuu Cookie 抓取",
        "Cookie 保存成功",
        ttlText + "可在 Surge 模块参数中将 capture 改为 false 以停止抓包。"
      );
    }
  } else if (enableNotify) {
    $notification.post("iKuuu Cookie 抓取", "保存失败", "写入 Surge 持久化存储失败。");
  }

  $done({});
})();
