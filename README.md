# Keymaster

Keymaster 是本地优先的 BSV 浏览器钱包。它提供钱包身份、普通 BSV 余额与转账、签名、加密、消息、文件及外部 App 授权能力。v1 不提供资产/Token/收藏品聚合，assets、collectibles、STAS 业务插件已移除；不因此清除已有钱包数据。

钱包数据保存在当前浏览器、当前站点的本地 IndexedDB 中。同一浏览器配置和站点保存一把钱包 Key；首次使用可创建或导入，日常使用通过密码解锁。

## 已知操作签名

已授权会话内的身份/意图、Channel 与已验证 BitFS 非资金操作签名自动静默执行；首次注册和旧 manual 操作渠道恢复均不再逐次询问。锁定、会话撤销、网络/正文/类型校验仍生效。渠道设置显示已知操作为固定自动策略，旧 origin 身份自动批准开关不再控制此行为；通用 digest 不因此获得自动授权。登录、改额度、配对/PIN、导出/迁移及花费签名不属于此静默策略。

硬件操作静默需要匹配的 VLP/Rockey 实现；宿主原生模拟测试不等于实体设备验收。

## 资金与协议签名

普通转账及 MSFile、Forum 等业务的 P2PKH 协议签名由 Worker 的持久 UTXO manager 管理；网页只保留受限调用接口，不在本地重新选币或签名。专款准备先只读规划，签名前重新原子占用；冲突则拒绝，不回退旧选币器。已成功交易的自有 P2PKH 输出可立即再用，余额快照暂缺不会删除已核实找零。余额只通过 `balance.broadcast` 读取/订阅当前绑定钱包的单份可用投影；网络由初始化的钱包身份确定，普通转账不再通过资产 Offer 选择网络。

内部费用池仅钱包出资入池时按实际花费（含手续费）审核；退款预签、池内付款、关池和仲裁补签不重复资金审批、提示或声音，仍校验池身份与协议约束。新增钱包资金不属于该豁免；Connect v1 不开放费用池签名。

## 使用

打开交付方提供的 Keymaster 地址，按初始化向导创建或导入钱包。已初始化的钱包启动后进入锁定状态，输入钱包密码解锁。

[钱包使用说明](docs/使用说明.md) · [安装与部署](docs/安装与部署.md)

## 项目结构

主应用入口位于根目录 `src/`，静态文件位于 `public/`，运行时与功能插件位于 `packages/`。根目录统一管理应用依赖、版本和开发构建命令。

边测和集成测试由同级 `BSV8_Engineering` 仓库维护，测试专用页面钩子、夹具和构建配置也位于该仓库。

下载调度器与 UTXO manager 是独立组件；钱包精确使用已发布的 `keymaster-trade-scheduler@0.1.0` 与 `keymaster-utxo-manager@0.1.0`，不保留内部核心副本。唯一 TypeScript 源码分别位于相邻的 `keymaster.cc-download-scheduler/src/` 与 `keymaster.cc-utxo-manager/typescript/src/`；CLI 使用对应独立仓发布的 Go module，产品构建不依赖相邻组件源码。

## 自行部署

钱包的免费广播网关使用 SSP V1（`/ssp/1.0.0`），精确依赖已发布的 `sat-subscription-protocol@0.4.1`，不使用相邻源码 link 或本地构建。网关、钱包和 CLI 要使用同一份无费用报文定义，旧费用布局会被拒绝。


使用 Node.js 22 和 pnpm 11.5.1，在项目目录执行：

```bash
pnpm install --frozen-lockfile
pnpm build
```

应用静态产物位于 `dist/`。将它部署到支持单页应用路由的 HTTPS 站点，保留随产物提供的响应头和路由配置。完整步骤见[安装与部署](docs/安装与部署.md)。

## 许可证

见 [LICENSE](LICENSE)。

### 仲裁服务缺省配置

产品在钱包解锁后按钱包记录的 BSV 网络配置固定仲裁服务：`main` 使用 `wss://arbitration.bsv8.com/`，`test` 使用 `wss://arbitration-test.bsv8.com/`。新建、导入和重新解锁已有私钥共用这一路径。WIF 的网络由导入解析识别，hex 私钥使用用户选择的网络。

MSFile 设置页显示不可修改、不可删除的服务身份和完整连接地址；卖方还可以增加接受的仲裁公钥。保存设置不能移除固定仲裁方。当前两环境共用公钥与 PeerID，连接地址必须按网络选择。

开发服务器（Vite mode `development`/`dev`）可通过 `.env.development.local` 或进程环境注入 `VITE_KEYMASTER_DEV_ARBITRATION_SERVICES`（JSON 数组 `{name?, publicKeyHex, address}`，替换完整仲裁目录）与 `VITE_KEYMASTER_DEV_SAT_SUPPLIER`（JSON 对象 `{name?, publicKeyHex, multiaddrs}`，替换默认 SatSubscription 网关）。未设置的服务仍使用钱包网络内置值；`[]` 表示无可信仲裁。dev 不改变钱包链网络，生产 mode 不使用临时覆盖；修改后重载并正常解锁。仲裁费率运行时向认证服务查询，不写死在 env。完整默认值见 `../BSV8_Engineering/docs/keymaster.cc/服务缺省与开发覆盖.md`。

底层 MSFile service 默认没有仲裁服务；测试通过 `arbitrationServices` 显式注入本地服务运行时的公钥和地址，外置 E2E 构建关闭产品内置服务（显式 dev 环境变量仍可注入，未注入时不回退公网）。卖方在线交付后超过付款等待时间（缺省 60 秒，可在设置中调整）会自动申请仲裁并提交结算交易。买方从 MSFile 设置页“仲裁与文件取回”手动取回已授权内容。锁定/退出后不补跑计时，重新登录只显示状态和操作按钮；失败操作由用户手动继续。节点接受交易与区块确认分开展示。取回成功不等于费用池已结算：链上花费尚未查明时保留专款保护，用户通过“检查结算状态”继续核验，已取回文件仍可使用。

当前精确依赖已发布的 `bitfs-protocol@0.5.1` 与 `bitcoin-libp2p@0.3.2`，历史交付证据的仲裁/补签、精确托管计费检查、买方本地付款状态和诊断能力由正式包提供，不使用旧 SDK 补丁或相邻源码替代。请使用 `pnpm install --frozen-lockfile` 安装；BitFS wire 版本仍为 1。

MSFile 单个 Seed/Block 的缺省购买价格上限按钱包网络选择：test 为 20/30 聪，main 为 200/300 聪。用户可修改或选择不限额；已有配置优先。设置页“恢复缺省值”会保存当前网络的两个缺省金额，配置由钱包网络身份隔离。
