import { definePort } from "webloom-framework";
import type * as C from "@keymaster/contracts";

export const resourcePorts = {
  home: definePort<number>("page.home", "首页布局修订号"),
  navigation: definePort<C.BusinessDomain[]>("page.navigation", "导航业务域"),
  breadcrumbs: definePort<C.BreadcrumbItem[]>("page.breadcrumbs", "当前路径面包屑"),
  notices: definePort<C.NoticeRecord[]>("page.notices", "页面通知"),
} as const;
