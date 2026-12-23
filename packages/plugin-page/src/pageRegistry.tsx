import { useInstanceActive } from "@keymaster/runtime";
import { Fragment, createElement, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import { ScopedPluginConsumerProvider as PluginConsumerProvider } from "@keymaster/runtime";
import { createScopedRegistryView } from "webloom-framework/advanced";
import type { PluginConsumer } from "webloom-framework";
import { PAGE_UI_REGISTRY_CAPABILITY } from "@keymaster/contracts";
import type { ApplicationView, PageUiContribution, PageUiRegistry, PageUiRenderer, PageUiLocation, I18nText } from "@keymaster/contracts";
import { comparePagePaths, matchPagePath, pagePathShape } from "./pagePath.js";

interface OwnedEntry { entry: PageUiContribution; consumer: PluginConsumer; ownerInstanceId: string; component: ComponentType<{ location: PageUiLocation }> }
function Contents({ entry, location }: { entry: PageUiContribution; location: PageUiLocation }) { return <>{entry.render(location)}</>; }

/** 注册表、可执行条目与 renderer 都由 page 实例拥有，外界不能枚举原始条目。 */
export function createPageRegistry(resolveText: (label: I18nText) => string = label => typeof label === "string" ? label : label.fallback ?? label.key): { registry: PageUiRegistry; renderer: PageUiRenderer; dispose(): void } {
  const entries = new Map<string, OwnedEntry>();
  const bindings = new WeakMap<PluginConsumer, ReturnType<PageUiRegistry["bind"]>>();
  const listeners = new Set<() => void>();
  let disposed = false;
  let revision = 0;
  const changed = () => {
    revision++;
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* 观察方故障不能破坏注册提交或撤销清理。 */ }
    }
  };
  const active = () => { if (disposed) throw new Error("Page registry is disposed"); };
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const snapshot = () => revision;
  const render = (owned: OwnedEntry, location: PageUiLocation): ReactNode => createElement(owned.component, {
    key: owned.ownerInstanceId + ":" + owned.entry.id,
    location,
  });
  const matching = (predicate: (entry: PageUiContribution) => boolean) => [...entries.values()]
    .filter(owned => owned.consumer.status === "active" && predicate(owned.entry))
    .sort((a, b) => (a.entry.order ?? 0) - (b.entry.order ?? 0) || a.entry.id.localeCompare(b.entry.id));
  const registry: PageUiRegistry = {
    bind(consumer, scope) {
      active();
      if (consumer.status !== "active") throw new Error("Page consumer has been revoked");
      scope.assertActive();
      consumer.capability(PAGE_UI_REGISTRY_CAPABILITY);
      const existing = bindings.get(consumer);
      if (existing) return existing;
      const target = {
        register(entry: PageUiContribution & { ownerInstanceId?: string }) {
          active(); scope.assertActive();
          if (entries.has(entry.id)) throw new Error(`Page contribution id already registered: ${entry.id}`);
          if (entry.kind === "page" && matching(candidate => candidate.kind === "page" && pagePathShape(candidate.path) === pagePathShape(entry.path)).length) {
            throw new Error(`Page contribution path already registered: ${entry.path}`);
          }
          if (entry.kind === "frame" && matching(candidate => candidate.kind === "frame" && candidate.slot === entry.slot).length) throw new Error(`Page frame slot already registered: ${entry.slot}`);
          const contribution = Object.freeze({ ...entry });
          // 出口不携带 consumer/私有闭包作为 props；缓存过的渲染节点也随条目撤下。
          function MountedContribution({ location }: { location: PageUiLocation }) {
            useSyncExternalStore(subscribe, snapshot, snapshot);
            const instanceActive = useInstanceActive(consumer, scope);
            if (!instanceActive || disposed || entries.get(contribution.id)?.component !== MountedContribution) return null;
            return createElement(PluginConsumerProvider, { consumer,
              children: createElement(Contents, { entry: contribution, location }),
            });
          }
          entries.set(entry.id, { entry: contribution, consumer, ownerInstanceId: consumer.instanceId, component: MountedContribution }); changed();
        },
        renderOwned(id: string, location: PageUiLocation) {
          active(); scope.assertActive();
          const owned = entries.get(id);
          return owned?.consumer === consumer && consumer.status === "active" ? render(owned, location) : null;
        },
        unregister(id: string) {
          // 框架的条件清理与 scope 所属实例双重校验，旧清理不能移除同名新条目。
          const owned = entries.get(id);
          if (!owned || owned.ownerInstanceId !== consumer.instanceId) throw new Error("Page contribution is not owned by this instance");
          entries.delete(id); changed();
        },
      };
      const binding = createScopedRegistryView(target, scope, { name: "page.ui",
        registrations: [{ method: "register", idArgument: 0, unregisterMethod: "unregister", ownerInstanceIdProperty: "ownerInstanceId" }],
      });
      bindings.set(consumer, binding);
      return binding;
    },
  };
  let outlet: HTMLElement | null = null;
  let selectedApplication: string | null = null;
  const appViews = new Map<string, { view: ApplicationView; frame?: HTMLIFrameElement }>();
  const resultViews = new Map<string, import("@keymaster/contracts").WorkspaceResultView>();
  let selectedResult: string | null = null;
  const updateFrames = () => {
    for (const [id, { frame }] of appViews) if (frame) frame.hidden = id !== selectedApplication;
  };
  const renderer: PageUiRenderer = {
    openResult(input) {
      active();
      resultViews.get(input.id)?.close();
      let closed = false;
      const view: import("@keymaster/contracts").WorkspaceResultView = {
        id: input.id, title: input.title, render: input.render,
        close() {
          if (closed) return;
          closed = true;
          try { input.onClose(); } finally {
            resultViews.delete(input.id);
            if (selectedResult === input.id) selectedResult = null;
            changed();
          }
        },
      };
      resultViews.set(input.id, view);
      selectedResult = input.id; selectedApplication = null; updateFrames(); changed();
      return view;
    },
    resultViews() { active(); return [...resultViews.values()]; },
    activeResult() { active(); return selectedResult; },
    selectResult(id) {
      active();
      if (id !== null && !resultViews.has(id)) throw new Error("Result is not open");
      selectedResult = id;
      if (id !== null) selectedApplication = null;
      updateFrames(); changed();
    },
    openApplication(input) {
      active();
      if (input.mode === "iframe" && !outlet?.isConnected) throw new Error("Application workspace is not mounted");
      const origin = new URL(input.origin);
      if (!['https:', 'http:'].includes(origin.protocol) || origin.origin !== input.origin || origin.origin === window.location.origin) throw new Error("Applications require a separate HTTP origin");
      appViews.get(input.id)?.view.close();
      let frame: HTMLIFrameElement | undefined;
      let source: Window | null;
      if (input.mode === "iframe") {
        frame = document.createElement("iframe");
        frame.title = input.title;
        frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-downloads");
        frame.referrerPolicy = "no-referrer";
        frame.className = "workspace-app-frame";
        outlet!.append(frame);
        source = frame.contentWindow;
      } else {
        // 必须在点击的同步栈内预开；异步授权和落盘后再开会被浏览器拦截。
        source = window.open("about:blank", "_blank");
      }
      if (!source) { frame?.remove(); throw new Error("Application window unavailable or blocked"); }
      const peer = source;
      const popup = frame ? null : peer;
      let closed = false;
      let closePoll: ReturnType<typeof setInterval> | undefined;
      const view: ApplicationView = {
        id: input.id, title: input.title, origin: input.origin, source: peer, mode: input.mode,
        get closed() { return closed || (frame ? !frame.isConnected : peer.closed); },
        navigate(url) {
          active();
          if (view.closed) throw new Error("Application has closed");
          if (new URL(url).origin !== input.origin) throw new Error("Application origin changed");
          if (frame) frame.src = url;
          else if (popup) popup.location.replace(url);
        },
        focus() {
          active(); if (view.closed) throw new Error("Application has closed");
          if (frame) { selectedApplication = input.id; selectedResult = null; updateFrames(); changed(); frame.focus(); }
          else peer.focus();
        },
        close() {
          if (closed) return;
          closed = true;
          if (closePoll) clearInterval(closePoll);
          // Revoke transport authority before removing the browsing context.
          try { input.onClose(); } finally {
            if (frame) frame.remove();
            else if (!peer.closed) peer.close();
            appViews.delete(input.id);
            if (selectedApplication === input.id) selectedApplication = null;
            updateFrames(); changed();
          }
        },
      };
      appViews.set(input.id, { view, frame });
      if (frame) { selectedApplication = input.id; selectedResult = null; }
      else closePoll = setInterval(() => { if (peer.closed) view.close(); }, 1000);
      updateFrames(); changed();
      return view;
    },
    openSandboxApplication(input) {
      active();
      if (!outlet?.isConnected) throw new Error("Application workspace is not mounted");
      if (!/^keymaster-app:(02|03)[0-9a-f]{64}$/.test(input.aud)) throw new Error("Sandbox audience is invalid");
      appViews.get(input.id)?.view.close();
      // 外层为钱包可信承载页（独立文档，CSP meta 的 frame-src 'none' 约束内层导航）；
      // 应用只在承载页内的沙箱 iframe 中运行，承载页本身不执行应用脚本。
      // 初始化握手以承载页显式就绪消息为准，不依赖初始空白文档的 load 状态。
      const frame = document.createElement("iframe");
      frame.title = input.title;
      frame.setAttribute("src", "/sandbox-carrier.html");
      frame.referrerPolicy = "no-referrer";
      frame.className = "workspace-app-frame";
      outlet!.append(frame);
      const peer = frame.contentWindow;
      if (!peer) { frame.remove(); throw new Error("Sandbox window unavailable"); }
      let closed = false;
      let delivered = false;
      let carrierReady = false;
      let pendingInit: { type: string; instanceId: string; cfg: unknown; loaderDocument: string } | null = null;
      const flushInit = () => {
        if (carrierReady && pendingInit && !closed) {
          peer.postMessage(pendingInit, window.location.origin);
          pendingInit = null;
        }
      };
      const onCarrierMessage = (event: MessageEvent) => {
        if (event.source !== peer || event.origin !== window.location.origin) return;
        if ((event.data as { type?: unknown } | null)?.type === "sandbox-carrier-ready") {
          carrierReady = true;
          flushInit();
        }
      };
      window.addEventListener("message", onCarrierMessage);
      const view: ApplicationView & { deliverSandboxDocument(init: { type: string; instanceId: string; cfg: unknown; loaderDocument: string }): void } = {
        id: input.id, title: input.title, origin: input.aud, source: peer, mode: "iframe",
        get closed() { return closed || !frame.isConnected; },
        navigate() { throw new Error("Sandbox documents are not navigable by URL"); },
        focus() {
          active(); if (view.closed) throw new Error("Application has closed");
          selectedApplication = input.id; selectedResult = null; updateFrames(); changed(); frame.focus();
        },
        close() {
          if (closed) return;
          closed = true;
          window.removeEventListener("message", onCarrierMessage);
          try { input.onClose(); } finally {
            frame.remove();
            appViews.delete(input.id);
            if (selectedApplication === input.id) selectedApplication = null;
            updateFrames(); changed();
          }
        },
        deliverSandboxDocument(init) {
          active();
          if (view.closed) throw new Error("Application has closed");
          if (delivered) throw new Error("Sandbox document already delivered");
          delivered = true;
          pendingInit = init;
          flushInit();
        },
      };
      appViews.set(input.id, { view, frame });
      selectedApplication = input.id; selectedResult = null;
      updateFrames(); changed();
      return view;
    },
    applicationViews() { active(); return [...appViews.values()].map(item => item.view); },
    activeApplication() { active(); return selectedApplication; },
    selectApplication(id) {
      active();
      const item = id === null ? undefined : appViews.get(id);
      if (id !== null && !item) throw new Error("Application is not open");
      if (item?.view.mode === "popup") { item.view.focus(); return; }
      selectedApplication = id; selectedResult = null; updateFrames(); changed();
    },
    attachApplicationOutlet(element) {
      // React detaches refs after scope revocation as well as before it. Null
      // is an idempotent release, not a new use of a disposed renderer.
      if (element === null) {
        for (const item of [...appViews.values()]) item.view.close();
        outlet = null;
        return;
      }
      active();
      if (element === outlet) return;
      outlet = element;
    },
    revision: () => revision,
    hasPage(path) { active(); return matching(entry => entry.kind === "page" && !!matchPagePath(entry.path, path)).length > 0; },
    hasSettings(path) { active(); return matching(entry => entry.kind === "settings-block" && !!matchPagePath(entry.path, path)).length > 0; },
    renderPage(path) {
      active();
      const entry = matching(entry => entry.kind === "page" && !!matchPagePath(entry.path, path))
        .sort((a, b) => a.entry.kind === "page" && b.entry.kind === "page" ? comparePagePaths(a.entry.path, b.entry.path) : 0)[0];
      if (!entry || entry.entry.kind !== "page") return null;
      const location = matchPagePath(entry.entry.path, path)!;
      return createElement(Fragment, null, render(entry, location),
        entry.entry.settingsPlacement === "embedded" ? null : renderer.renderSettings(path));
    },
    renderSettings(path) { active(); return matching(entry => entry.kind === "settings-block" && !!matchPagePath(entry.path, path)).map(entry => render(entry, matchPagePath((entry.entry as Extract<PageUiContribution, { kind: "settings-block" }>).path, path)!)); },
    renderFrame(slot, children, width) { active(); return matching(entry => entry.kind === "frame" && entry.slot === slot).map(entry => render(entry, { path: "", params: {}, children, width })); },
    renderHome(slot, unlocked) {
      active();
      const items = matching(entry => entry.kind === "home" && entry.slot === slot && (!entry.visibleWhen || entry.visibleWhen({ unlocked })));
      const groups = new Map<string, OwnedEntry[]>();
      const ungrouped: OwnedEntry[] = [];
      for (const item of items) {
        if (item.entry.kind !== "home") continue;
        if (!item.entry.space) { ungrouped.push(item); continue; }
        const group = groups.get(item.entry.space.id) ?? [];
        group.push(item); groups.set(item.entry.space.id, group);
      }
      const location = { path: "/", params: {} };
      const cell = (item: OwnedEntry) => createElement("div", { key: item.entry.id, className: "home-layout__cell" }, render(item, location));
      const spaces = [...groups.values()].sort((a, b) => {
        const x = (a[0]!.entry as Extract<PageUiContribution, { kind: "home" }>).space!;
        const y = (b[0]!.entry as Extract<PageUiContribution, { kind: "home" }>).space!;
        return x.order - y.order || x.id.localeCompare(y.id);
      });
      return createElement(Fragment, null, ...ungrouped.map(cell), ...spaces.map(group => {
        const space = (group[0]!.entry as Extract<PageUiContribution, { kind: "home" }>).space!;
        return createElement("section", { key: space.id, className: "business-home__space" }, createElement("h2", null, resolveText(space.label)), ...group.map(cell));
      }));
    },
    renderHeader(slot) { active(); return matching(entry => entry.kind === "header" && entry.slot === slot).map(entry => render(entry, Object.freeze({ path: "", params: Object.freeze({}) }))); },
    subscribe(listener) { active(); listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  return { registry, renderer, dispose() { if (disposed) return; for (const item of [...appViews.values()]) item.view.close(); for (const view of [...resultViews.values()]) view.close(); outlet = null; disposed = true; entries.clear(); changed(); listeners.clear(); } };
}
