// Coordinator 唯一卖方运行单元使用的本地可售文件内存索引。
//
// 只保存共享系统仓已提交完整文件的 Seed Hash 集合，不保存价格、名称、
// 大小或内容字节。系统仓是文件真值，索引可丢弃、可重建。普通请求只做
// 一次内存查询；未命中不查库、不刷新索引。增量维护只发生在文件仓事务
// 成功提交后，构建期间的变更排队串行处理，旧世代迟到结果直接丢弃。
import type { MsFileVolume, MsFileVolumeChange } from "@keymaster/contracts";

/** 索引构建的 Hash 分页大小。 */
export const BITFS_SEED_INDEX_PAGE_SIZE = 500;

export class BitfsSeedIndex {
  private readonly hashes = new Set<string>();
  private generation = 0;
  private tail: Promise<void> = Promise.resolve();
  private hits = 0;
  private misses = 0;

  constructor(private readonly deps: {
    /** 共享系统仓句柄（单仓）。 */
    volume(): Promise<MsFileVolume>;
    /**
     * 可选：经 public_msfile_available_v1 视图分页拉取可售 Hash（BitFS 域语句）。
     * 提供时构建只读视图，不再经卷的已提交集合；未提供回退卷分页（兼容旧装配）。
     */
    listAvailableHashes?(input: { cursor?: string; limit: number; signal?: AbortSignal }): Promise<{ seedHashHexes: string[]; nextCursor?: string }>;
  }) {}

  /** 当前索引 generation；每次 clear/build 都推进。 */
  currentGeneration(): number { return this.generation; }
  /** 内存查询计数（仅诊断）；未命中不得伴随任何仓访问。 */
  stats(): { hits: number; misses: number } { return { hits: this.hits, misses: this.misses }; }
  /** 当前条目数量。 */
  size(): number { return this.hashes.size; }
  /** 一次内存集合查询；未命中不触发仓访问或索引刷新。 */
  has(seedHashHex: string): boolean {
    const hit = this.hashes.has(seedHashHex);
    if (hit) this.hits += 1; else this.misses += 1;
    return hit;
  }
  /** 撤销全部映射并推进 generation；迟到维护结果不得写入。 */
  clear(): void {
    this.generation += 1;
    this.hashes.clear();
  }

  /**
   * 分页扫描系统仓已提交 Hash 构建（不读取内容字节）。
   * 构建期间到达的变更按提交顺序排在本任务之后由 applyChange 串行处理，不丢失。
   */
  build(signal?: AbortSignal): Promise<number> {
    return this.enqueue(async () => {
      const generation = ++this.generation;
      this.hashes.clear();
      let cursor: string | undefined;
      do {
        if (signal?.aborted) throw new DOMException("Seed 索引已取消", "AbortError");
        const page = this.deps.listAvailableHashes
          ? await this.deps.listAvailableHashes({
              limit: BITFS_SEED_INDEX_PAGE_SIZE,
              ...(cursor === undefined ? {} : { cursor }),
              ...(signal === undefined ? {} : { signal }),
            })
          : await (await this.deps.volume()).listCommittedSeedHashes({
              limit: BITFS_SEED_INDEX_PAGE_SIZE,
              ...(cursor === undefined ? {} : { cursor }),
              ...(signal === undefined ? {} : { signal }),
            });
        if (generation !== this.generation) return generation;
        for (const hash of page.seedHashHexes) this.hashes.add(hash);
        cursor = page.nextCursor;
      } while (cursor !== undefined && generation === this.generation);
      return generation;
    });
  }

  /**
   * 文件仓事务成功提交后的增量维护入口。失败只记录日志由维护任务尾链吸收，
   * 不回滚已提交文件；旧 generation 的迟到结果直接丢弃。
   */
  applyChange(change: MsFileVolumeChange): Promise<void> {
    const generation = this.generation;
    return this.enqueue(async () => {
      if (generation !== this.generation) return;
      for (const hash of change.addedSeedHashes) this.hashes.add(hash);
      for (const hash of change.unreferencedSeedHashes) this.hashes.delete(hash);
    });
  }

  /**
   * 维护路径定向对账单个 Hash（只允许显式维护调用，禁止购买广播触发）：
   * 按系统仓当前提交状态修正集合，避免重放过时的增删操作。
   */
  reconcile(seedHashHex: string): Promise<void> {
    const generation = this.generation;
    return this.enqueue(async () => {
      if (generation !== this.generation) return;
      const volume = await this.deps.volume();
      if (await volume.statSeed(seedHashHex)) this.hashes.add(seedHashHex);
      else this.hashes.delete(seedHashHex);
    });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task);
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }
}
