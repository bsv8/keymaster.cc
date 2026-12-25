// 仅持有本次钱包运行中、尚未交给提交端的预览。断开连接后仍能重试本地释放。
export class PaymentPreviews {
  private readonly active = new Map<string, Set<(retry: boolean) => Promise<void>>>();

  track(app: string, preparing: Promise<{ previewId?: string }>, cancel: (id: string) => Promise<boolean>) {
    const entries = this.active.get(app) ?? new Set();
    this.active.set(app, entries);
    let pending: Promise<void> | undefined;
    let failed = false;
    const forget = () => {
      entries.delete(release);
      if (!entries.size && this.active.get(app) === entries) this.active.delete(app);
    };
    const release = (retry = false): Promise<void> => {
      if (pending && !(retry && failed)) return pending;
      failed = false;
      pending = preparing.then(async preview => {
        if (!preview.previewId || !await cancel(preview.previewId)) throw new Error("preview_release_failed");
      }, () => { /* prepare 未返回预览时由准备端清理 */ }).then(forget, error => {
        failed = true;
        throw error;
      });
      return pending;
    };
    entries.add(release);
    return {
      release,
      submit() {
        if (pending) throw new Error("Transfer preview cancelled");
        forget();
      },
    };
  }

  async releaseApp(app: string): Promise<void> {
    const results = await Promise.allSettled([...this.active.get(app) ?? []].map(release => release(true)));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
}
