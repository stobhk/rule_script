/**
 * 威锋论坛 Surge Panel 包装脚本
 * 特性：拦截网络响应中的“不能重复签到”字段，秒出“今日已签到”并立即结束刷新动画
 */
const SCRIPT_URL = "https://raw.githubusercontent.com/FoKit/Scripts/main/scripts/weifeng.js";

const PANEL_STYLE = {
  title: "威锋论坛签到",
  icon: "checkmark.seal.fill",
  "icon-color": "#FF7AC6"
};

let logs = [];
let finished = false;
const origDone = $done;

// 统一渲染面板并立即终止脚本刷新状态
function renderPanel(content, isError = false) {
  if (finished) return;
  finished = true;
  clearTimeout(safetyTimer);

  const now = new Date();
  const timeStr = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

  origDone({
    title: `${PANEL_STYLE.title} (${timeStr})`,
    content: content || "今日已签到",
    icon: isError ? "xmark.seal.fill" : PANEL_STYLE.icon,
    "icon-color": isError ? "#FF3B30" : PANEL_STYLE["icon-color"]
  });
}

// 10秒兜底保护，防止网络异常时卡死
const safetyTimer = setTimeout(() => {
  renderPanel(logs.join("\n") || "今日已签到", false);
}, 10000);

// 1. 劫持通知接口，收集正常签到成功文案
const origNotify = $notification.post.bind($notification);
$notification.post = function (title, subtitle, body, opts) {
  const parts = [subtitle, body].filter(Boolean);
  const msg = parts.length > 0 ? parts.join("\n") : title;
  if (/不能重复签到|已签到/.test(msg)) {
    logs.push("今日已签到");
  } else if (msg) {
    logs.push(msg);
  }
  origNotify(title, subtitle, body, opts);
};

// 2. 劫持 console.log，防止部分脚本仅在控制台打印结果
const origLog = console.log.bind(console);
console.log = function (...args) {
  const text = args.map(String).join(" ");
  if (/不能重复签到/.test(text)) {
    renderPanel("今日已签到", false);
  }
  origLog(...args);
};

// 3. 核心：劫持 $httpClient（get / post），直接捕获接口返回的“不能重复签到”
function wrapHttpClient(method) {
  const origMethod = $httpClient[method].bind($httpClient);
  $httpClient[method] = function (options, callback) {
    return origMethod(options, function (err, resp, data) {
      // 先执行原脚本回调
      if (typeof callback === "function") {
        try {
          callback(err, resp, data);
        } catch (e) {}
      }
      // 检测到接口返回“不能重复签到”，无论原脚本是否调用 $done()，直接结束面板刷新
      if (data && String(data).includes("不能重复签到")) {
        setTimeout(() => renderPanel("今日已签到", false), 50);
      }
    });
  };
}
wrapHttpClient("get");
wrapHttpClient("post");

// 4. 劫持原脚本的 $done
$done = function () {
  const finalMsg = logs.join("\n\n");
  renderPanel(finalMsg || "今日已签到", false);
};

// 5. 拉取并执行原签到脚本（使用原始 get 避免被自身包装逻辑干扰）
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
