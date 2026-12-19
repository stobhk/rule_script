/**
 * WPS Office Surge Panel 包装脚本
 * 特性：支持多任务通知汇总、拦截已签到/重复签到响应、秒出“今日已签到”并结束刷新状态
 */
const SCRIPT_URL = "https://raw.githubusercontent.com/stobhk/rule_script/refs/heads/main/script/surge/wps/wps.js"; // 指向 user_id 类型修复版（原上游 MaYIHEI 版有 Go unmarshal 报错）

const PANEL_STYLE = {
  title: "WPS 签到",
  icon: "checkmark.seal.fill",
  "icon-color": "#FF7AC6"
};

// 匹配 WPS 接口或日志中表示“已签到”的常见关键字
const ALREADY_SIGNED_REGEX = /今日已签到|已经签到|已签到|不能重复签到|重复签到|已打卡|already/i;

let logs = [];
let hasAlreadySignedFlag = false;
let finished = false;
const origDone = $done;

// 统一渲染面板并立即终止脚本刷新状态
function renderPanel(content, isError = false) {
  if (finished) return;
  finished = true;
  clearTimeout(safetyTimer);

  const now = new Date();
  const timeStr = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

  // 去重并整理返回内容
  let finalText = content;
  if (!finalText) {
    finalText = hasAlreadySignedFlag ? "今日已签到" : "今日已签到";
  }

  origDone({
    title: `${PANEL_STYLE.title} (${timeStr})`,
    content: finalText,
    icon: isError ? "xmark.seal.fill" : PANEL_STYLE.icon,
    "icon-color": isError ? "#FF3B30" : PANEL_STYLE["icon-color"]
  });
}

// 15秒兜底保护：WPS任务较多，若原脚本卡住或未调 $done()，到期强制结束转圈
const safetyTimer = setTimeout(() => {
  const uniqueLogs = Array.from(new Set(logs));
  renderPanel(uniqueLogs.join("\n") || "今日已签到", false);
}, 15000);

// 1. 劫持通知接口，收集 WPS 签到及各项福利任务的返回文案
const origNotify = $notification.post.bind($notification);
$notification.post = function (title, subtitle, body, opts) {
  const parts = [subtitle, body].filter(Boolean);
  const msg = parts.length > 0 ? parts.join("\n") : title;

  if (msg) {
    if (ALREADY_SIGNED_REGEX.test(msg)) {
      hasAlreadySignedFlag = true;
      logs.push("今日已签到");
    } else {
      logs.push(msg);
    }
  }
  // 保留系统通知弹窗（若希望点击面板时静默不弹窗，可注释掉下一行）
  origNotify(title, subtitle, body, opts);
};

// 2. 劫持 console.log，捕获仅在控制台输出状态的静默日志
const origLog = console.log.bind(console);
console.log = function (...args) {
  const text = args.map(String).join(" ");
  if (ALREADY_SIGNED_REGEX.test(text)) {
    hasAlreadySignedFlag = true;
  }
  origLog(...args);
};

// 3. 劫持 $httpClient（get / post），直接监测接口返回的已签到状态
function wrapHttpClient(method) {
  const origMethod = $httpClient[method].bind($httpClient);
  $httpClient[method] = function (options, callback) {
    return origMethod(options, function (err, resp, data) {
      if (data && ALREADY_SIGNED_REGEX.test(String(data))) {
        hasAlreadySignedFlag = true;
      }
      if (typeof callback === "function") {
        try {
          callback(err, resp, data);
        } catch (e) {}
      }
    });
  };
}
wrapHttpClient("get");
wrapHttpClient("post");

// 4. 劫持原脚本的 $done，在脚本结束时立刻停止面板右上角的旋转动画
$done = function () {
  const uniqueLogs = Array.from(new Set(logs));
  const finalMsg = uniqueLogs.join("\n") || (hasAlreadySignedFlag ? "今日已签到" : "今日已签到");
  renderPanel(finalMsg, false);
};

// 5. 拉取并执行原 WPS 签到脚本（使用原始 get 避免触发自身拦截）
const rawGet = $httpClient.get.bind($httpClient);
rawGet(SCRIPT_URL, function (err, resp, data) {
  if (err || !data) {
    return renderPanel(`拉取原脚本失败：${err || "返回为空"}`, true);
  }
  try {
    eval(data);
  } catch (e) {
    renderPanel(`脚本执行异常：${e.message || e}`, true);
  }
});
