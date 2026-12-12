/** Pure helpers for HDSky's image-CAPTCHA attendance flow. */

export type THDSkyAttendanceResult = "success" | "alreadySigned" | "invalidCaptcha" | "failed";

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

export function parseHDSkyAttendanceResponse(data: unknown): THDSkyAttendanceResult {
  if (typeof data === "string") {
    try {
      return parseHDSkyAttendanceResponse(JSON.parse(data));
    } catch {
      const message = data.trim().toLowerCase();
      if (message.includes("已签到") || message.includes("already")) return "alreadySigned";
      if (message.includes("验证码") || message.includes("invalid_imagehash")) return "invalidCaptcha";
      if (message.includes("签到成功") || message.includes("签到完成") || message === "success") return "success";
      return "failed";
    }
  }
  if (!data || typeof data !== "object") return "failed";
  const payload = data as { success?: unknown; message?: unknown; error?: unknown; data?: unknown };
  if (isTruthySuccess(payload.success)) return "success";
  if (payload.data && typeof payload.data === "object") {
    const nested = parseHDSkyAttendanceResponse(payload.data);
    if (nested !== "failed") return nested;
  }
  const messageValue = payload.message ?? payload.error ?? payload.data;
  const message = typeof messageValue === "string" ? messageValue.trim().toLowerCase() : "";
  if (message === "date_unmatch" || message.includes("已签到") || message.includes("already")) {
    return "alreadySigned";
  }
  if (message === "invalid_imagehash" || message.includes("验证码")) return "invalidCaptcha";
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
