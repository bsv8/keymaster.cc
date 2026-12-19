import { useEffect, useMemo, useState } from "react";
import type { ActivityPage } from "@keymaster/contracts";

export function pageNumber(value: string | null) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 1;
}

// 直接访问深页时从最近的已知游标开始。修订后重新定位，避免沿用旧的分页边界。
export function useActivityPage<T>(read: (cursor?: string) => Promise<ActivityPage<T>>, revision: number, number: number, enabled: boolean) {
  const cursors = useMemo(() => new Map<number, string>(), [read, revision]);
  const [result, setResult] = useState<{ read: typeof read; number: number; page?: ActivityPage<T>; failed?: boolean }>();
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    async function load() {
      let index = Math.min(number, cursors.size + 1);
      while (active) {
        const page = await read(cursors.get(index));
        if (!active) return;
        if (page.nextCursor) cursors.set(index + 1, page.nextCursor);
        if (index === number || !page.nextCursor) {
          setResult({ read, number, page: index === number ? page : { items: [] } });
          return;
        }
        index++;
      }
    }
    void load().catch(() => { if (active) setResult({ read, number, failed: true }); });
    return () => { active = false; };
  }, [enabled, read, number, cursors]);
  return result?.read === read && result.number === number ? result : undefined;
}
