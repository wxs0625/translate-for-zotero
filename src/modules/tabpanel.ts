import { getLocaleID } from "../utils/locale";
import { config } from "../../package.json";
import { getPref, setPref } from "../utils/prefs";
import { getLastTranslateTask } from "../utils/task";
import { TranslatorPanel } from "../elements/panel";
import { isWindowAlive } from "../utils/window";
import { services } from "./services";

let paneKey = "";
const pinnedBodies = new WeakSet<HTMLElement>();
const lockedItemDetailsSet = new Set<HTMLElement>();
const hookedItemDetails = new WeakSet<HTMLElement>();
const originalScrollToPaneMap = new WeakMap<
  HTMLElement,
  (paneID: string, ...args: any[]) => any
>();
let suppressPaneHookDepth = 0;
const scheduledSyncTimers = new WeakMap<HTMLElement, number[]>();
const aligningViewItems = new WeakSet<HTMLElement>();
const detailsScrollbarStyleState = new WeakMap<
  HTMLElement,
  {
    detailsOverflowY: string;
    detailsScrollbarWidth: string;
    viewOverflowY: string | null;
    viewScrollbarWidth: string | null;
  }
>();

interface BodyLayoutObserverState {
  resizeObserver: ResizeObserver | null;
  viewItem: HTMLElement | null;
  onScroll: () => void;
  rafId: number | null;
  observedNodes: Set<Element>;
}

const bodyLayoutObservers = new Map<HTMLElement, BodyLayoutObserverState>();

const MIN_VIEW_HEIGHT = 120;
const MIN_PANEL_HEIGHT = 120;
const SYNC_DELAYS_MS = [0, 50, 150, 350];

const verticalScrollKeys = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

function parsePx(value: string | null | undefined): number {
  const num = parseFloat(value || "0");
  return Number.isFinite(num) ? num : 0;
}

function getVerticalChrome(
  elem: Element | null,
  win: Window | null,
  includeMargin = false,
): number {
  if (!elem || !win) {
    return 0;
  }
  const style = win.getComputedStyle(elem);
  if (!style) {
    return 0;
  }
  let total =
    parsePx(style.paddingTop) +
    parsePx(style.paddingBottom) +
    parsePx(style.borderTopWidth) +
    parsePx(style.borderBottomWidth);
  if (includeMargin) {
    total += parsePx(style.marginTop) + parsePx(style.marginBottom);
  }
  return total;
}

function isEditableTarget(target: EventTarget | null) {
  const elem = target as HTMLElement | null;
  if (!elem) {
    return false;
  }
  if ((elem as HTMLInputElement).isContentEditable) {
    return true;
  }
  const tagName = elem.tagName?.toLowerCase();
  return tagName === "input" || tagName === "textarea";
}

function isElementLike(value: unknown): value is HTMLElement {
  return (
    !!value &&
    typeof value === "object" &&
    "nodeType" in value &&
    (value as Node).nodeType === Node.ELEMENT_NODE
  );
}

function getParentElement(elem: Element | null): Element | null {
  if (!elem) {
    return null;
  }
  if (elem.parentElement) {
    return elem.parentElement;
  }
  const root = elem.getRootNode();
  if (root && isElementLike((root as ShadowRoot).host)) {
    return (root as ShadowRoot).host;
  }
  return null;
}

function isReaderDetails(details: HTMLElement | null): boolean {
  if (!details) {
    return false;
  }
  const tabType =
    (details as any).tabType || details.getAttribute("tabType") || "";
  return tabType === "reader";
}

function getDetailsTabID(details: HTMLElement | null): string {
  if (!details) {
    return "";
  }
  return String((details as any).tabID || details.dataset?.tabId || "");
}

function isBodyVisibleInActiveReaderTab(body: HTMLElement): boolean {
  if (!body.isConnected) {
    return false;
  }
  const details = body.closest("item-details") as HTMLElement | null;
  if (!details || !details.isConnected || !isReaderDetails(details)) {
    return false;
  }
  const section = body.closest(
    "item-pane-custom-section",
  ) as HTMLElement | null;
  if (!section || section.hidden) {
    return false;
  }

  const contextPane = details.closest(
    "context-pane, item-pane, #zotero-context-pane, #zotero-context-pane-inner",
  ) as HTMLElement | null;
  if (
    (details as any)._collapsed ||
    contextPane?.getAttribute("collapsed") === "true" ||
    (contextPane as any)?.collapsed === true
  ) {
    return false;
  }

  const deck = details.parentElement as any;
  if (
    deck &&
    "selectedPanel" in deck &&
    deck.selectedPanel &&
    deck.selectedPanel !== details
  ) {
    return false;
  }

  const win = body.ownerDocument?.defaultView as any;
  const zoteroTabs = win?.Zotero_Tabs;
  const detailsTabID = getDetailsTabID(details);
  if (
    zoteroTabs?.selectedID &&
    detailsTabID &&
    zoteroTabs.selectedID !== detailsTabID
  ) {
    return false;
  }

  const viewItem = details.querySelector(
    ".zotero-view-item",
  ) as HTMLElement | null;
  if (!viewItem) {
    return false;
  }
  const viewRect = viewItem.getBoundingClientRect();
  return (
    viewItem.clientHeight >= MIN_VIEW_HEIGHT &&
    viewRect.height >= MIN_VIEW_HEIGHT &&
    viewRect.width > 0
  );
}

