import { inferLanguage, matchLanguage } from "./config";
import { getString } from "./locale";
import { getPref } from "./prefs";
import { getServiceSecret } from "./secret";
import { config } from "../../package.json";
import Addon from "../addon";
import { joinConcatenatedSegments } from "../modules/pdfParagraphs";

export interface TranslateTask {
  /**
   * Task id.
   */
  id: string;
  /**
   * Task type.
   */
  type: "text" | "annotation" | "title" | "abstract" | "addtonote" | "custom";
  /**
   * Raw text for translation.
   */
  raw: string;
  /**
   * Translation result or error info.
   */
  result: string;
  /**
   * Previous raw snapshots that are still allowed to commit for this task.
   * Used when PDF text restoration updates the source text after a translation
   * request has already started.
   */
  rawSnapshotAliases?: string[];
  /**
   * Audio resources.
   */
  audio: { text: string; url: string }[];
  /**
   * Service id.
   */
  service: string;
  /**
   * Candidate service ids.
   *
   * Only used when the run of `service` fails.
   * Generally this is for the fallback of word services.
   */
  candidateServices: string[];
  /**
   * Zotero item id.
   *
   * For language disable check.
   */
  itemId: number | undefined;
  /**
   * From language
   *
   * Generated at task runtime.
   */
  langfrom?: string;
  /**
   * To language.
   *
   * Generated at task runtime.
   */
  langto?: string;
  /**
   * Whether the from language is inferred.
   */
  langfromInferred?: boolean;
  /**
   * Service secret.
   *
   * Generated at task runtime.
   */
  secret?: string;
  /**
   * task status.
   */
  status: "waiting" | "processing" | "success" | "fail";
  /**
   * Extra tasks.
   *
   * For extra services function.
   */
  extraTasks: TranslateTask[] & { extraTasks: [] }[];
  /**
   * Whether to mute error info, depends on the implementation of the service.
   */
  silent?: boolean;
  /**
   * Caller identifier.
   *
   * This is for translate service provider to identify the caller.
   * If not provided, the call will fail.
   */
  callerID?: string;
  /**
   * If the task is once processed.
   */
  processed?: boolean;
  /**
   * Sidebar output scroll state. Stored on the task so streaming refreshes can
   * survive Zotero rebuilding the item pane DOM.
   */
  outputScrollTop?: number;
  outputScrollLeft?: number;
  outputHasRendered?: boolean;
}

export type TranslateTaskProcessor = (
  data: Required<TranslateTask>,
) => Promise<void> | void;

export class TranslateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranslateError";
  }
}

export function maskAccessToken(
  token: string,
  options: { visibleChars?: number } = {},
): string {
  if (!token) {
    return token;
  }

  const length = token.length;
  const visible = Math.max(0, options.visibleChars ?? 4);
  const maskedLength = length - visible * 2;
  if (maskedLength <= 0) {
    return "*".repeat(length);
  }

  return `${token.slice(0, visible)}${"*".repeat(maskedLength)}${token.slice(
    length - visible,
  )}`;
}

export function sanitizeTaskForLog(task: TranslateTask): TranslateTask {
  return {
    ...task,
    ...(task.secret ? { secret: maskAccessToken(task.secret) } : {}),
    extraTasks: (task.extraTasks ?? []).map((extraTask) =>
      sanitizeTaskForLog(extraTask),
    ) as TranslateTask["extraTasks"],
  };
}

export class TranslateTaskRunner {
  protected processor: TranslateTaskProcessor;
  protected canCommit?: () => boolean;
  constructor(processor: TranslateTaskProcessor, canCommit?: () => boolean) {
    this.processor = processor;
    this.canCommit = canCommit;
  }

  public async run(data: TranslateTask) {
    // @ts-ignore - Plugin instance is not typed
    const addon = Zotero[config.addonInstance] as Addon;
    const ztoolkit = addon.data.ztoolkit;
    if (!data.langfrom || !data.langto) {
      ztoolkit.log("try auto detect language");
      const { fromLanguage, toLanguage, isInferred } = autoDetectLanguage(
        Zotero.Items.get(data.itemId || -1) || null,
      );
      if (!data.langfrom) {
        data.langfrom = fromLanguage;
        if (isInferred) {
          data.langfromInferred = true;
        }
      }
      data.langto = data.langto || toLanguage;
    }

    // If the task is not new, update language settings
    if (data.processed) {
      updateTranslateTaskLang(data);
    }

    data.callerID = data.callerID || config.addonID;

    data.secret = getServiceSecret(data.service);
    data.status = "processing";
    try {
      ztoolkit.log(sanitizeTaskForLog(data));
      await this.processor(data as Required<TranslateTask>);
      if (this.canCommit && !this.canCommit()) {
        return;
      }
      data.status = "success";
    } catch (e) {
      if (this.canCommit && !this.canCommit()) {
        return;
      }
      if (e instanceof TranslateError) {
        data.result = e.message;
      } else {
        data.result = this.makeErrorInfo(data.service, String(e));
      }
      data.status = "fail";
    }
    data.processed = true;
  }

