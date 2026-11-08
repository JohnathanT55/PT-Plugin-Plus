import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import type { ISiteSignInDefinition } from "../../app/src/packages/site/types/site.ts";
import {
  canRunSiteSignIn,
  classifySignInError,
  classifySignInResponse,
  isSuccessfulSignIn,
  normalizeSiteSignInRecord,
  normalizeSignInDefinition,
  updateSiteSignInState,
} from "../../app/src/entries/shared/siteSignIn.ts";
import {
  buildCaptchaOcrUrl,
  normalizeCaptchaText,
  parseHDSkyOcrResponse,
  parseHDSkyAttendanceResponse,
  parseHDSkyImageHash,
} from "../../app/src/entries/shared/hdskySignIn.ts";

const definition: ISiteSignInDefinition = {
  enabled: true,
  path: "/attendance",
  method: "post",
  cooldownMinutes: 1,
  success: { responseTextIncludes: ["签到成功"] },
  alreadySigned: { responseTextIncludes: ["今日已签到"] },
  notLoggedIn: { statusCodes: [401] },
};
const normalized = normalizeSignInDefinition(definition)!;
assert.equal(normalized.path, "/attendance");
assert.equal(normalized.cooldownMinutes, 360, "sign-in cooldown has a six-hour safety floor");
assert.equal(normalizeSignInDefinition({ ...definition, path: "https://private.example/attendance" }), undefined);
assert.equal(normalizeSignInDefinition({ ...definition, path: "//private.example/attendance" }), undefined);
assert.equal(normalizeSignInDefinition({ ...definition, data: { passkey: "secret" } }), undefined);
assert.equal(classifySignInResponse(definition, { status: 200, data: "签到成功" }), "success");
assert.equal(classifySignInResponse(definition, { status: 200, data: "今日已签到" }), "alreadySigned");
assert.equal(classifySignInResponse(definition, { status: 401, data: "login" }), "notLoggedIn");
assert.equal(classifySignInResponse(definition, { status: 200, data: "unknown" }), "failed");
assert.equal(parseHDSkyImageHash({ success: true, code: "abc123" }), "abc123");
assert.equal(parseHDSkyImageHash({ success: "true", data: "abc123" }), "abc123");
assert.equal(parseHDSkyImageHash('{"success":true,"code":"abc123"}'), "abc123");
assert.equal(parseHDSkyImageHash({ success: false, code: "abc123" }), undefined);
assert.equal(parseHDSkyAttendanceResponse({ success: true }), "success");
assert.equal(parseHDSkyAttendanceResponse('{"success":false,"message":"date_unmatch"}'), "alreadySigned");
assert.equal(parseHDSkyAttendanceResponse({ success: false, message: "date_unmatch" }), "alreadySigned");
assert.equal(parseHDSkyAttendanceResponse({ success: false, message: "invalid_imagehash" }), "invalidCaptcha");
assert.equal(parseHDSkyAttendanceResponse({ success: "true" }), "success");
assert.equal(parseHDSkyAttendanceResponse({ success: false, data: "already signed" }), "alreadySigned");
assert.equal(parseHDSkyAttendanceResponse("签到成功"), "success");
assert.equal(parseHDSkyAttendanceResponse("<div>签到完成，获得 10 魔力</div>"), "success");
assert.equal(parseHDSkyAttendanceResponse({ success: false, data: { message: "今日已签到" } }), "alreadySigned");
assert.equal(buildCaptchaOcrUrl("https://movie-pilot.org"), "https://movie-pilot.org/captcha/base64");
assert.equal(buildCaptchaOcrUrl(""), undefined);
assert.equal(normalizeCaptchaText(" ab12c3 "), "AB12C3");
assert.equal(normalizeCaptchaText("short"), undefined);
assert.equal(parseHDSkyOcrResponse("AB12C3"), "AB12C3", "OCR accepts raw six-character text");
assert.equal(parseHDSkyOcrResponse('{"result":"ab12c3"}'), "AB12C3", "OCR parses JSON result envelopes");
assert.equal(parseHDSkyOcrResponse('{"text":"ZX90Q1"}'), "ZX90Q1", "OCR parses JSON text envelopes");
assert.equal(parseHDSkyOcrResponse('{"data":{"result":"LM45N6"}}'), "LM45N6", "OCR parses nested JSON envelopes");
assert.equal(parseHDSkyOcrResponse('{"success":false,"error":"unavailable"}'), undefined, "OCR rejects error envelopes");
assert.equal(parseHDSkyOcrResponse('{"result":"not-six"}'), undefined, "OCR rejects malformed results");
assert.equal(
  parseHDSkyOcrResponse('{"data":{"data":{"data":{"data":{"data":{"result":"AB12C3"}}}}}}'),
  undefined,
  "OCR parsing has a bounded nesting depth",
);
assert.equal(
  classifySignInResponse(definition, { status: 200, data: "cf-chl-captcha challenge-platform" }),
  "needsManual",
);
assert.equal(
  classifySignInResponse(
    { ...definition, success: { statusCodes: [200], responseTextExcludes: ["每日签到"] } },
    { status: 200, data: "签到完成" },
  ),
  "success",
);
assert.equal(
  classifySignInResponse(
    { ...definition, success: { statusCodes: [200], responseTextExcludes: ["每日签到"] } },
    { status: 200, data: "每日签到" },
  ),
  "failed",
  "an excluded marker must prevent status-only success classification",
);
const genericDefinition = {
  ...definition,
  source: "generic" as const,
  success: { statusCodes: [200], responseTextExcludes: ["login.php"] },
  alreadySigned: { responseTextIncludes: ["已签到"] },
};
assert.equal(
  classifySignInResponse(genericDefinition, { status: 200, data: "<a>签到</a>" }),
  "needsManual",
  "generic HTTP 200 pages without attendance evidence require manual confirmation",
);
assert.equal(
  classifySignInResponse(genericDefinition, { status: 200, data: "签到成功，获得 10 魔力" }),
  "success",
  "generic attendance evidence is accepted",
);