function canElementConsumeWheel(elem: HTMLElement, deltaY: number) {
  if (Math.abs(deltaY) <= 0) {
    return false;
  }
  const scrollHeight = elem.scrollHeight;
  const clientHeight = elem.clientHeight;
  if (scrollHeight <= clientHeight + 1) {
    return false;
  }
  if (deltaY > 0) {
    return elem.scrollTop + clientHeight < scrollHeight - 1;
  }
  return elem.scrollTop > 0;
}

function canPanelConsumeWheel(target: HTMLElement | null, deltaY: number) {
  const panel = target?.closest(
    "translator-plugin-panel",
  ) as HTMLElement | null;
  if (!panel) {
    return false;
  }
  let current: Element | null = target;
  while (current) {
    if (isElementLike(current) && canElementConsumeWheel(current, deltaY)) {
      return true;
    }
    if (current === panel) {
      break;
    }
    current = getParentElement(current);
  }
  return false;
}

function onPreventVerticalWheel(ev: Event) {
  const wheelEvent = ev as WheelEvent;
  if (Math.abs(wheelEvent.deltaY) <= 0) {
    return;
  }
  if (
    canPanelConsumeWheel(
      wheelEvent.target as HTMLElement | null,
      wheelEvent.deltaY,
    )
  ) {
    return;
  }
  wheelEvent.preventDefault();
  wheelEvent.stopPropagation();
}

function onPreventVerticalKeydown(ev: Event) {
  const keyEvent = ev as KeyboardEvent;
  if (
    !verticalScrollKeys.has(keyEvent.key) ||
    isEditableTarget(keyEvent.target)
  ) {
    return;
  }
  keyEvent.preventDefault();
  keyEvent.stopPropagation();
}

function onPreventTouchMove(ev: Event) {
  ev.preventDefault();
  ev.stopPropagation();
}

function toggleDetailsScrollbarVisibility(
  details: HTMLElement,
  hidden: boolean,
) {
  const viewItem = details.querySelector(
    ".zotero-view-item",
  ) as HTMLElement | null;
  if (hidden) {
    if (!detailsScrollbarStyleState.has(details)) {
      detailsScrollbarStyleState.set(details, {
        detailsOverflowY: details.style.overflowY,
        detailsScrollbarWidth: details.style.scrollbarWidth,
        viewOverflowY: viewItem ? viewItem.style.overflowY : null,
        viewScrollbarWidth: viewItem ? viewItem.style.scrollbarWidth : null,
      });
    }
    details.style.overflowY = "hidden";
    details.style.scrollbarWidth = "none";
    if (viewItem) {
      viewItem.style.overflowY = "hidden";
      viewItem.style.scrollbarWidth = "none";
    }
    return;
  }

  const previousState = detailsScrollbarStyleState.get(details);
  if (!previousState) {
    return;
  }
  details.style.overflowY = previousState.detailsOverflowY;
  details.style.scrollbarWidth = previousState.detailsScrollbarWidth;
  if (viewItem && previousState.viewOverflowY !== null) {
    viewItem.style.overflowY = previousState.viewOverflowY;
    viewItem.style.scrollbarWidth = previousState.viewScrollbarWidth || "";
  }
  detailsScrollbarStyleState.delete(details);
}

function lockItemDetailsScroll(details: HTMLElement) {
  if (lockedItemDetailsSet.has(details)) {
    // Re-apply styles in case Zotero reset inline overflow on re-render
    toggleDetailsScrollbarVisibility(details, true);
    return;
  }
  toggleDetailsScrollbarVisibility(details, true);
  details.addEventListener("wheel", onPreventVerticalWheel, {
    passive: false,
    capture: true,
  });
  details.addEventListener("keydown", onPreventVerticalKeydown, true);
  details.addEventListener("touchmove", onPreventTouchMove, {
    passive: false,
    capture: true,
  });
  lockedItemDetailsSet.add(details);
}

