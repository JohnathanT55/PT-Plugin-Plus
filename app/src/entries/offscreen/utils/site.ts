import { uniq } from "es-toolkit";
import { isEmpty } from "es-toolkit/compat";
import {
  getDefinedSiteMetadata,
  getFavicon,
  getFaviconMetadata,
  getSite as createSiteInstance,
  isValidCachedSiteFavicon,
  NO_IMAGE,
  type ISiteUserConfig,
  type TSiteID,
  checkSiteMetadataAllow,
  captureNavigationDocument,
} from "@ptd/site";

import { onMessage, sendMessage } from "@/messages.ts";
import type { IMetadataPiniaStorageSchema } from "@/shared/types.ts";
import type { IConfigPiniaStorageSchema } from "@/shared/types.ts";
import {
  buildCaptchaOcrUrl,
  describeOcrFailure,
  detectHDSkyPageState,
  type THDSkyPageState,
  parseHDSkyOcrResponse,
  parseHDSkyAttendanceResponse,
  parseHDSkyImageHash,
} from "@/shared/hdskySignIn.ts";
import {
  classifySignInError,
  classifySignInResponse,
  canVerifyUnclearSignIn,
  detectHeaderSignInState,
  isSuccessfulSignIn,
  normalizeSignInDailyTime,
  normalizeSignInDefinition,
  normalizeSiteSignInRecord,
  signInAccessBlock,
  signInResponseError,
  updateSiteSignInState,
  type ISiteSignInResult,
} from "@/shared/siteSignIn.ts";

import { logger } from "./logger.ts";
import { ptdIndexDb } from "../adapter/indexdb.ts";
import { siteSignInGate } from "./siteRateLimiter.ts";

export async function getSiteUserConfig(siteId: TSiteID, flush = false) {
  const metadataStore = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  const storedSiteUserConfig = metadataStore?.sites?.[siteId] ?? {};

  const siteMetaData = await getDefinedSiteMetadata(siteId);
  let changed = false;
  const setDefault = <K extends keyof ISiteUserConfig>(key: K, value: NonNullable<ISiteUserConfig[K]>) => {
    if (storedSiteUserConfig[key] === undefined) {
      storedSiteUserConfig[key] = value as ISiteUserConfig[K];
      changed = true;
    }
  };

  if (flush || isEmpty(storedSiteUserConfig)) {
    const isDeadSite = siteMetaData.isDead ?? false;
    setDefault("isOffline", isDeadSite);
    setDefault("sortIndex", 100);
    setDefault("allowSearch", !isDeadSite && checkSiteMetadataAllow(siteMetaData, "search"));
    setDefault("allowQueryUserInfo", !isDeadSite && checkSiteMetadataAllow(siteMetaData, "userInfo"));
    setDefault("timeout", 30e3);

    const inputSetting = {} as Record<string, string>;
    if (siteMetaData.userInputSettingMeta) {
      for (const userInputMeta of siteMetaData.userInputSettingMeta) {
        inputSetting[userInputMeta.name] = "";
      }
    }
    setDefault("inputSetting", inputSetting);

    setDefault("groups", siteMetaData.tags ?? []);
    setDefault("downloadInterval", siteMetaData?.download?.interval ?? 0);
    setDefault("uploadSpeedLimit", 0);
    setDefault("allowContentScript", true);
    setDefault("downloadLinkAppendix", "");
    setDefault("merge", {});
  }

  // Migrate existing site records created before sign-in support was added.
  // Keep every site opt-in.  The history dialog only lists sites explicitly
  // enabled by the user; do not turn a newly discovered site into an
  // automatic signer merely because the site module declares a rule.
  if (siteMetaData.signIn) {
    setDefault("signInEnabled", false);
  }
  if (changed && metadataStore?.sites?.[siteId]) {
    await sendMessage("patchExtStorage", {
      key: "metadata",
      ops: [{ op: "set", path: ["sites", siteId], value: storedSiteUserConfig }],
    });
  }

  logger({ msg: `getSiteUserConfig for ${siteId}`, data: storedSiteUserConfig });
  return storedSiteUserConfig;
}

onMessage("getSiteUserConfig", async ({ data: { siteId, flush } }) => await getSiteUserConfig(siteId, flush));

