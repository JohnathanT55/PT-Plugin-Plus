/**
 * Browser name for MCP session metadata. `__BROWSER__` is the build target and
 * is "chrome" for every Chromium browser that loads dist-chrome, so Chromium
 * variants are told apart at runtime. Only the brand name is reported.
 */
export function runtimeBrowserName(
  nav: { userAgent?: string; userAgentData?: { brands?: Array<{ brand: string }> } } | undefined = globalThis.navigator as never,
): string {
  if (__BROWSER__ === "firefox") return "firefox";
  const brands = (nav?.userAgentData?.brands ?? []).map((item) => item.brand.toLowerCase());
  const agent = nav?.userAgent ?? "";
  if (brands.some((brand) => brand.includes("edge")) || /\bEdg(?:A|iOS)?\//.test(agent)) return "edge";
  if (brands.some((brand) => brand.includes("opera")) || /\bOPR\//.test(agent)) return "opera";
  if (brands.some((brand) => brand.includes("brave"))) return "brave";
  return "chrome";
}

// Bridge error texts that are fixed strings and safe to show. Anything else
// (validation dumps, provider bodies) stays hidden behind the HTTP status.
const bridgeErrorMessages: Array<[RegExp, string]> = [
  [/^Multiple PTPP sessions/i, "MCP 同时连接了多个浏览器，但请求没有指定会话"],
  [/^Requested PTPP session is disconnected or expired/i, "当前浏览器的 MCP 会话已断开，请重新测试连接"],
  [/^MCP session not found or expired/i, "当前浏览器的 MCP 会话已断开，请重新测试连接"],
  [/^No PTPP extension is connected/i, "MCP 当前没有已连接的浏览器"],
  [/^Too many PTPP sessions/i, "MCP 连接的浏览器会话过多，请关闭不用的浏览器后重试"],
  [/^MCP bridge authorization failed/i, "MCP 令牌校验失败"],
  [/^Unsupported PTPP MCP protocol/i, "MCP 服务版本与插件不兼容"],
  [/^(?:MCP AI|AI 服务|AI 响应|请输入|请先配置)[^\n]{0,120}$/, ""],
];

export function safeBridgeErrorMessage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  for (const [pattern, message] of bridgeErrorMessages) {
    if (pattern.test(text)) return message || text.replace(/https?:\/\/\S+/gi, "[地址已隐藏]").slice(0, 160);
  }
  return undefined;
}