function unlockItemDetailsScroll(details: HTMLElement | null) {
  if (!details || !lockedItemDetailsSet.has(details)) {
    return;
  }
  details.removeEventListener("wheel", onPreventVerticalWheel, true);
  details.removeEventListener("keydown", onPreventVerticalKeydown, true);
  details.removeEventListener("touchmove", onPreventTouchMove, true);
  toggleDetailsScrollbarVisibility(details, false);
  lockedItemDetailsSet.delete(details);
}

function isAllowedHeaderTarget(target: HTMLElement | null) {
  if (!target) {
    return false;
  }
  if (target.closest(".translate-pin-indicator")) {
    return true;
  }
  const button = target.closest("toolbarbutton, button") as HTMLElement | null;
  if (!button) {
    return false;
  }
  const l10nID = button.getAttribute("data-l10n-id") || "";
  return (
    l10nID === getLocaleID("itemPaneSection-openStandalone") ||
    l10nID === getLocaleID("itemPaneSection-fullHeight")
  );
}

function keepSectionExpanded(body: HTMLElement) {
  const section = body.closest(
    "item-pane-custom-section",
  ) as HTMLElement | null;
  const collapsible = section?.querySelector(
    "collapsible-section",
  ) as HTMLElement | null;
  const head = section?.querySelector(".head") as HTMLElement | null;
  if (!section || !head) {
    return;
  }
  if (head.dataset.translateNoCollapseBound !== "true") {
    head.dataset.translateNoCollapseBound = "true";
    head.addEventListener(
      "click",
      (ev: MouseEvent) => {
        if (isAllowedHeaderTarget(ev.target as HTMLElement | null)) {
          return;
        }
        ev.preventDefault();
        ev.stopPropagation();
      },
      true,
    );
    head.addEventListener(
      "keydown",
      (ev: KeyboardEvent) => {
        if (!(["Enter", " "] as string[]).includes(ev.key)) {
          return;
        }
        if (isAllowedHeaderTarget(ev.target as HTMLElement | null)) {
          return;
        }
        ev.preventDefault();
        ev.stopPropagation();
      },
      true,
    );
  }

  // Keep this section permanently expanded and never capped by stale --open-height.
  section.classList.remove("collapsed");
  section.removeAttribute("collapsed");
  section.setAttribute("open", "true");
  if (collapsible) {
    collapsible.setAttribute("open", "true");
    collapsible.style.removeProperty("--open-height");
  }
}

function ensureHeaderPinIndicator(body: HTMLElement) {
  const section = body.closest(
    "item-pane-custom-section",
  ) as HTMLElement | null;
  const head = section?.querySelector(".head") as HTMLElement | null;
  if (!head) {
    return null;
  }
  if (head.dataset.translatePinHeadBound !== "true") {
    head.dataset.translatePinHeadBound = "true";
    head.addEventListener("dblclick", (ev: MouseEvent) => {
      if (ev.button !== 0) {
        return;
      }
      const target = ev.target as HTMLElement | null;
      if (target?.closest("toolbarbutton, button, .translate-pin-indicator")) {
        return;
      }
      ev.preventDefault();
      applyPinnedState(body, !pinnedBodies.has(body));
    });
  }
  let indicator = head.querySelector(
    ".translate-pin-indicator",
  ) as HTMLElement | null;
  if (!indicator) {
    indicator = head.ownerDocument.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "span",
    ) as unknown as HTMLElement;
    indicator.className = "translate-pin-indicator";
    indicator.style.width = "16px";
    indicator.style.height = "16px";
    indicator.style.minWidth = "16px";
    indicator.style.marginInlineEnd = "6px";
    indicator.style.background = `center / contain no-repeat url(chrome://${config.addonRef}/content/icons/lock-12.svg)`;
    indicator.style.cursor = "pointer";

    const firstAction = head.querySelector(
      "toolbarbutton, button, image",
    ) as ChildNode | null;
    if (firstAction?.parentNode === head) {
      head.insertBefore(indicator, firstAction);
    } else {
      head.append(indicator);
    }

    indicator.addEventListener("click", (ev: MouseEvent) => {
      if (ev.button !== 0) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      applyPinnedState(body, !pinnedBodies.has(body));
    });
  }
  return indicator;
}