onMessage("getSiteList", async () => {
  const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  const sites = metadata?.sites ?? {};
  const nameMap = metadata?.siteNameMap ?? {};
  return Promise.all(
    Object.entries(sites).map(async ([id, config]) => {
      const siteMetaData = await getDefinedSiteMetadata(id as TSiteID);
      const isDead = siteMetaData.isDead ?? false;
      return {
        id,
        name: nameMap[id] ?? config.merge?.name ?? id,
        url: config.url ?? "",
        offline: (isDead || config.isOffline) ?? false,
      };
    }),
  );
});

export async function getSiteInstance<TYPE extends "private" | "public">(
  siteId: TSiteID,
  options: { mergeUserConfig?: boolean } = {},
) {
  const { mergeUserConfig = true } = options;
  let storedSiteUserConfig: ISiteUserConfig = {};
  if (mergeUserConfig) {
    storedSiteUserConfig = await getSiteUserConfig(siteId);
  }

  logger({ msg: `getSiteInstance for ${siteId}`, data: storedSiteUserConfig });
  return await createSiteInstance<TYPE>(siteId, storedSiteUserConfig);
}

export async function getSiteFavicon(site: TSiteID | getFaviconMetadata, flush: boolean = false): Promise<string> {
  const siteId = typeof site === "string" ? site : site.id;
  const cachedFavicon = await (await ptdIndexDb).get("favicon", siteId);
  let siteFavicon: string | false = isValidCachedSiteFavicon(cachedFavicon) ? cachedFavicon : false;
  if (flush || !siteFavicon) {
    const siteInstance = await getSiteInstance(siteId);
    if (siteInstance) {
      siteFavicon = await getFavicon({
        id: siteId,
        urls: uniq([siteInstance.url, ...siteInstance.metadata.urls].filter(Boolean)),
        favicon: siteInstance.metadata.favicon,
      });

      await (await ptdIndexDb).put("favicon", siteFavicon, siteId);
    }
  }

  if (!siteFavicon) {
    siteFavicon = NO_IMAGE;
    logger({ msg: `getSiteFavicon for ${siteId} failed, use default NO_IMAGE.`, level: "warn" });
  }

  return siteFavicon;
}

onMessage("getSiteFavicon", async ({ data: { site, flush } }) => (await getSiteFavicon(site, flush))!);

export async function clearSiteFaviconCache() {
  logger({ msg: `clearSiteFaviconCache` });
  return await (await ptdIndexDb).clear("favicon");
}

async function saveSignInState(siteId: TSiteID, state: ISiteSignInResult) {
  await sendMessage("patchExtStorage", {
    key: "metadata",
    ops: [{ op: "set", path: ["siteSignIns", siteId], value: state }],
  });
}

function signInDocument(data: unknown): Document | undefined {
  if (typeof Document !== "undefined" && data instanceof Document) return data;
  if (typeof data !== "string" || typeof DOMParser === "undefined") return undefined;
  return new DOMParser().parseFromString(data, "text/html");
}

function buildSignInFormData(definition: NonNullable<ReturnType<typeof normalizeSignInDefinition>>, data: unknown) {
  const formDefinition = definition.form;
  if (!formDefinition) return undefined;
  const document = signInDocument(data);
  const form = document?.querySelector("form");
  if (!form) return undefined;

  const values: Record<string, string | number | boolean> = { ...(formDefinition.extraData ?? {}) };
  for (const name of formDefinition.hiddenFieldNames) {
    const input = [...form.querySelectorAll("input")].find((item) => item.getAttribute("name") === name);
    const value = input?.getAttribute("value");
    if (!value) return undefined;
    values[name] = value;
  }

  const selector = formDefinition.submitSelector ?? 'input[type="submit"]';
  let submitOptions: Element[];
  try {
    submitOptions = [...form.querySelectorAll(selector)];
  } catch {
    return undefined;
  }
  if (!submitOptions.length) return undefined;
  const submitOption = formDefinition.randomSubmitOption
    ? submitOptions[Math.floor(Math.random() * submitOptions.length)]
    : submitOptions[0];
  const submitName = submitOption.getAttribute("name");
  const submitValue = submitOption.getAttribute("value");
  if (!submitName || submitValue === null) return undefined;
  values[submitName] = submitValue;
  return values;
}

function binaryToBase64(value: unknown): string | undefined {
  let bytes: Uint8Array | undefined;
  if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
  else if (ArrayBuffer.isView(value)) bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (!bytes?.length || typeof btoa !== "function") return undefined;

  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
  }
  return btoa(binary);
}