  protected makeErrorInfo(serviceId: string, detail: string) {
    return `${getString("service-errorPrefix")} ${getString(
      `service-${serviceId}`,
    )}\n\n${detail}`;
  }
}

export function addTranslateTask(
  raw: string,
  itemId?: number,
  type?: TranslateTask["type"],
  service?: string,
) {
  if (!raw) {
    return;
  }
  // @ts-ignore - Plugin instance is not typed
  const addon = Zotero[config.addonInstance] as Addon;
  type = type || "text";
  // Filter raw string

  raw = raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu, " ")
    .normalize("NFKC");

  // Append raw text to last task's raw if in concat mode
  const isConcatMode =
    type === "text" &&
    (addon.data.translate.concatCheckbox ||
      (getPref("enableConcatKey") && addon.data.translate.concatKey));
  const lastTask = getLastTranslateTask({ type: "text" });
  if (isConcatMode && lastTask) {
    const concatRaw = joinConcatenatedSegments(lastTask.raw, raw);

    // If the previous concat task is still streaming, switch to a new task so
    // stale stream callbacks can no longer write into the active output.
    if (lastTask.status === "processing") {
      return createTextTask(
        addon,
        concatRaw,
        itemId ?? lastTask.itemId,
        lastTask.service,
        type,
      );
    }

    lastTask.raw = concatRaw;
    lastTask.result = "";
    lastTask.extraTasks.forEach((extraTask) => {
      extraTask.raw = concatRaw;
      extraTask.result = "";
      extraTask.status = "waiting";
    });
    lastTask.status = "waiting";
    addon.data.translate.activeTaskId = lastTask.id;
    putTranslateTaskAtHead(lastTask.id);
    return lastTask;
  }

  return createTextTask(addon, raw, itemId, service, type);
}

function createTextTask(
  addon: Addon,
  raw: string,
  itemId?: number,
  service?: string,
  type: TranslateTask["type"] = "text",
) {
  const newTask: TranslateTask = {
    id: `${Zotero.Utilities.randomString()}-${new Date().getTime()}`,
    type,
    raw,
    result: "",
    audio: [],
    service: "",
    candidateServices: [],
    itemId,
    status: "waiting",
    extraTasks: [],
  };

  if (!service) {
    setDefaultService(newTask);
  } else {
    newTask.service = service;
  }

  const previousActive = addon.data.translate.activeTaskId;

  addon.data.translate.queue.push(newTask);
  if (newTask.type === "text") {
    addon.data.translate.activeTaskId = newTask.id;
    addon.data.translate.activeReceiveToken += 1;
    if (previousActive && previousActive !== newTask.id) {
      abortActiveRequests();
    }
  }

  if (
    type === "text" &&
    addon.data.panel.windowPanel &&
    !addon.data.panel.windowPanel.closed
  ) {
    (getPref("extraEngines") as string)
      .split(",")
      .filter((s) => s)
      .forEach((extraService) =>
        newTask.extraTasks.push({
          id: `${Zotero.Utilities.randomString()}-${new Date().getTime()}`,
          type: "text",
          raw,
          result: "",
          audio: [],
          service: extraService,
          candidateServices: [],
          extraTasks: [],
          itemId,
          status: "waiting",
        }),
      );
  }

  cleanTasks();
  return newTask;
}

export function addTranslateAnnotationTask(
  libraryID: number,
  itemKey: string,
): TranslateTask | undefined;
export function addTranslateAnnotationTask(
  itemID: number,
): TranslateTask | undefined;
export function addTranslateAnnotationTask(
  itemIDOrLibraryID: number,
  itemKey?: string,
) {
  let item: Zotero.Item | false;
  if (itemKey) {
    item = Zotero.Items.getByLibraryAndKey(
      itemIDOrLibraryID,
      itemKey,
    ) as Zotero.Item;
  } else {
    item = Zotero.Items.get(itemIDOrLibraryID);
  }
  if (!item) {
    return;
  }
  return addTranslateTask(item.annotationText, item.id, "annotation");
}