function alignTranslateSectionToTop(body: HTMLElement): boolean {
  if (!isBodyVisibleInActiveReaderTab(body)) {
    return false;
  }
  const details = body.closest("item-details") as HTMLElement | null;
  const section = body.closest(
    "item-pane-custom-section",
  ) as HTMLElement | null;
  const viewItem = details?.querySelector(
    ".zotero-view-item",
  ) as HTMLElement | null;
  if (!details || !section || !viewItem) {
    return false;
  }

  const viewRect = viewItem.getBoundingClientRect();
  const sectionRect = section.getBoundingClientRect();
  if (viewRect.height < MIN_VIEW_HEIGHT) {
    return false;
  }

  const delta = sectionRect.top - viewRect.top;
  const targetScrollTop = Math.max(0, Math.round(viewItem.scrollTop + delta));
  const neededMinScrollHeight = Math.ceil(
    targetScrollTop + viewItem.clientHeight,
  );
  const currentMinScrollHeight = parsePx(
    viewItem.style.getPropertyValue("--min-scroll-height"),
  );
  if (Math.abs(currentMinScrollHeight - neededMinScrollHeight) >= 1) {
    viewItem.style.setProperty(
      "--min-scroll-height",
      `${neededMinScrollHeight}px`,
    );
  }

  if (
    Math.abs(delta) >= 1 ||
    Math.abs(viewItem.scrollTop - targetScrollTop) >= 1
  ) {
    aligningViewItems.add(viewItem);
    try {
      viewItem.scrollTop = targetScrollTop;
    } finally {
      aligningViewItems.delete(viewItem);
    }
  }
  if (typeof (details as any)._lastScrollTop === "number") {
    (details as any)._lastScrollTop = viewItem.scrollTop;
  }
  return true;
}

function syncTranslateSectionLayout(body: HTMLElement, forceAlign = false) {
  if (!isBodyVisibleInActiveReaderTab(body)) {
    return;
  }
  keepSectionExpanded(body);
  ensureLayoutObservers(body);
  const updated = onUpdateHeight({ body });
  if (forceAlign || pinnedBodies.has(body)) {
    alignTranslateSectionToTop(body);
    if (updated) {
      // Re-verify once after height update in case layout shifted section top
      alignTranslateSectionToTop(body);
    }
  }
}

function scheduleFrameSync(body: HTMLElement, forceAlign = false) {
  const state = bodyLayoutObservers.get(body);
  const win = body.ownerDocument?.defaultView;
  if (!state || !win?.requestAnimationFrame) {
    syncTranslateSectionLayout(body, forceAlign);
    return;
  }
  if (state.rafId !== null) {
    if (!forceAlign) {
      return;
    }
    win.cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }
  state.rafId = win.requestAnimationFrame(() => {
    state.rafId = null;
    syncTranslateSectionLayout(body, forceAlign);
  });
}

function ensureLayoutObservers(body: HTMLElement) {
  const details = body.closest("item-details") as HTMLElement | null;
  const section = body.closest(
    "item-pane-custom-section",
  ) as HTMLElement | null;
  const viewItem = details?.querySelector(
    ".zotero-view-item",
  ) as HTMLElement | null;
  const head = section?.querySelector(".head") as HTMLElement | null;
  if (!details || !section || !viewItem) {
    return;
  }

  let state = bodyLayoutObservers.get(body);
  if (state && state.viewItem !== viewItem) {
    disconnectLayoutObservers(body);
    state = undefined;
  }

  const win = body.ownerDocument?.defaultView as any;
  if (!state) {
    const onScroll = () => {
      if (
        aligningViewItems.has(viewItem) ||
        !pinnedBodies.has(body) ||
        !isBodyVisibleInActiveReaderTab(body)
      ) {
        return;
      }
      const viewRect = viewItem.getBoundingClientRect();
      const sectionRect = section.getBoundingClientRect();
      if (Math.abs(sectionRect.top - viewRect.top) >= 1) {
        alignTranslateSectionToTop(body);
        scheduleFrameSync(body, false);
      }
    };

    const ResizeObserverCtor = win?.ResizeObserver;
    const resizeObserver: ResizeObserver | null = ResizeObserverCtor
      ? new ResizeObserverCtor(() => {
          if (isBodyVisibleInActiveReaderTab(body)) {
            scheduleFrameSync(body, false);
          }
        })
      : null;

    viewItem.addEventListener("scroll", onScroll, { passive: true });
    state = {
      resizeObserver,
      viewItem,
      onScroll,
      rafId: null,
      observedNodes: new Set<Element>(),
    };
    bodyLayoutObservers.set(body, state);
  }

  if (state.resizeObserver) {
    const targets: Element[] = [viewItem, section];
    if (head) {
      targets.push(head);
    }
    for (const target of targets) {
      if (!state.observedNodes.has(target)) {
        state.resizeObserver.observe(target);
        state.observedNodes.add(target);
      }
    }
  }
}

function disconnectLayoutObservers(body: HTMLElement) {
  const state = bodyLayoutObservers.get(body);
  if (!state) {
    return;
  }
  if (state.rafId !== null) {
    const win = body.ownerDocument?.defaultView;
    win?.cancelAnimationFrame?.(state.rafId);
    state.rafId = null;
  }
  state.resizeObserver?.disconnect();
  state.viewItem?.removeEventListener("scroll", state.onScroll);
  state.observedNodes.clear();
  bodyLayoutObservers.delete(body);
}

