import { AiDisplayError, aiErrorText } from "./displayError.js";
import { usePluginI18n } from "@keymaster/runtime";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AiRuntime } from "./runtime.js";
import type { Artifact, Json } from "./types.js";

const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'";
const BOOTSTRAP = `(()=>{let port,resolve;const ready=new Promise(r=>resolve=r),pending=new Map();let serial=0;Object.defineProperty(window,'keymasterAI',{value:Object.freeze({ready,async submit(payload){await ready;const id=String(++serial);return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{pending.delete(id);reject(new Error('宿主响应超时，请检查会话状态'))},30000);pending.set(id,{resolve,reject,timer});port.postMessage({type:'submit',id,payload})})}})});window.addEventListener('message',function init(e){if(e.source!==parent||e.data?.type!=='keymaster-ai-init'||!e.ports[0]||port)return;port=e.ports[0];port.onmessage=e=>{const p=pending.get(e.data?.id);if(!p)return;clearTimeout(p.timer);pending.delete(e.data.id);e.data.ok?p.resolve({accepted:true}):p.reject(new Error(e.data.error||'提交失败'))};port.start();resolve();window.removeEventListener('message',init)});})();`;

function documentFor(html: string) {
  // Never pre-parse untrusted markup in a policy-free DOMParser document: even
  // inert HTML parsers may start resource loads. The iframe parser sees our CSP
  // and bridge first. Nested document wrappers are handled by the HTML parser;
  // later meta policies cannot relax an already-applied CSP.
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${CSP}"><meta name="referrer" content="no-referrer"><script>${BOOTSTRAP}</script></head><body>${html}</body></html>`;
}
function feedback(value: unknown): { action: string; values: Record<string, Json> } {
  const encoded = JSON.stringify(value);
  if (!encoded || encoded.length > 64_000) throw new AiDisplayError("feedbackLimit", "反馈太大（最多 64KB）");
  const parsed = JSON.parse(encoded);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.action !== "string" || !parsed.action.trim() || parsed.action.length > 200 || !parsed.values || typeof parsed.values !== "object" || Array.isArray(parsed.values)) throw new AiDisplayError("feedbackInvalid", "反馈必须包含 action 字符串和 values 对象");
  return { action: parsed.action, values: parsed.values };
}
export function Sandbox({ artifact, runtime, conversationId, onSubmit, onBack }: { artifact: Artifact; runtime: AiRuntime; conversationId: string; onSubmit(payload: { action: string; values: Record<string, Json> }): Promise<void>; onBack(): void }) {
  const { t: translate, text } = usePluginI18n();
  useSyncExternalStore(runtime.subscribe, runtime.snapshot, runtime.snapshot);
  const outlet = useRef<HTMLDivElement>(null);
  const handler = useRef(onSubmit); handler.current = onSubmit;
  const [status, setStatus] = useState("");
  const [accepted, setAccepted] = useState(false);
  const srcDoc = useMemo(() => documentFor(artifact.html), [artifact.html]);
  useEffect(() => {
    // Own the document and its channel in the same effect. StrictMode cleanup
    // must not leave a live iframe holding a closed port and a resolved ready.
    const frame = document.createElement("iframe");
    frame.title = translate("ai.result.frameTitle", { title: artifact.title });
    // Without allow-forms Chromium suppresses the submit event itself, so a
    // form's JS handler cannot preventDefault() and call our bridge. CSP's
    // form-action 'none' still blocks native form navigation/submission.
    frame.setAttribute("sandbox", "allow-scripts allow-forms");
    frame.referrerPolicy = "no-referrer";
    frame.allow = "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; payment 'none'; usb 'none'";
    let active = true, initialized = false;
    let channel: MessageChannel | undefined;
    const closeChannel = () => {
      if (!channel) return;
      channel.port1.onmessage = null;
      channel.port1.close(); channel.port2.close();
      channel = undefined;
    };
    const submit = handler.current;
    setStatus(""); setAccepted(false);
    const load = () => {
      if (!active) return;
      // Never grant a new bridge after navigation by the generated document.
      if (initialized) { closeChannel(); setStatus(translate("ai.result.navigated")); return; }
      initialized = true;
      try {
        const target = frame.contentWindow;
        if (!target) throw new Error(translate("ai.result.notReady"));
        const next = new MessageChannel(); channel = next;
        let busy = false, lastSubmission = 0;
        const seen = new Set<string>();
        next.port1.onmessage = async event => {
          if (!active || channel !== next) return;
          const data = event.data;
          if (!data || data.type !== "submit" || typeof data.id !== "string" || data.id.length > 64) return;
          if (seen.has(data.id)) return;
          if (seen.size >= 1000) { closeChannel(); setStatus(translate("ai.result.tooMany")); return; }
          seen.add(data.id);
          let acquired = false;
          try {
            if (busy || Date.now() - lastSubmission < 1000) throw new Error(translate("ai.result.wait"));
            const payload = feedback(data.payload);
            busy = true; acquired = true; lastSubmission = Date.now(); setAccepted(false); setStatus(translate("ai.result.submitting"));
            await submit(payload);
            if (!active || channel !== next) return;
            setAccepted(true); setStatus(translate("ai.result.accepted"));
            next.port1.postMessage({ id: data.id, ok: true });
          } catch (error) {
            if (!active || channel !== next) return;
            const detail = text(aiErrorText(error, { key: "ai.result.submitError", fallback: "Submission failed" }));
            setStatus(translate("ai.result.submitFailed", { value1: detail })); next.port1.postMessage({ id: data.id, ok: false, error: error instanceof Error ? error.message : detail });
          } finally { if (acquired) busy = false; }
        };
        next.port1.start();
        target.postMessage({ type: "keymaster-ai-init" }, "*", [next.port2]);
      } catch (error) {
        closeChannel();
        setStatus(translate("ai.result.channelFailed", { value1: error instanceof Error ? error.message : String(error) }));
      }
    };
    frame.addEventListener("load", load);
    frame.srcdoc = srcDoc;
    outlet.current!.append(frame);
    return () => {
      active = false;
      frame.removeEventListener("load", load);
      closeChannel();
      frame.remove();
    };
  }, [srcDoc, artifact.title, conversationId]);
  return <section className="ai-result">
    <header><strong>{translate("ai.result.generated")} · {artifact.title}</strong><span>{translate("ai.result.sandboxHint")}</span><button onClick={onBack}>{translate("ai.result.back")}</button></header>
    <p role="status">{runtime.failures.get(conversationId) ? translate("ai.result.processingFailed", { value1: text(runtime.failures.get(conversationId)) }) : runtime.busy(conversationId) ? translate("ai.result.processing") : accepted ? translate("ai.result.finished") : translate("ai.result.privacy")}</p>
    {status && <p role="status">{status}</p>}
    <div className="ai-result-frame" ref={outlet}/>
  </section>;
}