function hdskyAttention(status: "needsManual" | "notLoggedIn") {
  const error = status === "notLoggedIn" ? "请先登录 HDSky。" : "HDSky 未能确认个人签到状态，请打开站点手动核对。";
  return { status, error };
}

async function runHDSkySignIn(
  site: Awaited<ReturnType<typeof getSiteInstance<"private">>>,
  appConfig: IConfigPiniaStorageSchema | undefined,
): Promise<{ status: ISiteSignInResult["status"]; error?: string }> {
  const home = await site.request({ url: "/", method: "get", responseType: "document" }, false);
  // Do not run the generic challenge-marker classifier on the home page:
  // HDSky's authenticated page contains ordinary CAPTCHA-related markup even
  // when the session is valid, which otherwise short-circuits the dedicated
  // image-CAPTCHA flow and reports a misleading manual-only result.
  const homeText =
    typeof home.data === "string"
      ? home.data
      : typeof Document !== "undefined" && home.data instanceof Document
        ? home.data.documentElement?.outerHTML ?? ""
        : "";
  const homeState = detectHDSkyPageState(homeText);
  if (homeState === "needsManual" || homeState === "notLoggedIn") return hdskyAttention(homeState);
  if (homeState === "signed") return { status: "alreadySigned" };

  const endpoint = appConfig?.signIn?.ocrEndpoint;
  if (typeof endpoint !== "string" || !endpoint.trim()) {
    return { status: "needsManual", error: "HDSky OCR 未启用，请打开站点手动完成。" };
  }
  const ocrUrl = buildCaptchaOcrUrl(endpoint);
  if (!ocrUrl) return { status: "needsManual", error: "HDSky OCR 服务地址无效，请检查设置或打开站点手动完成。" };

  // HDSky occasionally returns an empty/expired hash on the first request.
  // MoviePilot retries this endpoint; doing the same avoids immediately
  // falling back to the manual flow on a transient response.
  let imageHash: string | undefined;
  for (let attempt = 0; attempt < 4 && !imageHash; attempt += 1) {
    try {
      const hashResponse = await site.request(
        {
          url: "/image_code_ajax.php",
          method: "post",
          // HDSky has returned both JSON and plain-text payloads from this
          // endpoint over time.  Keep the raw response and let the bounded
          // parser handle either form instead of letting Axios throw before
          // we can classify the result.
          responseType: "text",
          headers: {
            Referer: `${site.url.replace(/\/$/, "")}/index.php`,
            "X-Requested-With": "XMLHttpRequest",
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            Accept: "*/*",
          },
          data: { action: "new" },
        },
        false,
      );
      imageHash = parseHDSkyImageHash(hashResponse?.data);
    } catch {
      // Retry the same authenticated request; the final error is reported as
      // a manual CAPTCHA requirement so the user can still complete it.
    }
  }
  if (!imageHash) return { status: "needsManual", error: "HDSky 未能获取验证码，请打开站点手动完成签到。" };

  let imageResponse;
  try {
    imageResponse = await site.request(
      {
        url: "/image.php",
        method: "get",
        params: { action: "regimage", imagehash: imageHash },
        responseType: "arraybuffer",
        headers: {
          Referer: `${site.url.replace(/\/$/, "")}/index.php`,
          Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
        },
      },
      false,
    );
  } catch {
    return { status: "needsManual", error: "HDSky 验证码图片无法读取，请打开站点手动完成。" };
  }
  const imageBase64 = binaryToBase64(imageResponse.data);
  if (!imageBase64 || imageBase64.length > 5 * 1024 * 1024 * 1.4) {
    return { status: "needsManual", error: "HDSky 验证码图片无法读取，请打开站点手动完成。" };
  }

  let captchaText: string | undefined;
  const ocrFailures = new Set<string>();
  const ocrServiceRoot = ocrUrl.replace(/\/captcha\/base64$/i, "");
  const rawImageOcrUrl = `${ocrServiceRoot}/captcha/image`;

  // Match MoviePilot's production order: send the original image bytes to
  // /captcha/image first, then fall back to its JSON Base64 endpoint.  Both
  // requests deliberately omit credentials so site cookies never leave the
  // extension.  A bounded retry handles transient OCR service failures.
  for (let attempt = 0; attempt < 3 && !captchaText; attempt += 1) {
    try {
      const rawOcrResponse = await fetch(rawImageOcrUrl, {
        method: "POST",
        credentials: "omit",
        headers: { "Content-Type": "application/octet-stream" },
        body: imageResponse.data as ArrayBuffer,
      });
      if (rawOcrResponse.ok) captchaText = parseHDSkyOcrResponse(await rawOcrResponse.text());
      if (!captchaText) ocrFailures.add(describeOcrFailure(rawOcrResponse.status));
    } catch {
      ocrFailures.add(describeOcrFailure());
    }
    if (captchaText) break;
    try {
      const base64OcrResponse = await fetch(ocrUrl, {
        method: "POST",
        credentials: "omit",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ base64_img: imageBase64 }),
      });
      if (base64OcrResponse.ok) captchaText = parseHDSkyOcrResponse(await base64OcrResponse.text());
      if (!captchaText) ocrFailures.add(describeOcrFailure(base64OcrResponse.status));
    } catch {
      ocrFailures.add(describeOcrFailure());
    }
  }
  if (!captchaText) {
    return { status: "needsManual", error: `HDSky ${[...ocrFailures].join("；")}。请打开站点手动完成。` };
  }

  let submitResponse;
  try {
    submitResponse = await site.request(
      {
        url: "/showup.php",
        method: "post",
        // showup.php is an AJAX endpoint, but some deployments return a
        // JSON-looking string with a text content type.  Parsing as text keeps
        // the response available for the success/already-signed markers.
        responseType: "text",
        headers: {
          Referer: `${site.url.replace(/\/$/, "")}/`,
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          Accept: "application/json, text/javascript, */*; q=0.01",
          "X-Requested-With": "XMLHttpRequest",
        },
        data: { action: "showup", imagehash: imageHash, imagestring: captchaText },
      },
      false,
    );
  } catch {
    // The server may have accepted the submission. Never schedule a second write on a lost response.
    return { status: "needsManual", error: "HDSky 签到请求未收到确认，请打开站点核对，避免重复提交。" };
  }
  const attendanceStatus = parseHDSkyAttendanceResponse(submitResponse.data);
  if (attendanceStatus === "needsManual") return hdskyAttention("needsManual");
  if (attendanceStatus === "success") return { status: "success" };
  if (attendanceStatus === "alreadySigned") return { status: "alreadySigned" };
  if (attendanceStatus === "invalidCaptcha") {
    return { status: "needsManual", error: "HDSky 未接受验证码，可能是识别有误或验证码已失效。请打开站点手动完成。" };
  }
  return { status: "needsManual", error: "HDSky 签到响应未确认成功，请打开站点核对。" };
}