function applyPinnedState(body: HTMLElement, pinned: boolean) {
  keepSectionExpanded(body);
  const section = body.closest(
    "item-pane-custom-section",
  ) as HTMLElement | null;
  const details = body.closest("item-details") as HTMLElement | null;
  const pinIndicator = ensureHeaderPinIndicator(body);
  if (pinIndicator) {
    pinIndicator.style.opacity = pinned ? "0.95" : "0.35";
  }
  if (!details) {
    return;
  }
  section?.toggleAttribute("data-translate-pinned", pinned);
  if (pinned) {
    pinnedBodies.add(body);
    lockItemDetailsScroll(details);
    ensureLayoutObservers(body);
    syncTranslateSectionLayout(body, true);
  } else {
    pinnedBodies.delete(body);
    unlockItemDetailsScroll(details);
    clearScheduledSync(body);
  }
}

function maximizeTranslateSection(body: HTMLElement) {
  if (isBodyVisibleInActiveReaderTab(body)) {
    syncTranslateSectionLayout(body, true);
    return;
  }
  const details = body.closest("item-details") as any;
  onUpdateHeight({ body });
  suppressPaneHookDepth += 1;
  try {
    details?.scrollToPane?.(paneKey || "translate", "instant");
  } finally {
    suppressPaneHookDepth = Math.max(0, suppressPaneHookDepth - 1);
  }
}

function ensurePaneSwitchUnlock(body: HTMLElement) {
  const details = body.closest("item-details") as HTMLElement | null;
  if (!details || hookedItemDetails.has(details)) {
    return;
  }
  const rawOriginal = (details as any).scrollToPane;
  if (typeof rawOriginal !== "function") {
    return;
  }
  const original = rawOriginal.bind(details);
  hookedItemDetails.add(details);
  originalScrollToPaneMap.set(details, rawOriginal);
  (details as any).scrollToPane = (paneID: string, ...args: any[]) => {
    if (!body.isConnected) {
      return original(paneID, ...args);
    }
    if (suppressPaneHookDepth === 0 && paneID) {
      const translatePaneID = paneKey || "translate";
      if (paneID === translatePaneID) {
        applyPinnedState(body, true);
        if (isBodyVisibleInActiveReaderTab(body)) {
          return original(paneID, "instant");
        }
      } else if (pinnedBodies.has(body)) {
        applyPinnedState(body, false);
      }
    }
    return original(paneID, ...args);
  };
}

function restorePaneSwitchHook(details: HTMLElement | null) {
  if (!details || !hookedItemDetails.has(details)) {
    return;
  }
  const rawOriginal = originalScrollToPaneMap.get(details);
  if (rawOriginal) {
    (details as any).scrollToPane = rawOriginal;
    originalScrollToPaneMap.delete(details);
  }
  hookedItemDetails.delete(details);
}

function clearScheduledSync(body: HTMLElement) {
  const view = body.ownerDocument?.defaultView;
  const clearTimer = view?.clearTimeout?.bind(view) ?? clearTimeout;
  const timers = scheduledSyncTimers.get(body);
  if (!timers?.length) {
    return;
  }
  timers.forEach((id) => clearTimer(id));
  scheduledSyncTimers.delete(body);
}

function scheduleSyncTranslateSection(body: HTMLElement) {
  clearScheduledSync(body);
  const view = body.ownerDocument?.defaultView;
  const setTimer = view?.setTimeout?.bind(view) ?? setTimeout;
  scheduleFrameSync(body, false);
  const timers = SYNC_DELAYS_MS.map(
    (delay) =>
      setTimer(() => {
        if (!body.isConnected) {
          clearScheduledSync(body);
          return;
        }
        syncTranslateSectionLayout(body, false);
      }, delay) as unknown as number,
  );
  scheduledSyncTimers.set(body, timers);
}

export function onReaderTabChange(
  tabIDs: string[],
  _extraData?: { [key: string]: any },
) {
  const activeTabID = tabIDs[0] || "";
  for (const [paneUID, body] of panelBodies.entries()) {
    if (!body.isConnected) {
      continue;
    }
    const details = body.closest("item-details") as HTMLElement | null;
    if (!isReaderDetails(details)) {
      continue;
    }
    const detailsTabID = getDetailsTabID(details);
    if (activeTabID && detailsTabID && detailsTabID !== activeTabID) {
      continue;
    }
    keepSectionExpanded(body);
    ensureLayoutObservers(body);
    if (pinnedBodies.has(body) && details) {
      lockItemDetailsScroll(details);
    }
    if (body.dataset.needsPanelRefresh === "true") {
      delete body.dataset.needsPanelRefresh;
      const panel = body.querySelector(
        "translator-plugin-panel",
      ) as TranslatorPanel | null;
      if (panel && panel.item) {
        panel.render();
      } else {
        (addon.data.panel.activePanels[paneUID] as any)?.();
      }
    }
    scheduleSyncTranslateSection(body);
  }
}

