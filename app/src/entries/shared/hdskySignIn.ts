import { detectHeaderSignInState, isSignInVerificationPage, type THeaderSignInState } from "./siteSignIn.ts";

export type THDSkyAttendanceResult = "success" | "alreadySigned" | "invalidCaptcha" | "needsManual" | "failed";

export type THDSkyPageState = THeaderSignInState | "needsManual" | "notLoggedIn";

function withoutInactiveMarkup(html: string): string {
  return html.replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
}

/** A script template or a site-wide attendance count cannot confirm this user's attendance. */
export function detectHDSkyPageState(html: string): THDSkyPageState {
  if (isSignInVerificationPage(html)) return "needsManual";
  if (/login(?:\.php|["'/?#])/i.test(html)) return "notLoggedIn";
  const state = detectHeaderSignInState(html, { siteId: "hdsky" });
  // Ambiguous old markers used to short-circuit the request. Keep them read-only.
  if (state !== "signed" && /已签到|已经签到|签到已得|签到成功/.test(html)) return "needsManual";
  return state;
}

/** Persist only failure categories, never URLs, service responses or image data. */
export function describeOcrFailure(status?: number): string {
  if (status === undefined) return "OCR 服务连接失败或响应中断";
  if (status >= 200 && status < 300) return "OCR 服务已响应，但未返回有效识别结果";
  return `OCR 服务返回 HTTP ${status}`;
}

function isTruthySuccess(value: unknown): boolean {
  return value === true || value === 1 || (typeof value === "string" && /^(?:true|1|ok|success)$/i.test(value.trim()));
}

export function parseHDSkyImageHash(data: unknown): string | undefined {
  if (typeof data === "string") {
    try {
      return parseHDSkyImageHash(JSON.parse(data));
    } catch {
      return undefined;
    }
  }
  if (!data || typeof data !== "object") return undefined;
  const payload = data as { success?: unknown; code?: unknown; data?: unknown };
  if (!isTruthySuccess(payload.success)) return undefined;
  const codeValue = typeof payload.code === "string" ? payload.code : payload.data;
  if (typeof codeValue !== "string") return undefined;
  const code = codeValue.trim();
  return code.length > 0 && code.length <= 128 ? code : undefined;
}

function isDuplicateAttendance(message: string): boolean {
  return /^(?:date_unmatch|(?:今日|今天)?已(?:经)?签到|already signed(?: in)?)[。.!！]?$/.test(message);
}

export function parseHDSkyAttendanceResponse(data: unknown): THDSkyAttendanceResult {
  if (typeof data === "string") {
    try {
      return parseHDSkyAttendanceResponse(JSON.parse(data));
    } catch {
      if (isSignInVerificationPage(data)) return "needsManual";
      const message = withoutInactiveMarkup(data)
        .replace(/<[^>]+>/g, " ")
        .trim()
        .toLowerCase();
      if (isDuplicateAttendance(message)) return "alreadySigned";
      if (message.includes("验证码") || message.includes("invalid_imagehash")) return "invalidCaptcha";
      if (/^(?:签到成功|签到完成)(?:[，,。！!]\s*(?:获得[\d.\s]+魔力)?)?$|^success$/.test(message)) return "success";
      if (/已签到|already|签到成功|签到完成/.test(data.toLowerCase())) return "needsManual";
      return "failed";
    }
  }
  if (!data || typeof data !== "object") return "failed";
  const payload = data as { success?: unknown; message?: unknown; error?: unknown; data?: unknown };
  const messages = [payload.message, payload.error, payload.data]
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim().toLowerCase());
  if (messages.some(isSignInVerificationPage)) return "needsManual";
  if (messages.some((value) => value === "invalid_imagehash" || value.includes("验证码"))) return "invalidCaptcha";
  if (messages.some(isDuplicateAttendance)) return "alreadySigned";
  if (messages.some((value) => /已签到|already|未签到成功|签到失败/.test(value))) return "needsManual";
  if (payload.error && payload.success === true) return "needsManual";
  if (payload.data && typeof payload.data === "object") {
    const nested = parseHDSkyAttendanceResponse(payload.data);
    if (nested === "success" && (payload.error || (payload.success !== undefined && payload.success !== true))) return "needsManual";
    if (nested !== "failed") return nested;
  }
  if (payload.success === true) return "success";
  if (isTruthySuccess(payload.success)) return "needsManual";
  return "failed";
}

export function buildCaptchaOcrUrl(endpoint: string): string | undefined {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (!/^https?:$/.test(url.protocol)) return undefined;
    // Accept either the service root or one of MoviePilot's concrete routes.
    // Keep returning the Base64 route for backwards-compatible callers; the
    // runtime derives the raw-image route from the same normalized endpoint.
    const serviceRoot = url.href.replace(/\/captcha\/(?:image|base64)$/i, "").replace(/\/$/, "");
    return `${serviceRoot}/captcha/base64`;
  } catch {
    return undefined;
  }
}

export function normalizeCaptchaText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim().replace(/\s+/g, "").toUpperCase();
  return /^[A-Z0-9]{6}$/.test(text) ? text : undefined;
}

/**
 * Parse OCR responses used by MoviePilot-compatible endpoints.
 * Accept raw six-character text or JSON envelopes (`result`, `text`, `code`,
 * or nested `data`), while rejecting error envelopes and bounding recursion.
 */
export function parseHDSkyOcrResponse(value: unknown, depth = 0): string | undefined {
  if (depth > 4) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    try {
      return parseHDSkyOcrResponse(JSON.parse(trimmed), depth + 1);
    } catch {
      return normalizeCaptchaText(trimmed);
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const payload = value as Record<string, unknown>;
  if (payload.error || payload.success === false) return undefined;
  for (const key of ["result", "text", "code", "data"] as const) {
    const candidate = payload[key];
    if (typeof candidate === "string") {
      const parsed = parseHDSkyOcrResponse(candidate, depth + 1);
      if (parsed) return parsed;
    } else if (candidate && typeof candidate === "object") {
      const parsed = parseHDSkyOcrResponse(candidate, depth + 1);
      if (parsed) return parsed;
    }
  }
  return undefined;
}
