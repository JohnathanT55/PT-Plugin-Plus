import type { ITorrentInfoForVerification } from "../../../messages.ts";
import { resolveSiteDownloadTarget } from "../../../shared/downloadTarget.ts";
import { digestRevision, getReseedTargetRevision } from "../../../shared/reseedRevision.ts";
import { resolveReseedTorrentId } from "../../../shared/reseedTorrent.ts";
import type { IDownloadTorrentOption, IKeepUploadTask, IMetadataPiniaStorageSchema } from "../../../shared/types.ts";
import type { TMcpMessage } from "../mcpBusinessCapabilities.ts";
import { confirmationFingerprint } from "../mcpConfirmation.ts";
import type { McpMutationGuard } from "../mcpMutationPipeline.ts";
import {
  idSchema,
  integer,
  type JsonObject,
  objectSchema,
  record,
  type SearchJob,
  type SearchRegisterFn,
  snapshotProjection,
  text,
} from "./schemas.ts";

interface ActionDeps {
  register: SearchRegisterFn;
  sendMessage: TMcpMessage;
  guard?: McpMutationGuard;
  prune: () => void;
  jobById: (value: unknown) => SearchJob;
  metadata: () => Promise<IMetadataPiniaStorageSchema>;
  now: () => number;
  createId: () => string;
}

type DownloadInput = {
  jobId: string;
  resultRefs: string[];
  downloaderId?: string;
  savePath?: string;
  label?: string;
  autoStart?: boolean;
  intervalSeconds: number;
};

type DownloadPlan = {
  input: DownloadInput;
  items: IDownloadTorrentOption[];
  summary: JsonObject;
  missingRefs: string[];
  failures: Array<{ resultRef: string; reason: string }>;
  fingerprint: string;
};

type ReseedInput = { jobId: string; resultRefs: string[] };
type ReseedFailureReason =
  | "result_not_found"
  | "torrent_fetch_failed"
  | "verification_timeout"
  | "invalid_torrent_info"
  | "torrent_mismatch"
  | "download_target_unavailable"
  | "download_target_ambiguous";
type ReseedPlan = {
  input: ReseedInput;
  task: IKeepUploadTask;
  fingerprint: string;
  verifiedCount: number;
  siteCount: number;
  targetReady: boolean;
  reasonCounts: Partial<Record<ReseedFailureReason, number>>;
};

const byteSize = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

const isValidVerification = (info: ITorrentInfoForVerification | undefined): info is ITorrentInfoForVerification =>
  Boolean(
    info &&
      typeof info.name === "string" &&
      info.name.trim() &&
      Number.isFinite(info.length) &&
      info.length > 0 &&
      Array.isArray(info.files) &&
      info.files.length > 0 &&
      info.files.every(
        (file) => typeof file.path === "string" && file.path.length > 0 && Number.isFinite(file.length) && file.length >= 0,
      ),
  );

const sameTorrentContent = (left: ITorrentInfoForVerification, right: ITorrentInfoForVerification): boolean => {
  if (left.infoHash && right.infoHash && left.infoHash.toLowerCase() === right.infoHash.toLowerCase()) return true;
  if (left.name !== right.name || left.length !== right.length || left.files.length !== right.files.length) return false;
  const signature = (files: ITorrentInfoForVerification["files"]) =>
    files.map(({ path, length }) => `${path}\u0000${length}`).sort();
  const otherFiles = signature(right.files);
  return signature(left.files).every((file, index) => file === otherFiles[index]);
};

