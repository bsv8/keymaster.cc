/// <reference types="vite/client" />

/** 由产品入口显式启用，测试构建覆盖为 false。 */
declare const __KEYMASTER_PRODUCT_SERVICES__: boolean;

interface ImportMetaEnv {
  /** 仅 development/dev mode 使用；按钱包 main/test 网络覆盖内置服务。 */
  readonly VITE_KEYMASTER_DEV_SERVICES?: string;
  /** CI 注入的不可变源码构建身份；正式生命周期证据必须使用该值。 */
  readonly VITE_KEYMASTER_BUILD_ID?: string;
  /** 部署注入的 `KEYMASTER_TESTNET` 复制值；非 dev 时决定运行网络，dev 固定测试网。 */
  readonly VITE_KEYMASTER_TESTNET?: string;
}

/** 对应当前生产或测试构建输出的 release.json。 */
declare const __KEYMASTER_RELEASE_ID__: string | undefined;
