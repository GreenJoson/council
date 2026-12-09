/**
 * @input  依赖：React Context
 * @output 导出：RightDockTab、RightDockContextValue、RightDockContext、useRightDock
 * @pos    全局唯一右侧可收缩边栏（内置浏览器 + 议题上下文 + 快捷设置）的跨组件控制契约，
 *         同时提供原生 WebView 弹窗避让计数
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { createContext, useContext } from "react";

export type RightDockTab = "browser" | "context" | "settings";

export interface RightDockBrowserTarget {
  platformId: string;
  url: string;
  navigate?: boolean;
}

export interface RightDockContextValue {
  isOpen: boolean;
  activeTab: RightDockTab;
  openBrowser: (target: RightDockBrowserTarget) => void;
  openContext: () => void;
  openSettings: () => void;
  toggleDock: (preferredTab?: RightDockTab) => void;
  closeDock: () => void;
  /** 打开模态弹窗期间挂起原生子 WebView，避免系统层 WebView 遮挡前端对话框。 */
  suspendEmbeddedBrowser: () => () => void;
}

const noop = () => undefined;

export const RightDockContext = createContext<RightDockContextValue>({
  isOpen: false,
  activeTab: "browser",
  openBrowser: noop,
  openContext: noop,
  openSettings: noop,
  toggleDock: noop,
  closeDock: noop,
  suspendEmbeddedBrowser: () => noop,
});

export function useRightDock(): RightDockContextValue {
  return useContext(RightDockContext);
}