export function cleanupReaderTabPanels() {
  for (const body of [...panelBodies.values()]) {
    clearScheduledSync(body);
    disconnectLayoutObservers(body);
    const details = body.closest("item-details") as HTMLElement | null;
    applyPinnedState(body, false);
    restorePaneSwitchHook(details);
  }
  for (const details of [...lockedItemDetailsSet]) {
    unlockItemDetailsScroll(details);
  }
}

export function registerReaderTabPanel() {
  const key = Zotero.ItemPaneManager.registerSection({
    paneID: "translate",
    pluginID: config.addonID,
    header: {
      l10nID: getLocaleID("itemPaneSection-header"),
      icon: `chrome://${config.addonRef}/content/icons/section-16.svg`,
    },
    sidenav: {
      l10nID: getLocaleID("itemPaneSection-sidenav"),
      icon: `chrome://${config.addonRef}/content/icons/section-20.svg`,
      // @ts-ignore - `orderable` is not in the section typings
      orderable: false,
    },
    bodyXHTML: "<translator-plugin-panel />",
    onInit,
    onDestroy,
    onRender: ({ body, item }) => {
      const panel = body.querySelector(
        "translator-plugin-panel",
      ) as TranslatorPanel;
      panel.item = item;
      panel.render();
      keepSectionExpanded(body);
      ensureLayoutObservers(body);
      const details = body.closest("item-details") as HTMLElement | null;
      if (!isReaderDetails(details)) {
        return;
      }
      const nextItemID = String(item?.id || "");
      const prevItemID = body.dataset.itemID || "";
      if (!prevItemID || nextItemID !== prevItemID) {
        body.dataset.itemID = nextItemID;
        applyPinnedState(body, true);
        scheduleSyncTranslateSection(body);
      } else if (pinnedBodies.has(body)) {
        scheduleSyncTranslateSection(body);
      }
    },
    onItemChange,
    sectionButtons: [
      {
        type: "openStandalone",
        icon: "chrome://zotero/skin/16/universal/open-link.svg",
        l10nID: getLocaleID("itemPaneSection-openStandalone"),
        onClick: ({ event }) => {
          openWindowPanel();
        },
      },
      {
        type: "fullHeight",
        icon: `chrome://${config.addonRef}/content/icons/full-16.svg`,
        l10nID: getLocaleID("itemPaneSection-fullHeight"),
        onClick: ({ body }) => {
          maximizeTranslateSection(body);
        },
      },
    ],
  });
  if (key) paneKey = key;
}

async function openWindowPanel() {
  if (addon.data.panel.windowPanel && !addon.data.panel.windowPanel.closed) {
    addon.data.panel.windowPanel.close();
  }
  const dialogData = {
    loadLock: Zotero.Promise.defer(),
  };
  const win: Window = ztoolkit.getGlobal("openDialog")(
    `chrome://${config.addonRef}/content/standalone.xhtml`,
    `${config.addonRef}-standalone`,
    `chrome,extrachrome,menubar,resizable=yes,scrollbars,status,dialog=no,${
      getPref("keepWindowTop") ? ",alwaysRaised=yes" : ""
    }`,
    dialogData,
  )!;
  await dialogData.loadLock.promise;
  buildExtraPanel(win.document);
  updateExtraPanel(win.document);
  addon.data.panel.windowPanel = win;
}

export function updateReaderTabPanels() {
  let refreshedVisibleReaderPanel = false;
  for (const [paneUID, body] of panelBodies.entries()) {
    if (!body.isConnected) {
      continue;
    }
    if (isBodyVisibleInActiveReaderTab(body)) {
      refreshedVisibleReaderPanel = true;
      delete body.dataset.needsPanelRefresh;
      const panel = body.querySelector(
        "translator-plugin-panel",
      ) as TranslatorPanel | null;
      if (panel && panel.item) {
        panel.render();
      } else {
        (addon.data.panel.activePanels[paneUID] as any)?.();
      }
    } else {
      body.dataset.needsPanelRefresh = "true";
    }
  }
  if (!refreshedVisibleReaderPanel) {
    Object.values(addon.data.panel.activePanels).forEach((refresh: any) =>
      refresh(),
    );
  }
  const win = addon.data.panel.windowPanel;
  if (win && isWindowAlive(win)) {
    updateExtraPanel(win.document);
  }
}