const ptTimeDefinition = readFileSync("app/src/packages/site/definitions/pttime.ts", "utf8");
assert(ptTimeDefinition.includes('path: "/attendance.php"'), "PTTime declares the MoviePilot attendance endpoint");
assert(ptTimeDefinition.includes('responseTextIncludes: ["签到成功"]'), "PTTime success marker is declared");
assert(ptTimeDefinition.includes('responseTextIncludes: ["login.php"]'), "PTTime login expiry marker is declared");
const ptTimeAlreadySigned = JSON.parse(ptTimeDefinition.match(/alreadySigned: \{ responseTextIncludesAny: (\[[^\]]+\])/u)![1]);
for (const marker of ptTimeAlreadySigned) {
  assert.equal(
    classifySignInResponse({ ...definition, alreadySigned: { responseTextIncludesAny: ptTimeAlreadySigned } }, { status: 200, data: marker }),
    "alreadySigned",
    `PTTime recognizes the individual already-signed marker: ${marker}`,
  );
}

const u2Definition = readFileSync("app/src/packages/site/definitions/u2.ts", "utf8");
assert(u2Definition.includes('submitPath: "/showup.php?action=show"'), "U2 declares its dynamic form submit path");
assert(u2Definition.includes('hiddenFieldNames: ["req", "hash", "form"]'), "U2 declares bounded hidden form fields");
assert(u2Definition.includes("randomSubmitOption: true"), "U2 selects one declared submit option");
assert.equal(
  normalizeSignInDefinition({ ...definition, form: { submitPath: "https://evil.example", hiddenFieldNames: ["x"] } }),
  undefined,
  "dynamic sign-in forms must keep their submit path relative",
);
const hdskyDefinition = readFileSync("app/src/packages/site/definitions/hdsky.ts", "utf8");
assert(hdskyDefinition.includes('path: "/"'), "HDSky checks the authenticated home page before CAPTCHA attendance");
assert(hdskyDefinition.includes("image_code_ajax.php"), "HDSky declares the image-hash CAPTCHA flow");
assert(hdskyDefinition.includes("showup.php"), "HDSky attendance submits through showup.php");
assert(hdskyDefinition.includes('source: "site"'), "HDSky uses an explicit site sign-in rule");
assert(hdskyDefinition.includes("browserNavigation: true"), "HDSky keeps the manual browser-open capability in its metadata");
assert(hdskyDefinition.includes("manualOnUnmatched: true"), "HDSky routes CAPTCHA pages to manual completion");
assert.equal(
  classifySignInResponse(
    {
      ...genericDefinition,
      source: "site",
      manualOnUnmatched: true,
      success: { responseTextIncludes: ["签到成功"] },
    },
    { status: 200, data: "<html><body>HDSky attendance page</body></html>" },
  ),
  "needsManual",
  "an inconclusive HDSky attendance page requires CAPTCHA/manual completion",
);
assert.equal(
  classifySignInResponse(
    {
      ...genericDefinition,
      source: "site",
      manualOnUnmatched: true,
      success: { responseTextIncludes: ["签到成功"] },
      alreadySigned: { responseTextIncludesAny: ["已签到", "今日已签到"] },
    },
    { status: 200, data: "今日已签到" },
  ),
  "alreadySigned",
  "HDSky already-signed marker is recognized",
);
const myDataSignInDialog = readFileSync("app/src/entries/options/views/Overview/MyData/SiteSignInDialog.vue", "utf8");
assert(myDataSignInDialog.includes('value="history"'), "My Data sign-in dialog exposes sign-in history");
assert(myDataSignInDialog.includes('value="settings"'), "My Data sign-in dialog exposes sign-in settings");
assert(myDataSignInDialog.includes("recentHistory"), "My Data sign-in dialog exposes a multi-day history");
assert(myDataSignInDialog.includes("offset = 6"), "My Data sign-in dialog keeps the visible daily history compact");
assert(myDataSignInDialog.includes("historySiteItems"), "My Data sign-in history filters to enabled sites");
assert(myDataSignInDialog.includes("settingsSiteItems"), "My Data sign-in settings defaults to enabled sites");
assert(myDataSignInDialog.includes("showDisabledSites"), "My Data sign-in settings can reveal disabled sites on demand");
assert(myDataSignInDialog.includes("siteSignInCaptcha"), "My Data sign-in settings explains CAPTCHA/manual site flows");
assert(myDataSignInDialog.includes("siteSignInOcrEndpoint"), "My Data sign-in settings exposes the OCR endpoint");
assert(myDataSignInDialog.includes("v-dialog"), "My Data sign-in uses a local modal dialog");
const historyLayout = myDataSignInDialog.match(/<v-list-item v-for="item in historySiteItems"[\s\S]*?<\/v-list-item>/)?.[0] ?? "";
assert(historyLayout.includes("site-signin-site-name"), "sign-in history renders site names in a dedicated row");
assert(historyLayout.includes("site-signin-last-attempt"), "sign-in history renders attempt time separately from dates");
assert(historyLayout.includes("site-signin-error"), "sign-in errors have their own wrapping row");
assert(historyLayout.includes("site-signin-days"), "daily date chips have an independent visible row");
assert(!historyLayout.includes("#subtitle"), "history dates do not share Vuetify's line-clamped subtitle slot");
const siteUtility = readFileSync("app/src/entries/offscreen/utils/site.ts", "utf8");
assert(siteUtility.includes('setDefault("signInEnabled", false)'), "site sign-in remains opt-in for newly added sites");
assert(siteUtility.includes("该站点签到未启用，请在签到设置中开启"), "disabled sign-in has a distinct actionable message");
assert(siteUtility.includes("runHDSkySignIn"), "HDSky uses its dedicated CAPTCHA attendance flow");
assert(siteUtility.includes("parseHDSkyOcrResponse"), "HDSky parses MoviePilot-compatible OCR JSON responses");
assert(siteUtility.includes("base64_img"), "HDSky supports MoviePilot-compatible base64 JSON OCR fallback");
assert(siteUtility.includes("return { siteId, ...previous }"), "cooldown returns the prior real outcome without creating a false error");
const userInfoSettings = readFileSync("app/src/entries/options/views/Settings/SetBase/UserInfoWindow.vue", "utf8");
assert(!userInfoSettings.includes("siteSignInEnabled"), "the old user-info settings page no longer duplicates sign-in controls");
const siteIndex = readFileSync("app/src/packages/site/index.ts", "utf8");
assert(siteIndex.includes('source: "generic"'), "ordinary NexusPHP sites expose an explicitly labelled generic rule");
assert(siteIndex.includes('alreadySigned: { responseTextIncludesAny:'), "generic already-signed phrases are alternatives, not simultaneous requirements");
assert(siteIndex.includes("browserNavigation: true"), "the generic NexusPHP rule can fall back to a browser session");
assert(
  siteIndex.includes('path: "/attendance.php"'),
  "the generic NexusPHP rule uses the conventional attendance endpoint",
);
const alarmSource = readFileSync("app/src/entries/background/utils/alarms.ts", "utf8");
const autoSignInScheduler = alarmSource.match(
  /jobs\.scheduleJob\(\{[\s\S]*?id: EJobType\.AutoSignIn,[\s\S]*?execute: autoSignInTick,[\s\S]*?\}\);/,
);
assert(autoSignInScheduler, "automatic sign-in is registered with the browser alarm scheduler");
assert(autoSignInScheduler[0].includes("duration: 1000 * 60 * 10"), "automatic sign-in is checked at the low-frequency ten-minute cadence");
assert(autoSignInScheduler[0].includes("immediate: false"), "automatic sign-in waits for the first full scheduler interval");
assert(autoSignInScheduler[0].includes("execute: autoSignInTick"), "the alarm scheduler invokes the guarded automatic sign-in tick");
for (const [file, marker] of [
  ["btschool.ts", 'path: "/index.php?action=addbonus"'],
  ["hares.ts", 'path: "/attendance.php?action=sign"'],
  ["hdarea.ts", 'path: "/sign_in.php"'],
  ["hdcity.ts", 'path: "/sign"'],
  ["nexushd.ts", 'path: "/signin.php"'],
  ["pter.ts", 'path: "/attendance-ajax.php"'],
  ["yemapt.ts", 'path: "/api/consumer/checkIn"'],
] as const) {
  assert(
    readFileSync(`app/src/packages/site/definitions/${file}`, "utf8").includes(marker),
    `${file} declares a MoviePilot attendance endpoint`,
  );
}