export function registerSearchActionCapabilities(deps: ActionDeps) {
  const { register, sendMessage, guard, prune, jobById, metadata, now, createId } = deps;

  const parseDownloadInput = (raw: unknown): DownloadInput => {
    const value = record(raw, ["jobId", "resultRefs", "downloaderId", "savePath", "label", "autoStart", "intervalSeconds"]);
    const jobId = text(value.jobId, 100, true)!;
    if (!Array.isArray(value.resultRefs) || value.resultRefs.length < 1 || value.resultRefs.length > 100) {
      throw new Error("resultRefs must contain 1 to 100 items");
    }
    const resultRefs = [...new Set(value.resultRefs.map((item) => text(item, 160, true)!))];
    const downloaderId = value.downloaderId === undefined ? undefined : text(value.downloaderId, 160, true);
    const savePath = value.savePath === undefined ? undefined : text(value.savePath, 500);
    const label = value.label === undefined ? undefined : text(value.label, 200);
    const autoStart = value.autoStart === undefined ? undefined : value.autoStart;
    if (autoStart !== undefined && typeof autoStart !== "boolean") throw new Error("autoStart must be boolean");
    const intervalSeconds = integer(value.intervalSeconds, 0, 0, 86_400);
    return {
      jobId,
      resultRefs,
      ...(downloaderId ? { downloaderId } : {}),
      ...(savePath !== undefined ? { savePath } : {}),
      ...(label !== undefined ? { label } : {}),
      ...(autoStart !== undefined ? { autoStart } : {}),
      intervalSeconds,
    };
  };

  const buildDownloadPlan = async (raw: unknown): Promise<DownloadPlan> => {
    const input = parseDownloadInput(raw);
    const job = jobById(input.jobId);
    const missingRefs: string[] = [];
    const failures: Array<{ resultRef: string; reason: string }> = [];
    const selected: Array<{ resultRef: string; entry: { raw: JsonObject; siteId: string; entryId: string } }> = [];
    const selectedKeys = new Set<string>();
    for (const resultRef of input.resultRefs) {
      const match = /^([^:]+):(\d+)$/.exec(resultRef);
      const index = match?.[1] === job.jobId ? Number(match[2]) - 1 : -1;
      const entry = index >= 0 ? job.internalResults[index] : undefined;
      if (!entry || !Number.isInteger(index) || index < 0) {
        missingRefs.push(resultRef);
        continue;
      }
      const key = `${entry.siteId}:${entry.entryId}:${index}`;
      if (selectedKeys.has(key)) continue;
      selectedKeys.add(key);
      selected.push({ resultRef, entry });
    }
    const stored = await metadata();
    const items: IDownloadTorrentOption[] = [];
    const targetFingerprintParts: unknown[] = [];
    const targetGroups = new Map<
      string,
      { downloaderId: string; source: string; reason: string; count: number; directoryConfigured: boolean }
    >();
    for (const selectedItem of selected) {
      const { resultRef, entry } = selectedItem;
      let target: {
        downloaderId?: string;
        savePath: string;
        label: string;
        autoStart: boolean;
        source: string;
        reason: string;
        requiresSelection: boolean;
      };
      if (input.downloaderId === "local") {
        target = {
          downloaderId: "local",
          savePath: "",
          label: "",
          autoStart: true,
          source: "manual",
          reason: "manual-selection",
          requiresSelection: false,
        };
      } else {
        target = resolveSiteDownloadTarget(stored, entry.siteId, input.downloaderId as any);
      }
      if (!target.downloaderId || target.requiresSelection) {
        failures.push({ resultRef, reason: target.reason || "target_selection_required" });
        continue;
      }
      const addTorrentOptions = {
        addAtPaused: !(input.autoStart ?? target.autoStart),
        savePath: input.savePath ?? target.savePath ?? "",
        ...(input.label !== undefined ? { label: input.label } : target.label ? { label: target.label } : {}),
        ...(stored.downloaders[target.downloaderId]?.advanceAddTorrentOptions
          ? { advanceAddTorrentOptions: structuredClone(stored.downloaders[target.downloaderId].advanceAddTorrentOptions) }
          : {}),
      };
      items.push({ torrent: { ...entry.raw, site: entry.siteId }, downloaderId: target.downloaderId, addTorrentOptions });
      targetFingerprintParts.push([resultRef, target.downloaderId, target.source, addTorrentOptions]);
      const groupKey = `${target.downloaderId}|${target.source}|${target.reason}|${Boolean(addTorrentOptions.savePath)}`;
      const group = targetGroups.get(groupKey) ?? {
        downloaderId: target.downloaderId,
        source: target.source,
        reason: target.reason,
        count: 0,
        directoryConfigured: Boolean(addTorrentOptions.savePath),
      };
      group.count++;
      targetGroups.set(groupKey, group);
    }
    const failedRefs = new Set(failures.map((failure) => failure.resultRef));
    const totalBytes = selected
      .filter(({ resultRef }) => !failedRefs.has(resultRef))
      .reduce((sum, { entry }) => sum + byteSize(entry.raw.size), 0);
    const targetSummary = [...targetGroups.values()];
    return {
      input,
      items,
      missingRefs,
      failures,
      fingerprint: confirmationFingerprint(targetFingerprintParts),
      summary: {
        count: items.length,
        totalBytes,
        missingRefs: missingRefs.length,
        failures: failures.length,
        targets: targetSummary,
        intervalSeconds: input.intervalSeconds,
      },
    };
  };

  const executeDownloadPlan = async (plan: DownloadPlan) => {
    if (plan.missingRefs.length || plan.failures.length) {
      return { status: "partial" as const, queued: 0, missingRefs: plan.missingRefs, failures: plan.failures };
    }
    if (!plan.items.length) return { status: "not_found" as const, queued: 0 };
    const result = (await sendMessage("executePtpCommand", {
      command: "downloads.submit",
      input: { items: plan.items, intervalSeconds: plan.input.intervalSeconds, background: true },
      source: "mcp",
    })) as { status?: string; batchId?: string; totalCount?: number } | undefined;
    if (result?.status !== "queued" || !result.batchId) throw new Error("Download batch was not queued");
    const totalCount = result.totalCount ?? plan.items.length;
    return { status: "queued" as const, batchId: result.batchId, totalCount, queued: totalCount, targets: plan.summary.targets };
  };

  const snapshotSchema = objectSchema({ jobId: idSchema, name: { type: "string", minLength: 1, maxLength: 240 } }, [
    "jobId",
    "name",
  ]);

  register(
    "ptpp.snapshots.create",
    "action",
    "将已完成的搜索结果保存为搜索快照；会在 PTPP 中请求确认，且不会向 MCP 返回种子链接。",
    snapshotSchema,
    async (input, request) => {
      prune();
      const value = record(input, ["jobId", "name"]);
      const job = jobById(value.jobId);
      const name = text(value.name, 240, true)!;
      if (job.status === "running") {
        throw new Error("Search is still running; wait for it to finish before saving a snapshot");
      }
      if (job.status !== "completed" && job.status !== "partial") {
        throw new Error("Only completed or partially completed searches can be saved as a snapshot");
      }
      if (!job.internalResults.length) throw new Error("Cannot save an empty search as a snapshot");
      const projection = snapshotProjection(job, now());
      const projectedResults = projection.data.searchResult as JsonObject[];
      if (!projectedResults.length) throw new Error("Cannot save an empty filtered search as a snapshot");

      if (!guard) throw new Error("confirmation store unavailable");
      return await guard.executeGuarded({
        capability: "ptpp.snapshots.create",
        input: { jobId: job.jobId, name },
        request,
        summary: `保存 ${projectedResults.length} 个搜索结果为快照`,
        diff: [
          { path: "name", before: undefined, after: name },
          { path: "recordCount", before: 0, after: projectedResults.length },
        ],
        revision: {
          expectedOnPropose: projection.fingerprint,
          read: () => projection.fingerprint,
          onConflict: () => ({
            status: "conflict",
            message: "搜索筛选或排序在确认后发生变化，请重新确认快照内容。",
            recordCount: projectedResults.length,
          }),
        },
        rethrowErrors: true,
        run: async () => {
          const snapshotId = createId();
          const saved = (await sendMessage("executePtpCommand", {
            command: "snapshots.create",
            input: { snapshotId, name, data: projection.data },
            source: "mcp",
          })) as { status?: string; createdAt?: number; recordCount?: number } | undefined;
          if (saved?.status !== "executed") throw new Error("Search snapshot was not saved");
          return {
            status: "executed",
            snapshot: {
              id: snapshotId,
              name,
              createdAt: saved.createdAt ?? now(),
              recordCount: saved.recordCount ?? projectedResults.length,
            },
          };
        },
        formatSuccess: (result) => result,
      });
    },
    "required",
  );

  const downloadSchema = objectSchema(
    {
      jobId: idSchema,
      resultRefs: { type: "array", items: idSchema, minItems: 1, maxItems: 100 },
      downloaderId: { type: "string", minLength: 1, maxLength: 160 },
      savePath: { type: "string", maxLength: 500 },
      label: { type: "string", maxLength: 200 },
      autoStart: { type: "boolean" },
      intervalSeconds: { type: "integer", minimum: 0, maximum: 86_400 },
    },
    ["jobId", "resultRefs"],
  );

  register(
    "ptpp.downloads.prepare",
    "query",
    "预检一个或多个搜索结果的下载目标；只返回数量、大小和目标优先级，不会执行下载。",
    downloadSchema,
    async (input) => {
      const plan = await buildDownloadPlan(input);
      return {
        status: plan.missingRefs.length || plan.failures.length ? "partial" : "ready",
        plan: plan.summary,
        missingRefs: plan.missingRefs,
        failures: plan.failures,
      };
    },
  );

  register(
    "ptpp.downloads.submit",
    "action",
    "将搜索结果按站点绑定或默认下载器策略批量排队；必须明确确认后执行，不返回种子链接。",
    downloadSchema,
    async (input, request) => {
      const plan = await buildDownloadPlan(input);
      const hasMissingOrFailed = Boolean(plan.missingRefs.length || plan.failures.length);
      if (!guard) {
        if (hasMissingOrFailed) {
          return { status: "partial", plan: plan.summary, missingRefs: plan.missingRefs, failures: plan.failures };
        }
        throw new Error("confirmation store unavailable");
      }
      return await guard.executeGuarded({
        capability: "ptpp.downloads.submit",
        input: plan.input,
        request,
        summary: `批量下载 ${plan.items.length} 个种子`,
        diff: [
          { path: "count", before: 0, after: plan.items.length },
          { path: "totalBytes", before: 0, after: plan.summary.totalBytes },
          { path: "targets", before: undefined, after: plan.summary.targets },
        ],
        extraProposalFields: { plan: plan.summary },
        beforePropose: () =>
          hasMissingOrFailed
            ? { status: "partial", plan: plan.summary, missingRefs: plan.missingRefs, failures: plan.failures }
            : undefined,
        revision: {
          expectedOnPropose: plan.fingerprint,
          read: () => (hasMissingOrFailed ? "__PARTIAL__" : plan.fingerprint),
          onConflict: () => ({
            status: "conflict",
            message: "下载目标在确认后发生变化，请重新预检并确认。",
            plan: plan.summary,
          }),
        },
        rethrowErrors: true,
        run: async () => await executeDownloadPlan(plan),
        formatSuccess: (result) => result,
      });
    },
    "required",
  );

  const reseedSchema = objectSchema(
    {
      jobId: idSchema,
      resultRefs: { type: "array", items: idSchema, minItems: 2, maxItems: 10 },
    },
    ["jobId", "resultRefs"],
  );

  const parseReseedInput = (raw: unknown): ReseedInput => {
    const value = record(raw, ["jobId", "resultRefs"]);
    const jobId = text(value.jobId, 100, true)!;
    if (!Array.isArray(value.resultRefs) || value.resultRefs.length < 2 || value.resultRefs.length > 10) {
      throw new Error("resultRefs must contain 2 to 10 items");
    }
    const resultRefs = value.resultRefs.map((item) => text(item, 160, true)!);
    if (new Set(resultRefs).size !== resultRefs.length) throw new Error("resultRefs must be unique");
    return { jobId, resultRefs };
  };

  const buildReseedPlan = async (raw: unknown): Promise<ReseedPlan> => {
    const input = parseReseedInput(raw);
    const job = jobById(input.jobId);
    if (job.status === "running") {
      throw new Error("Search is still running; wait for it to finish before verifying reseed candidates");
    }
    if (job.status !== "completed" && job.status !== "partial") {
      throw new Error("Only completed search results can be used for reseed verification");
    }

    const selected: Array<{ resultRef: string; raw: JsonObject; siteId: string }> = [];
    const reasons: ReseedFailureReason[] = [];
    for (const resultRef of input.resultRefs) {
      const match = /^([^:]+):(\d+)$/.exec(resultRef);
      const index = match?.[1] === job.jobId ? Number(match[2]) - 1 : -1;
      const entry = index >= 0 ? job.internalResults[index] : undefined;
      if (!entry || !Number.isInteger(index) || index < 0 || resultRef !== `${job.jobId}:${index + 1}`) {
        reasons.push("result_not_found");
        continue;
      }
      selected.push({ resultRef, raw: entry.raw, siteId: entry.siteId });
    }

    // Invalid references fail as a set so malformed selections never trigger hidden tracker work.
    if (reasons.length) {
      return {
        input,
        task: { id: createId(), time: now(), title: "", size: 0, downloadOptions: { downloaderId: "" as any }, items: [] },
        fingerprint: confirmationFingerprint({ input, invalidReferenceCount: reasons.length }),
        verifiedCount: 0,
        siteCount: 0,
        targetReady: false,
        reasonCounts: { result_not_found: reasons.length },
      };
    }

    const storedMetadata = await metadata();
    let resolvedTarget: ReturnType<typeof resolveSiteDownloadTarget> | undefined;
    const reasonCounts: ReseedPlan["reasonCounts"] = {};
    const addReason = (reason: ReseedFailureReason) => {
      reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
    };
    reasons.forEach(addReason);
    const verified: Array<{ entry: (typeof selected)[number]; info: ITorrentInfoForVerification }> = [];
    let baseInfo: ITorrentInfoForVerification | undefined;
    const deadline = performance.now() + 25_000;

    for (const entry of selected) {
      let info: ITorrentInfoForVerification | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      try {
        info = (await Promise.race([
          sendMessage("getTorrentInfoForVerification", { ...entry.raw, site: entry.siteId }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              reject(new Error("verification timeout"));
            }, Math.max(0, deadline - performance.now()));
          }),
        ])) as ITorrentInfoForVerification;
      } catch {
        if (timedOut) {
          addReason("verification_timeout");
          break;
        }
        addReason("torrent_fetch_failed");
        continue;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (!isValidVerification(info)) {
        addReason("invalid_torrent_info");
        continue;
      }
      if (!baseInfo) baseInfo = info;
      else if (!sameTorrentContent(baseInfo, info)) {
        addReason("torrent_mismatch");
        continue;
      }
      verified.push({ entry, info });
    }

    if (selected.length === input.resultRefs.length && selected.length >= 2 && verified.length === selected.length) {
      resolvedTarget = resolveSiteDownloadTarget(storedMetadata, selected[0].siteId);
      if (!resolvedTarget.downloaderId || !resolvedTarget.downloader?.enabled || resolvedTarget.requiresSelection) {
        addReason(resolvedTarget.requiresSelection ? "download_target_ambiguous" : "download_target_unavailable");
      }
    }

    const verifiedCount = verified.length;
    const siteCount = new Set(selected.map(({ siteId }) => siteId)).size;
    const targetReady = Boolean(
      resolvedTarget?.downloaderId && resolvedTarget.downloader?.enabled && !resolvedTarget.requiresSelection,
    );
    const safeInputSummary = { jobId: input.jobId, resultRefs: input.resultRefs };
    const fingerprint = await digestRevision(
      confirmationFingerprint({
        input: safeInputSummary,
        rows: verified.map(({ entry, info }) => ({
          ref: entry.resultRef,
          site: entry.siteId,
          torrent: { hash: info.infoHash ?? "", name: info.name, length: info.length, files: info.files },
          item: {
            id: entry.raw.id ?? null,
            title: entry.raw.title ?? null,
            size: entry.raw.size ?? null,
            url: entry.raw.url ?? null,
            link: entry.raw.link ?? null,
          },
        })),
        target: targetReady
          ? {
              downloaderId: resolvedTarget!.downloaderId,
              savePath: resolvedTarget!.savePath,
              label: resolvedTarget!.label,
              autoStart: resolvedTarget!.autoStart,
            }
          : null,
      }),
    );
    const firstEntry = selected[0];
    const downloader = resolvedTarget?.downloader;
    const task: IKeepUploadTask = {
      id: createId(),
      time: now(),
      title: String(firstEntry?.raw.title ?? "Unknown"),
      size: byteSize(firstEntry?.raw.size),
      downloadOptions: {
        downloaderId: resolvedTarget?.downloaderId ?? "",
        ...(resolvedTarget?.savePath ? { savePath: resolvedTarget.savePath } : {}),
        ...(downloader?.name ? { clientName: downloader.name } : {}),
        addTorrentOptions: {
          addAtPaused: !(resolvedTarget?.autoStart ?? true),
          ...(resolvedTarget?.label ? { label: resolvedTarget.label } : {}),
        },
      },
      items: selected.map(({ raw, siteId }) => ({
        site: siteId,
        id: resolveReseedTorrentId(raw.id, typeof raw.url === "string" ? raw.url : undefined),
        title: String(raw.title ?? ""),
        subTitle: typeof raw.subTitle === "string" ? raw.subTitle : undefined,
        // Keep the same detail/download field order as tasks created by the UI.
        link: String(raw.url ?? ""),
        url: String(raw.link ?? ""),
        size: byteSize(raw.size),
        ...(typeof raw.seeders === "number" ? { seeders: raw.seeders } : {}),
        ...(typeof raw.leechers === "number" ? { leechers: raw.leechers } : {}),
      })),
    };
    return { input, task, fingerprint, verifiedCount, siteCount, targetReady, reasonCounts };
  };

  const publicReseedReport = (plan: ReseedPlan) => ({
    verifiedCount: plan.verifiedCount,
    requestedCount: plan.input.resultRefs.length,
    failedCount: plan.input.resultRefs.length - plan.verifiedCount,
    siteCount: plan.siteCount,
    reasons: plan.reasonCounts,
    targetReady: plan.targetReady,
  });

  register(
    "ptpp.reseed.verify",
    "query",
    "按种子哈希或文件清单校验搜索结果，并检查首个种子的下载目标；只在用户要求时获取种子元数据，不返回链接、哈希或路径。",
    reseedSchema,
    async (input) => {
      const plan = await buildReseedPlan(input);
      return {
        status:
          plan.verifiedCount === plan.input.resultRefs.length && !Object.keys(plan.reasonCounts).length
            ? "verified"
            : "not_ready",
        ...publicReseedReport(plan),
      };
    },
  );

  register(
    "ptpp.reseed.create",
    "action",
    "仅对至少两个种子校验通过的搜索结果创建辅种任务；固定采用首个结果的站点下载目标，确认后会重新校验，失败或目标变化均不会创建。",
    reseedSchema,
    async (input, request) => {
      const plan = await buildReseedPlan(input);
      const ready =
        plan.verifiedCount === plan.input.resultRefs.length &&
        plan.targetReady &&
        !Object.keys(plan.reasonCounts).length;
      if (!guard) {
        if (!ready) return { status: "not_ready", ...publicReseedReport(plan) };
        throw new Error("confirmation store unavailable");
      }
      return await guard.executeGuarded<unknown, IKeepUploadTask>({
        capability: "ptpp.reseed.create",
        input: plan.input,
        request,
        summary: `创建包含 ${plan.verifiedCount} 个一致种子的辅种任务`,
        diff: [
          { path: "verifiedTorrentCount", before: 0, after: plan.verifiedCount },
          { path: "siteCount", before: undefined, after: plan.siteCount },
          { path: "downloaderId", before: undefined, after: plan.task.downloadOptions.downloaderId },
          { path: "savePathConfigured", before: undefined, after: Boolean(plan.task.downloadOptions.savePath) },
        ],
        extraProposalFields: publicReseedReport(plan),
        beforePropose: () => (!ready ? { status: "not_ready", ...publicReseedReport(plan) } : undefined),
        revision: {
          expectedOnPropose: plan.fingerprint,
          read: () => (ready ? plan.fingerprint : "__NOT_READY__"),
          meta: plan.task,
          onConflict: (_cap, current) =>
            current === "__NOT_READY__"
              ? { status: "conflict", ...publicReseedReport(plan) }
              : {
                  status: "conflict",
                  message: "种子校验或下载目标在确认后发生变化，请重新验证并确认。",
                  ...publicReseedReport(plan),
                },
        },
        rethrowErrors: true,
        run: async ({ meta: task }) => {
          if (!task) {
            return {
              status: "conflict",
              message: "种子校验或下载目标在确认后发生变化，请重新验证并确认。",
              ...publicReseedReport(plan),
            };
          }
          const expectedTargetRevision = await getReseedTargetRevision(task.downloadOptions);
          const saved = (await sendMessage("executePtpCommand", {
            command: "reseed.create",
            input: { task, expectedTargetRevision },
            source: "mcp",
          })) as { status?: string } | undefined;
          if (saved?.status === "conflict") {
            return {
              status: "conflict",
              message: "下载目标在写入时发生变化，请重新验证并确认。",
              ...publicReseedReport(plan),
            };
          }
          if (saved?.status !== "executed") throw new Error("Reseed task was not created");
          return { status: "executed", taskId: task.id, createdCount: task.items.length, siteCount: plan.siteCount };
        },
        formatSuccess: (result) => result,
      });
    },
    "required",
  );
}