export function addTranslateTitleTask(
  itemId: number,
  skipIfExists: boolean = false,
) {
  // @ts-ignore - Plugin instance is not typed
  const addon = Zotero[config.addonInstance] as Addon;
  const ztoolkit = addon.data.ztoolkit;
  const item = Zotero.Items.get(itemId);
  if (
    item?.isRegularItem() &&
    !(
      skipIfExists &&
      ztoolkit.ExtraField.getExtraField(item, "titleTranslation")
    )
  ) {
    return addTranslateTask(item.getField("title") as string, item.id, "title");
  }
}

export function addTranslateAbstractTask(
  itemId: number,
  skipIfExists: boolean = false,
) {
  // @ts-ignore - Plugin instance is not typed
  const addon = Zotero[config.addonInstance] as Addon;
  const ztoolkit = addon.data.ztoolkit;
  const item = Zotero.Items.get(itemId);
  if (
    item?.isRegularItem() &&
    !(
      skipIfExists &&
      ztoolkit.ExtraField.getExtraField(item, "abstractTranslation")
    )
  ) {
    return addTranslateTask(
      item.getField("abstractNote") as string,
      item.id,
      "abstract",
    );
  }
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

function setDefaultService(task: TranslateTask) {
  if (getPref("enableDict")) {
    let wordCount = 0;
    for (const s of segmenter.segment(task.raw.trim())) {
      if (s.isWordLike) {
        if (wordCount >= 1) {
          wordCount = 2;
          break;
        }
        wordCount = 1;
      }
    }
    if (wordCount === 1) {
      task.service = getPref("dictSource") as string;
      task.candidateServices.push(getPref("translateSource") as string);
    } else {
      task.service = getPref("translateSource") as string;
    }
  } else {
    task.service = getPref("translateSource") as string;
  }

  task.service =
    task.service || addon.data.translate.services.getAllServices()[0].id;
}

function cleanTasks() {
  // @ts-ignore - Plugin instance is not typed
  const addon = Zotero[config.addonInstance] as Addon;

  if (
    addon.data.translate.queue.length > addon.data.translate.maximumQueueLength
  ) {
    addon.data.translate.queue.splice(
      0,
      Math.floor(addon.data.translate.maximumQueueLength / 3),
    );
  }
}

export function getTranslateTasks(count: number) {
  // @ts-ignore - Plugin instance is not typed
  return (Zotero[config.addonInstance] as Addon).data.translate.queue.slice(
    -count,
  );
}

export function getLastTranslateTask<
  K extends keyof TranslateTask,
  V extends TranslateTask[K],
>(conditions?: { [key in K]: V }) {
  // @ts-ignore - Plugin instance is not typed
  const queue = (Zotero[config.addonInstance] as Addon).data.translate.queue;
  let i = queue.length - 1;
  while (i >= 0) {
    const currentTask = queue[i];
    const notMatchConditions =
      conditions &&
      Object.keys(conditions)
        .map((key) => currentTask[key as K] === conditions[key as K])
        .includes(false);
    if (!notMatchConditions) {
      return queue[i];
    }
    i--;
  }
  return undefined;
}

/**
 * Update the task with the latest language settings.
 */
export function updateTranslateTaskLang(task: TranslateTask) {
  if (!task.langfromInferred) {
    task.langfrom = getPref("sourceLanguage") as string;
  }
  task.langto = getPref("targetLanguage") as string;
}

export function putTranslateTaskAtHead(taskId: string) {
  // @ts-ignore - Plugin instance is not typed
  const queue = (Zotero[config.addonInstance] as Addon).data.translate.queue;
  const idx = queue.findIndex((task) => task.id === taskId);
  if (idx >= 0) {
    const targetTask = queue.splice(idx, 1)[0];
    queue.push(targetTask);
    return true;
  }
  return false;
}

export function registerActiveRequest(xmlhttp: XMLHttpRequest) {
  // @ts-ignore - Plugin instance is not typed
  const addon = Zotero[config.addonInstance] as Addon;
  const list = addon.data.translate.activeRequests;
  if (!list.includes(xmlhttp)) {
    list.push(xmlhttp);
  }
  const cleanup = () => {
    const idx = list.indexOf(xmlhttp);
    if (idx >= 0) {
      list.splice(idx, 1);
    }
  };
  xmlhttp.addEventListener("loadend", cleanup, { once: true });
  xmlhttp.addEventListener("abort", cleanup, { once: true });
  xmlhttp.addEventListener("error", cleanup, { once: true });
}

export function abortActiveRequests() {
  // @ts-ignore - Plugin instance is not typed
  const addon = Zotero[config.addonInstance] as Addon;
  const list = addon.data.translate.activeRequests.splice(0);
  for (const xhr of list) {
    try {
      if (xhr.readyState !== 4) {
        xhr.abort();
      }
    } catch {
      // ignore abort errors
    }
  }
}

export function bumpActiveReceiveToken() {
  // @ts-ignore - Plugin instance is not typed
  const addon = Zotero[config.addonInstance] as Addon;
  addon.data.translate.activeReceiveToken += 1;
  return addon.data.translate.activeReceiveToken;
}

export function getActiveReceiveToken() {
  // @ts-ignore - Plugin instance is not typed
  const addon = Zotero[config.addonInstance] as Addon;
  return addon.data.translate.activeReceiveToken;
}

export function isTaskSnapshotStillActive(
  task: TranslateTask,
  rawSnapshot?: string,
  receiveToken?: number,
) {
  if (task.type !== "text") {
    return true;
  }
  // @ts-ignore - Plugin instance is not typed
  const addon = Zotero[config.addonInstance] as Addon;
  if (
    typeof receiveToken === "number" &&
    addon.data.translate.activeReceiveToken !== receiveToken
  ) {
    return false;
  }
  if (addon.data.translate.activeTaskId !== task.id) {
    return false;
  }
  if (typeof rawSnapshot === "string" && task.raw !== rawSnapshot) {
    const normalizedSnapshot = normalizeTaskSnapshotText(rawSnapshot);
    if (normalizeTaskSnapshotText(task.raw) === normalizedSnapshot) {
      return true;
    }
    return (task.rawSnapshotAliases || []).some(
      (alias) => normalizeTaskSnapshotText(alias) === normalizedSnapshot,
    );
  }
  return true;
}

function normalizeTaskSnapshotText(text: string) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\s+/gu, " ")
    .trim();
}