const now = 1_000_000;
assert.equal(isSuccessfulSignIn("success"), true);
assert.equal(isSuccessfulSignIn("alreadySigned"), true);
assert.equal(isSuccessfulSignIn("failed"), false);
const legacySuccessfulRecord = normalizeSiteSignInRecord({
  status: "alreadySigned" as const,
  error: "签到冷却中，预计稍后可再次尝试。",
  history: [{ date: "1970-01-01", status: "alreadySigned" as const, error: "旧的误报错误" }],
});
assert.equal(legacySuccessfulRecord.error, undefined, "legacy successful summary drops stale cooldown errors");
assert.equal(legacySuccessfulRecord.history?.[0].error, undefined, "legacy successful history drops stale errors");
const legacyCooldownError = normalizeSiteSignInRecord({
  status: "failed" as const,
  error: "签到冷却中，预计 11/5/2026, 7:22:32 PM 后可再次尝试。",
  history: [{ date: "1970-01-01", status: "failed" as const, error: "签到冷却中，预计 11/5/2026, 7:22:32 PM 后可再次尝试。" }],
});
assert.equal(legacyCooldownError.error, undefined, "legacy scheduler cooldown text is not presented as a failure");
assert.equal(legacyCooldownError.history?.[0].error, undefined, "legacy cooldown text is removed from daily history");
const success = updateSiteSignInState(undefined, "success", now, 360);
assert.equal(success.nextRunAt, now + 360 * 60_000);
assert.equal(success.history?.length, 1);
assert.equal(success.history?.[0].status, "success");
const nextDay = updateSiteSignInState(success, "failed", now + 24 * 60 * 60_000, 360, "captcha required");
assert.equal(nextDay.history?.length, 2, "daily history retains previous days");
assert.equal(nextDay.history?.[0].status, "failed");
const sameDay = updateSiteSignInState(nextDay, "alreadySigned", now + 24 * 60 * 60_000 + 1, 360);
assert.equal(sameDay.history?.length, 2, "retries on the same day update instead of duplicating");
assert.equal(sameDay.history?.[0].status, "alreadySigned");
const staleSuccess = normalizeSiteSignInRecord({
  ...success,
  status: "success" as const,
  error: "previous attempt failed",
  history: [{ date: success.history![0].date, status: "success" as const, error: "previous attempt failed" }],
});
assert.equal(staleSuccess.error, undefined, "successful latest state cannot retain an earlier failure message");
assert.equal(staleSuccess.history?.[0].error, undefined, "successful day cannot retain an earlier failure message");
const successThenFailureSameDay = updateSiteSignInState(success, "failed", now + 500, 360, "second request failed");
assert.equal(successThenFailureSameDay.lastSuccessAt, now, "a later failed retry preserves the confirmed success time");
assert.equal(successThenFailureSameDay.history?.[0].status, "success", "a failed retry does not overwrite a confirmed same-day attendance");
assert.equal(successThenFailureSameDay.history?.[0].successAt, now, "the successful daily record retains its success timestamp");
assert.equal(successThenFailureSameDay.error, "second request failed", "the summary may show the actual latest failed attempt");
assert(!canRunSiteSignIn(success, { now: now + 1, cooldownMinutes: 360, enabled: true, paused: false }));
assert(!canRunSiteSignIn(undefined, { now, cooldownMinutes: 360, enabled: false, paused: false }));
assert(!canRunSiteSignIn(undefined, { now, cooldownMinutes: 360, enabled: true, paused: true }));
assert(canRunSiteSignIn(undefined, { now, cooldownMinutes: 360, enabled: true, paused: false }));

const failed = updateSiteSignInState(undefined, "failed", now, 360, "Request failed: passkey=secret-token");
assert.equal(failed.failureCount, 1);
assert(!failed.error?.includes("secret-token"));
assert.equal(classifySignInError(new Error("Cloudflare challenge")).status, "needsManual");

console.log("Site sign-in capability, status, cooldown, and redaction tests passed.");
