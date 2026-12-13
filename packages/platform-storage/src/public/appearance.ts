import { defineApi } from "webloom-framework";

export const THEME_MODES = ["auto", "light", "dark"] as const;
export const ACCENT_IDS = ["orange", "blue", "green", "purple"] as const;
export type Appearance = {
  mode?: typeof THEME_MODES[number];
  accent?: typeof ACCENT_IDS[number];
};

export interface AppearanceSettings {
  /** 尚未创建钱包时没有身份目录，返回 undefined。 */
  read(): Promise<Appearance | undefined>;
  save(patch: Appearance): Promise<void>;
  reset(): Promise<void>;
}

export const APPEARANCE_SETTINGS = defineApi<AppearanceSettings>({
  id: "storage.appearance",
  version: "1",
  methods: {
    read: { allow: ["page"] },
    save: { allow: ["page"] },
    reset: { allow: ["page"] },
  },
});
