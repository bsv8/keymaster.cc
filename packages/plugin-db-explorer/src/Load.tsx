import { useEffect, useState, type ReactNode } from "react";

/**
 * 只读异步加载：迟到结果在卸载/重试后丢弃；失败显示错误与重试入口。
 * `zh` 未传时按中文显示重试标签（既有调用方应显式传入当前语言）。
 */
export function Load<T>({ read, children, zh }: { read: () => Promise<T>; children: (data: T) => ReactNode; zh?: boolean }) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ value: T } | { error: string }>();
  useEffect(() => {
    let live = true;
    // 不清空旧结果：刷新期间保留当前画面（不卸载子树、不丢选中/分页状态），新结果到达后替换。
    read().then(value => { if (live) setResult({ value }); }, error => { if (live) setResult({ error: String(error) }); });
    return () => { live = false; };
  }, [read, attempt]);
  if (!result) return <p role="status">…</p>;
  if ("error" in result) return <div role="alert">
    <p>{result.error}</p>
    <button onClick={() => setAttempt(n => n + 1)}>{zh === false ? "Retry" : "重试"}</button>
  </div>;
  return children(result.value);
}