export function refreshPanelModelMenus() {
  const containers: Array<HTMLElement | Document> = [...panelBodies.values()];
  const win = addon.data.panel.windowPanel;
  if (win && isWindowAlive(win)) {
    containers.push(win.document);
  }
  for (const container of containers) {
    const panel = container.querySelector(
      "translator-plugin-panel",
    ) as TranslatorPanel;
    panel?.refreshModelMenu();
  }
}

export function refreshPanelServicesMenus() {
  const containers: Array<HTMLElement | Document> = [...panelBodies.values()];
  const win = addon.data.panel.windowPanel;
  if (win && isWindowAlive(win)) {
    containers.push(win.document);
  }
  for (const container of containers) {
    const panel = container.querySelector(
      "translator-plugin-panel",
    ) as TranslatorPanel;
    panel?.refreshServicesMenu();
  }
}

const panelBodies = new Map<string, HTMLElement>();

function onInit({ body, refresh }: { body: HTMLElement; refresh: () => void }) {
  const paneUID = Zotero.Utilities.randomString(8);
  body.dataset.paneUid = paneUID;
  addon.data.panel.activePanels[paneUID] = refresh;
  panelBodies.set(paneUID, body);
  keepSectionExpanded(body);
  ensureHeaderPinIndicator(body);
  ensurePaneSwitchUnlock(body);
  ensureLayoutObservers(body);
  const details = body.closest("item-details") as HTMLElement | null;
  if (isReaderDetails(details)) {
    // Pin and maximize on startup so the sidebar stays fixed and the panel opens at full height
    applyPinnedState(body, true);
    scheduleSyncTranslateSection(body);
  }
}

function buildExtraPanel(doc: Document) {
  doc.querySelector("#add-source")?.addEventListener("click", () => {
    const extraServices = getPref("extraEngines");
    const allServices = services.getAllServices();
    setPref(
      "extraEngines",
      extraServices
        ? `${extraServices},${allServices[0].id}`
        : allServices[0].id,
    );
    openWindowPanel();
  });
  const pinButton = doc.querySelector("#pin-window") as XUL.Button;
  pinButton?.addEventListener("click", () => {
    setPref("keepWindowTop", !getPref("keepWindowTop"));
    openWindowPanel();
  });
  pinButton.dataset.l10nArgs = JSON.stringify({
    mode: getPref("keepWindowTop") ? "pinned" : "unpinned",
  });

  const extraEngines = (getPref("extraEngines") as string)
    .split(",")
    .filter((thisServiceId) => services.getServiceById(thisServiceId));
  if (!extraEngines.length) {
    return;
  }
  ztoolkit.UI.appendElement(
    {
      tag: "vbox",
      styles: {
        flexShrink: "1",
        flexGrow: "1",
      },
      children: extraEngines.map((serviceId, idx) => {
        return {
          tag: "vbox",
          styles: {
            flexShrink: "1",
            flexGrow: "1",
          },
          children: [
            {
              tag: "hbox",
              id: `${serviceId}-${idx}`,
              attributes: {
                align: "center",
              },
              classList: [serviceId],
              children: [
                {
                  tag: "menulist",
                  attributes: {
                    value: serviceId,
                    native: "true",
                  },
                  listeners: [
                    {
                      type: "command",
                      listener: (ev: Event) => {
                        const menulist = ev.currentTarget as XUL.MenuList;
                        const newService = menulist.value;
                        const [serviceId, idx] =
                          menulist.parentElement?.id.split("-") || [];
                        const extraServices = (
                          getPref("extraEngines") as string
                        ).split(",");
                        if (extraServices[Number(idx)] === serviceId) {
                          // If the idx and service matches
                          extraServices[Number(idx)] = newService;
                          menulist.parentElement!.id = `${newService}-${idx}`;
                          menulist.parentElement!.className = newService;
                          setPref("extraEngines", extraServices.join(","));
                        } else {
                          // Otherwise reload window
                          openWindowPanel();
                        }
                      },
                    },
                  ],
                  children: [
                    {
                      tag: "menupopup",
                      children: services
                        .getAllServicesWithType("sentence")
                        .map((s) => ({
                          tag: "menuitem",
                          attributes: {
                            label: services.getServiceNameByID(s.id),
                            value: s.id,
                          },
                        })),
                    },
                  ],
                },
                {
                  tag: "button",
                  namespace: "xul",
                  attributes: {
                    "data-l10n-id": getLocaleID("remove-source"),
                  },
                  listeners: [
                    {
                      type: "click",
                      listener: (ev) => {
                        const [serviceId, idx] =
                          (ev.target as XUL.Button).parentElement?.id.split(
                            "-",
                          ) || [];
                        const extraServices = (
                          getPref("extraEngines") as string
                        ).split(",");
                        // If the idx and service matches
                        if (extraServices[Number(idx)] === serviceId) {
                          extraServices.splice(Number(idx), 1);
                          setPref("extraEngines", extraServices.join(","));
                        }
                        openWindowPanel();
                      },
                    },
                  ],
                },
              ],
            },
            {
              tag: "editable-text",
              namespace: "xul",
              attributes: {
                multiline: "true",
              },
              styles: {
                fontSize: `${getPref("fontSize")}px`,
                lineHeight: getPref("lineHeight") as string,
              },
            },
          ],
        };
      }),
    },
    doc.querySelector("#extra-container")!,
  );
}