export function autoDetectLanguage(item: Zotero.Item | null) {
  if (!item) {
    return {
      fromLanguage: getPref("sourceLanguage") as string,
      toLanguage: getPref("targetLanguage") as string,
    };
  }
  // @ts-ignore - Plugin instance is not typed
  const addon = Zotero[config.addonInstance] as Addon;
  const ztoolkit = addon.data.ztoolkit;
  const topItem = Zotero.Items.getTopLevel([item])[0];
  const fromLanguage = getPref("sourceLanguage") as string;
  const toLanguage = getPref("targetLanguage") as string;
  let detectedFromLanguage = fromLanguage;
  // Use cached source language
  const sourceLanguageCache =
    addon.data.translate.cachedSourceLanguage[item.id];
  if (sourceLanguageCache && sourceLanguageCache !== toLanguage) {
    return {
      fromLanguage: sourceLanguageCache,
      toLanguage,
    };
  }
  let isInferred = false;
  if (getPref("enableAutoDetectLanguage")) {
    if (topItem) {
      let itemLanguage: string =
        // Respect language field
        matchLanguage((topItem.getField("language") as string) || "").code;
      ztoolkit.log("try itemLanguage", itemLanguage);
      if (!itemLanguage) {
        // Try the title as well when the abstract is insufficient evidence.
        const inferredLanguage = inferLanguage(
          (topItem.getField("abstractNote") as string) || "",
          (topItem.getField("title") as string) || "",
        ).code;
        ztoolkit.log("try inferredLanguage", inferredLanguage);
        if (inferredLanguage) {
          itemLanguage = inferredLanguage;
        }
      }
      const itemLanguageMajor = itemLanguage.split("-")[0];
      if (
        itemLanguage &&
        ![fromLanguage, toLanguage].find(
          (lang) => lang.split("-")[0] === itemLanguageMajor,
        )
      ) {
        ztoolkit.log("use autoDetect", itemLanguage);
        // If the item language is not the same as the target/source language, use it
        detectedFromLanguage = itemLanguage;
        isInferred = true;
        // Cache so streaming refreshes don't re-run franc detection
        addon.data.translate.cachedSourceLanguage[item.id] = itemLanguage;
      } else {
        // Cache the default so streaming refreshes skip the detection path
        addon.data.translate.cachedSourceLanguage[item.id] = fromLanguage;
      }
    }
  }
  return {
    fromLanguage: detectedFromLanguage,
    toLanguage,
    isInferred,
  };
}
