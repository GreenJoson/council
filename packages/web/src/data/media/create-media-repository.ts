/**
 * @input  依赖：VITE_COUNCIL_DATA_MODE、VITE_COUNCIL_API_URL、VITE_COUNCIL_PROJECT_PATH
 * @output 导出：createMediaRepository（按当前运行模式返回 MediaRepository 实现）
 * @pos    多模态设置、AI 提示词润色与生图/生视频能力的前端统一数据工厂
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { createDesktopBridge } from "../desktop-bridge";
import { readProjectPathConfig } from "../project-path";
import { DesktopMediaRepository } from "./desktop-media-repository";
import { HttpMediaRepository } from "./http-media-repository";
import type { MediaRepository } from "./media-repository";
import { MockMediaRepository } from "./mock-media-repository";

let mockSingleton: MockMediaRepository | undefined;

export function createMediaRepository(): MediaRepository {
  const mode = import.meta.env.VITE_COUNCIL_DATA_MODE ?? "mock";
  if (mode === "mock") {
    mockSingleton ??= new MockMediaRepository();
    return mockSingleton;
  }
  if (mode === "desktop") {
    return new DesktopMediaRepository({ bridge: createDesktopBridge() });
  }
  if (mode !== "http") {
    throw new Error(`不支持的数据模式：${mode}，仅允许 mock、http 或 desktop`);
  }
  const baseUrl = import.meta.env.VITE_COUNCIL_API_URL?.trim();
  if (!baseUrl) {
    throw new Error("http 模式必须配置 VITE_COUNCIL_API_URL");
  }
  const rawProject = import.meta.env.VITE_COUNCIL_PROJECT_PATH?.trim();
  return new HttpMediaRepository({
    baseUrl,
    ...(rawProject ? { projectPath: readProjectPathConfig(rawProject) } : {}),
  });
}