type TSignInSite = Awaited<ReturnType<typeof getSiteInstance<"private">>>;

/** Read the attendance state shown in a NexusPHP user bar. Never throws. */
async function readHeaderSignInState(
  site: TSignInSite,
  siteId: TSiteID,
): Promise<{ state: THDSkyPageState; error?: string }> {
  try {
    const response = await site.request({ url: "/index.php", method: "get", responseType: "text" }, false);
    const text = typeof response.data === "string" ? response.data : "";
    const blocked = signInAccessBlock(response.status, text);
    if (blocked) return { state: blocked, error: signInResponseError(blocked, response.status, text) };
    if (response.status >= 400) return { state: "unknown" };
    const state = siteId === "hdsky" ? detectHDSkyPageState(text) : detectHeaderSignInState(text, { siteId });
    return { state };
  } catch (error) {
    const failure = classifySignInError(error);
    if (failure.status === "needsManual" || failure.status === "notLoggedIn") {
      return { state: failure.status, error: failure.error };
    }
    return { state: "unknown" };
  }
}

export async function runSiteSignIn(siteId: TSiteID, options: { force?: boolean } = {}): Promise<ISiteSignInResult> {
  return await siteSignInGate.run(siteId, async () => await executeSiteSignIn(siteId, options));
}

async function executeSiteSignIn(siteId: TSiteID, options: { force?: boolean } = {}): Promise<ISiteSignInResult> {
  const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  const appConfig = (await sendMessage("getExtStorage", "config")) as IConfigPiniaStorageSchema | undefined;
  const config = await getSiteUserConfig(siteId, true);
  const storedPrevious = metadata?.siteSignIns?.[siteId];
  const previous = storedPrevious ? normalizeSiteSignInRecord(storedPrevious) : undefined;
  const now = Date.now();
  let definition: ReturnType<typeof normalizeSignInDefinition>;
  if (config) {
    try {
      definition = normalizeSignInDefinition((await getDefinedSiteMetadata(siteId)).signIn);
    } catch {
      definition = undefined;
    }
  }
  const dailyTime = normalizeSignInDailyTime(appConfig?.signIn?.dailyTime);
  const emptyResult = (
    status: ISiteSignInResult["status"],
    error?: string,
    extra: { verified?: boolean; evidence?: string } = {},
  ): ISiteSignInResult => ({
    siteId,
    ...updateSiteSignInState(previous, status, now, definition?.cooldownMinutes ?? 24 * 60, error, {
      ...extra,
      dailyTime,
      force: options.force,
    }),
  });
  // Only an explicit UI retry can dismiss a pending manual or login decision.
  if (
    !options.force &&
    previous?.nextRunAt &&
    previous.nextRunAt > now &&
    // A success recorded before header verification existed is re-checked.
    !(isSuccessfulSignIn(previous.status) && previous.verified === undefined)
  ) {
    // No request was made: preserve the last actual outcome and timestamps.
    // nextRunAt already describes scheduling; it must not become an error.
    return { siteId, ...previous };
  }
  // `isOffline` is a search/user-info display preference, not a session
  // guarantee. MoviePilot still attempts a selected site's attendance URL
  // when its indexer is marked offline, so an explicitly enabled sign-in must
  // not be blocked by that unrelated flag.
  if (!config || !definition) {
    const result = emptyResult("needsManual", "该站点未声明签到能力，请打开站点手动完成。");
    await saveSignInState(siteId, result);
    return result;
  }
  if (config.signInEnabled !== true) {
    const result = emptyResult("needsManual", "该站点签到未启用，请在签到设置中开启。");
    await saveSignInState(siteId, result);
    return result;
  }
  let site: Awaited<ReturnType<typeof getSiteInstance<"private">>>;
  try {
    site = await getSiteInstance<"private">(siteId);
  } catch (error) {
    const classified = classifySignInError(error);
    const result = emptyResult(classified.status, classified.error);
    await saveSignInState(siteId, result);
    return result;
  }
  if (definition.requiresPageSession || definition.requiresJavaScript) {
    const result = emptyResult("needsManual", "该站点需要真实页面会话或 JavaScript，需手动完成。");
    await saveSignInState(siteId, result);
    return result;
  }

  // NexusPHP renders the attendance state in its user bar. Read it before
  // and after the request: a page marker alone is not proof of attendance.
  let verifiable = false;
  try {
    verifiable = (await getDefinedSiteMetadata(siteId)).schema === "NexusPHP";
  } catch {
    verifiable = false;
  }
  const initial = verifiable ? await readHeaderSignInState(site, siteId) : undefined;
  const headerBefore = initial?.state ?? "unknown";
  if (headerBefore === "needsManual" || headerBefore === "notLoggedIn") {
    const result = emptyResult(headerBefore, initial?.error ?? hdskyAttention(headerBefore).error);
    await saveSignInState(siteId, result);
    return result;
  }
  if (headerBefore === "signed") {
    const result = emptyResult("alreadySigned", undefined, { verified: true, evidence: "首页顶栏显示今日已签到" });
    await saveSignInState(siteId, result);
    return result;
  }

  let status: ISiteSignInResult["status"] = "failed";
  let errorMessage: string | undefined;
  let evidence: string | undefined;
  let submitted = false;
  let allowPageCheck = false;
  let verifyUnclear = false;
  try {
    if (siteId === "hdsky") {
      const hDskyResult = await runHDSkySignIn(site, appConfig);
      status = hDskyResult.status;
      errorMessage = hDskyResult.error;
      if (status === "success") evidence = "验证码签到接口响应";
      else if (status === "alreadySigned") evidence = "HDSky 返回今日已签到";
    } else {
      submitted = definition.method === "post";
      const response = await site.request(
        {
          url: definition.path,
          method: definition.method,
          responseType: definition.responseType,
          params: definition.params,
          data: definition.data,
        },
        false,
      );
      status = classifySignInResponse(definition, { status: response.status, data: response.data });
      verifyUnclear = status === "needsManual" && canVerifyUnclearSignIn(definition, response);
      errorMessage = signInResponseError(status, response.status, response.data);
      if (isSuccessfulSignIn(status)) evidence = "签到页响应";
      allowPageCheck = response.status === 200 && status === "failed" && !definition.form;
      if (status === "failed" && definition.form && response.status === 200) {
        const data = buildSignInFormData(definition, response.data);
        if (!data) {
          status = "needsManual";
          errorMessage = "签到页面未找到可提交的动态表单。";
        } else {
          submitted = true;
          const formResponse = await site.request(
            {
              url: definition.form.submitPath,
              method: "post",
              responseType: definition.responseType,
              data,
            },
            false,
          );
          status = classifySignInResponse(definition, { status: formResponse.status, data: formResponse.data });
          errorMessage = signInResponseError(status, formResponse.status, formResponse.data);
          if (definition.resultRule === "u2" && formResponse.status === 200 && status === "failed") {
            // Read the current state once. A redirect alone never confirms attendance.
            const checked = await site.request({ url: definition.path, method: "get", responseType: "document" }, false);
            status = classifySignInResponse(definition, { status: checked.status, data: checked.data });
            errorMessage = signInResponseError(status, checked.status, checked.data);
          }
          if (definition.resultRule === "u2" && status === "alreadySigned") status = "success";
          if (isSuccessfulSignIn(status)) evidence = definition.resultRule === "u2" ? "站点显示今日签到已完成" : "签到表单提交响应";
        }
      }
    }
  } catch (error) {
    const classified = classifySignInError(error);
    status = classified.status;
    errorMessage = classified.error;
  }

  const browserFallback = async () => {
    try {
      const navigationUrl = new URL(definition.path, site.url).href;
      const captured = await captureNavigationDocument(navigationUrl);
      if (!captured?.html) {
        status = definition.manualOnUnmatched ? "needsManual" : "failed";
        errorMessage = definition.manualOnUnmatched
          ? "签到页面需要验证码或页面操作，请打开站点完成签到。"
          : "浏览器签到页面没有返回内容。";
      } else {
        status = classifySignInResponse(definition, { status: 200, data: captured.html });
        evidence = "浏览器签到页面";
        errorMessage =
          status === "needsManual"
            ? "签到页面需要验证码或页面操作，请打开站点完成签到。"
            : status === "failed"
              ? "签到响应未匹配成功或已签到标记。"
              : undefined;
      }
    } catch (error) {
      const classified = classifySignInError(error);
      status = classified.status;
      errorMessage = classified.error;
    }
  };

  // Never navigate past an access block, a manual outcome or a submitted form.
  const canUseBrowserFallback = definition.browserNavigation && siteId !== "hdsky" && !submitted && allowPageCheck;
  if (canUseBrowserFallback && status === "failed") await browserFallback();

  // Closures above may change `status`; read it through a helper so the
  // compiler does not keep the narrowing from the initial assignment.
  const needsUser = () => ["notLoggedIn", "needsManual"].includes(status as string);
  let verified = false;
  if (verifiable && (!needsUser() || verifyUnclear)) {
    const { state: header, error: headerError } = await readHeaderSignInState(site, siteId);
    if (header === "needsManual" || header === "notLoggedIn") {
      status = header;
      errorMessage = headerError ?? hdskyAttention(header).error;
      evidence = undefined;
    } else if (header === "signed") {
      verified = true;
      // A confirmed duplicate is not a new sign-in, even if the bar changed during this run.
      if (!isSuccessfulSignIn(status)) {
        status = headerBefore === "unsigned" && siteId !== "hdsky" ? "success" : "alreadySigned";
      }
      errorMessage = undefined;
      evidence = `首页顶栏确认已签到（${evidence ?? "签到请求"}）`;
    } else if (header === "unsigned" && !needsUser()) {
      verified = true;
      status = siteId === "hdsky" || submitted || definition.resultRule ? "needsManual" : "failed";
      errorMessage ??= "已发送签到请求，但站点首页仍显示未签到。";
      evidence = `首页顶栏仍显示未签到（${evidence ?? "签到请求"}）`;
    }
  }

  if (submitted && status === "failed") {
    status = "needsManual";
    errorMessage ??= "提交后未能确认签到结果，请在站点核对，避免重复提交。";
  }
  const result = emptyResult(
    status,
    errorMessage ?? (status === "failed" ? "签到响应未匹配成功或已签到标记。" : undefined),
    { verified, evidence },
  );
  await saveSignInState(siteId, result);
  return result;
}

onMessage("clearSiteFaviconCache", async () => await clearSiteFaviconCache());

onMessage("runSiteSignIn", async ({ data }) => {
  const request = typeof data === "string" ? { siteId: data as TSiteID, force: false } : data;
  return await runSiteSignIn(request.siteId, { force: request.force === true });
});