function onItemChange({
  tabType,
  item,
  body,
  setEnabled,
}: {
  tabType: string;
  item: Zotero.Item;
  body: HTMLElement;
  setEnabled: (enabled: boolean) => void;
}) {
  if (tabType !== "reader") {
    applyPinnedState(body, false);
    setEnabled(false);
  } else {
    setEnabled(true);
    keepSectionExpanded(body);
    ensureLayoutObservers(body);
    applyPinnedState(body, true);
    scheduleSyncTranslateSection(body);
  }
  const nextItemID = String(item?.id || "");
  addon.data.translate.concatKey = false;
  addon.data.translate.concatCheckbox = false;
  addon.hooks.onReaderTabPanelRefresh();
  body.dataset.itemID = nextItemID;
  return true;
}

function updateExtraPanel(container: HTMLElement | Document) {
  const lastTask = getLastTranslateTask();
  const panel = container.querySelector(
    "translator-plugin-panel",
  ) as TranslatorPanel;
  if (panel) {
    panel.item = Zotero.Items.get(lastTask?.itemId || -1) || null;
    panel.render();
  }

  const extraTasks = lastTask?.extraTasks;
  if (extraTasks?.length === 0) {
    return;
  }
  extraTasks?.forEach((task) => {
    Array.from(
      container.querySelectorAll(`.${task.service}+editable-text`),
    ).forEach((elem) => ((elem as HTMLTextAreaElement).value = task.result));
  });
}

function onDestroy(options: any) {
  const { body } = options;
  const paneUID = body.dataset.paneUid;
  const details = body.closest("item-details") as HTMLElement | null;
  clearScheduledSync(body);
  disconnectLayoutObservers(body);
  applyPinnedState(body, false);
  restorePaneSwitchHook(details);
  delete addon.data.panel.activePanels[paneUID];
  panelBodies.delete(paneUID);
}

function onUpdateHeight({ body }: { body: HTMLElement }): boolean {
  if (!isBodyVisibleInActiveReaderTab(body)) {
    return false;
  }
  const details = body.closest("item-details") as HTMLElement | null;
  const section = body.closest(
    "item-pane-custom-section",
  ) as HTMLElement | null;
  const viewItem = details?.querySelector(
    ".zotero-view-item",
  ) as HTMLElement | null;
  const collapsible = section?.querySelector(
    "collapsible-section",
  ) as HTMLElement | null;
  const head = section?.querySelector(".head") as HTMLElement | null;
  if (!viewItem || !section || !head) {
    return false;
  }

  const viewHeight = viewItem.clientHeight;
  const headRect = head.getBoundingClientRect();
  const headHeight = headRect.height || head.clientHeight;
  if (viewHeight < MIN_VIEW_HEIGHT || headHeight <= 0) {
    return false;
  }

  const win = body.ownerDocument?.defaultView || null;
  const viewStyle = win?.getComputedStyle(viewItem) || null;
  const viewPaddingY = viewStyle
    ? parsePx(viewStyle.paddingTop) + parsePx(viewStyle.paddingBottom)
    : 0;
  const sectionChromeY = getVerticalChrome(section, win, false);
  const collapsibleStyle =
    collapsible && win ? win.getComputedStyle(collapsible) : null;
  const collapsibleChromeY = collapsible
    ? getVerticalChrome(collapsible, win, false) +
      parsePx(collapsibleStyle?.rowGap)
    : 8;
  const bodyChromeY = getVerticalChrome(body, win, true);

  // Subtract 2px safety margin for subpixel / fractional DPI rounding
  const availableHeight = Math.floor(
    viewHeight -
      viewPaddingY -
      headHeight -
      sectionChromeY -
      collapsibleChromeY -
      bodyChromeY -
      2,
  );
  const targetHeight = Math.max(MIN_PANEL_HEIGHT, availableHeight);
  const nextValue = `${targetHeight}px`;
  const heightKey = "--details-height";
  if (body.style.getPropertyValue(heightKey) !== nextValue) {
    body.style.setProperty(heightKey, nextValue);
  }
  return true;
}
