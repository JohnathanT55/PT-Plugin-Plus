import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import type { ISiteSignInDefinition } from "../../app/src/packages/site/types/site.ts";
import {
  canRunSiteSignIn,
  detectHeaderSignInState,
  nextDailySignInAt,
  nextSignInRunAt,
  SIGN_IN_DAILY_RETRY_LIMIT,
  classifySignInError,
  classifySignInResponse,
  isSuccessfulSignIn,
  normalizeSiteSignInRecord,
  normalizeSignInDefinition,
  updateSiteSignInState,
  type ISiteSignInRecord,
} from "../../app/src/entries/shared/siteSignIn.ts";
import {
  buildCaptchaOcrUrl,
  describeOcrFailure,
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
assert.match(describeOcrFailure(), /连接失败/);
assert.match(describeOcrFailure(503), /HTTP 503/);
assert.match(describeOcrFailure(200), /未返回有效识别结果/);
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
assert(canRunSiteSignIn(success, { now: now + 1, cooldownMinutes: 360, enabled: true, paused: false }), "a success recorded before header verification is re-checked once");
const verifiedSuccess = updateSiteSignInState(undefined, "success", now, 360, undefined, { verified: true, evidence: "首页顶栏确认已签到" });
assert.equal(verifiedSuccess.verified, true);
assert.equal(verifiedSuccess.history?.[0].verified, true);
assert(!canRunSiteSignIn(verifiedSuccess, { now: now + 1, cooldownMinutes: 360, enabled: true, paused: false }), "a header-confirmed success is not repeated");
const unverifiedFailure = updateSiteSignInState(undefined, "failed", now, 360, "x", { verified: false });
assert(!canRunSiteSignIn(unverifiedFailure, { now: now + 1, cooldownMinutes: 360, enabled: true, paused: false }), "an explicit unverified record follows nextRunAt instead of looping");
assert(!canRunSiteSignIn(undefined, { now, cooldownMinutes: 360, enabled: false, paused: false }));
assert(!canRunSiteSignIn(undefined, { now, cooldownMinutes: 360, enabled: true, paused: true }));
assert(canRunSiteSignIn(undefined, { now, cooldownMinutes: 360, enabled: true, paused: false }));

const failed = updateSiteSignInState(undefined, "failed", now, 360, "Request failed: passkey=secret-token");
assert.equal(failed.failureCount, 1);
assert(!failed.error?.includes("secret-token"));
assert.equal(classifySignInError(new Error("Cloudflare challenge")).status, "needsManual");

// User bars from real NexusPHP sites before attendance.
const unsignedBars = [
  '<a href="attendance.php" class="faqlink">[签到得魔力]</a>',
  '魔力值 [<a href="mybonus.php">使用</a>]: 32,040.9 <a href="attendance.php">[签到得魔力]</a> [<a href="medal.php">勋章</a>]',
  '邀请 [<a href="invite.php">发送</a>]: 0 [<a href="#" id="showup">签到</a>]',
  '<a href="attendance.php"><b>[签到得魔力]</b></a> 做种积分: 3,209',
  '35595.4[<a href="attendance.php">签到领魔力</a>(补签卡0枚)]',
];
for (const bar of unsignedBars) assert.equal(detectHeaderSignInState(bar), "unsigned", bar);
for (const bar of [
  '<a href="attendance.php">[签到已得 30]</a>',
  '[<a href="#">已签到</a>]',
  '<a href="attendance.php">今日已签到</a>',
  '36332.2[<a href="attendance.php?type=list">签到详情</a><span>(补签卡0枚)</span>]',
]) assert.equal(detectHeaderSignInState(bar), "signed", bar);
assert.equal(detectHeaderSignInState('<p>今日已签到 120 人，签到排行</p><a href="index.php">首页</a>'), "unknown", "attendance statistics never decide the state");
assert.equal(detectHeaderSignInState('<a>[签到得魔力]</a><a>[签到已得 5]</a>'), "unknown", "contradicting links are not trusted");

// The generic NexusPHP rule no longer treats counters or plain HTTP 200 as attendance.
const genericSource = readFileSync(new URL("../../app/src/packages/site/index.ts", import.meta.url), "utf8");
assert(!genericSource.includes('success: { statusCodes: [200]'), "generic sign-in success requires a result sentence");
const strictGeneric: ISiteSignInDefinition = {
  enabled: true,
  source: "generic",
  path: "/attendance.php",
  success: { responseTextIncludesAny: ["签到成功", "这是您的第", "本次签到获得"], responseTextExcludes: ["login.php"] },
  alreadySigned: { responseTextIncludesAny: ["今天已经签到", "今日已经签到", "您今天已经签到过了", "已经签到过了", "请勿重复签到"] },
  notLoggedIn: { responseTextIncludes: ["login.php"] },
};
assert.notEqual(classifySignInResponse(strictGeneric, { status: 200, data: "<p>今日已签到 120 人</p><a>[签到得魔力]</a>" }), "alreadySigned");
assert.notEqual(classifySignInResponse(strictGeneric, { status: 200, data: "<p>欢迎</p>" }), "success");
assert.equal(classifySignInResponse(strictGeneric, { status: 200, data: "签到成功，这是您的第 12 次签到，本次签到获得 30 魔力" }), "success");
assert.equal(classifySignInResponse(strictGeneric, { status: 200, data: "您今天已经签到过了，请勿重复刷新" }), "alreadySigned");

// Daily schedule: exactly at the configured local time, retries the same day.
const base = new Date(2026, 11, 8, 13, 30, 0).getTime();
assert.equal(new Date(nextDailySignInAt(base, "00:00")).getDate(), 9);
assert.equal(new Date(nextDailySignInAt(base, "00:00")).getHours(), 0);
assert.equal(new Date(nextDailySignInAt(base, "18:15")).getHours(), 18, "a later time today is used the same day");
assert.equal(nextDailySignInAt(new Date(2026, 11, 8, 0, 0, 0).getTime(), "00:00"), new Date(2026, 11, 9, 0, 0, 0).getTime(), "the current minute schedules tomorrow");
assert.equal(nextDailySignInAt(base, "bad"), nextDailySignInAt(base, "00:00"), "invalid times fall back to midnight");
assert.equal(nextSignInRunAt("failed", base, "00:00", 1), base + 60 * 60_000, "a failed attempt retries an hour later");
assert.equal(nextSignInRunAt("failed", base, "00:00", SIGN_IN_DAILY_RETRY_LIMIT), nextDailySignInAt(base, "00:00"), "retries stop after the daily limit");
assert.equal(nextSignInRunAt("success", base, "00:00", 0), nextDailySignInAt(base, "00:00"));
assert.equal(nextSignInRunAt("needsManual", base, "00:00", 0), nextDailySignInAt(base, "00:00"), "manual-only results are not retried automatically");
assert.equal(nextSignInRunAt("failed", new Date(2026, 11, 8, 23, 30).getTime(), "00:00", 1), new Date(2026, 11, 9, 0, 0).getTime(), "a retry never skips the next daily run");

// Exercise the same state transition the offscreen worker persists, including restarts.
const midnight = new Date(2026, 11, 8, 0, 0).getTime();
const hour = 60 * 60_000;
const scheduledFailure = (previous: ISiteSignInRecord | undefined, at: number, force = false) =>
  updateSiteSignInState(previous, "failed", at, 1440, "offline", { dailyTime: "00:00", force });
let record: ISiteSignInRecord | undefined;
const attempts: number[] = [];
for (let minute = 0; minute < 72 * 60; minute += 10) {
  const at = midnight + minute * 60_000;
  if (!canRunSiteSignIn(record, { enabled: true, paused: false, now: at, cooldownMinutes: 1440 })) continue;
  attempts.push(minute / 60);
  record = scheduledFailure(record, at);
  assert.equal(record.dailyAutomaticFailures, 1 + (minute / 60) % 24);
  assert.equal(record.failureCount, attempts.length, "the failure streak remains independent of daily retries");
  record = JSON.parse(JSON.stringify(record));
}
assert.deepEqual(attempts, [0, 1, 2, 3, 24, 25, 26, 27, 48, 49, 50, 51]);
assert.equal(record?.history?.length, 3);
const forced = scheduledFailure(record, midnight + 52 * hour, true);
assert.equal(forced.nextRunAt, midnight + 72 * hour, "manual failure cannot reopen an exhausted schedule");
assert.equal(forced.dailyAutomaticFailures, 4);
const firstFailure = scheduledFailure(undefined, midnight);
const manual = scheduledFailure(firstFailure, midnight + hour / 2, true);
assert.equal(manual.dailyAutomaticFailures, 1);
assert.equal(manual.nextRunAt, midnight + hour, "manual failure preserves the pending retry");
assert.equal(scheduledFailure(manual, midnight + hour).dailyAutomaticFailures, 2);
const legacy = { status: "failed" as const, lastAttemptAt: midnight, failureCount: 40 };
assert.equal(scheduledFailure(legacy, midnight + hour).dailyAutomaticFailures, 2, "legacy streak does not exhaust today");
assert.equal(scheduledFailure(legacy, midnight + 24 * hour).dailyAutomaticFailures, 1);
const manualFirst = scheduledFailure(undefined, midnight + hour, true);
assert.equal(manualFirst.dailyAutomaticFailures, 0, "manual attempts cannot start a new automatic retry series");
assert.equal(manualFirst.nextRunAt, midnight + 24 * hour);
assert.equal(scheduledFailure(forced, midnight + 72 * hour).dailyAutomaticFailures, 1, "day resets after a manual attempt");
for (const status of ["needsManual", "notLoggedIn", "success", "alreadySigned"] as const) {
  const state = updateSiteSignInState(firstFailure, status, midnight + hour, 1440, undefined, { dailyTime: "00:00", verified: true });
  assert.equal(state.nextRunAt, midnight + 24 * hour);
  assert.equal(scheduledFailure(state, midnight + 2 * hour, true).nextRunAt, state.nextRunAt);
  assert.equal(scheduledFailure(state, midnight + 24 * hour).dailyAutomaticFailures, 1);
}
assert.equal(nextSignInRunAt("failed", midnight + 23.5 * hour, "08:00", 0), midnight + 32 * hour, "no overnight retry before the scheduled time");
assert.equal(nextSignInRunAt("failed", midnight + 7.5 * hour, "08:00", 0), midnight + 8 * hour, "an existing daily schedule wins over a later retry");

console.log("Site sign-in capability, status, cooldown, header verification, schedule and redaction tests passed.");
