/**
 * @input  依赖：OrchestrationAdapter 领域类型
 * @output 导出：ParsedMention、parseMention（单目标召唤解析）、ParsedMentions、parseMentions（连写多 @ 及 @all/@bots/@全体 召唤解析）、
 *         toggleMentionInText（与解析器共用分词边界的快捷点名增删）、isAllMentionToken、ActiveMentionQuery、
 *         findActiveMentionQuery（支持中文边界与候选词的实时光标态）、hasMentionAttempt、
 *         LeadingMentionChip、extractLeadingMentionChip / extractLeadingMentionChips
 * @pos    Composer 动态 Agent 召唤语法的唯一解析入口；纯函数，不发起任何请求
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import type { OrchestrationAdapter } from "../types/orchestration";

export interface ParsedMention {
  /** OrchestrationAdapter.id，直接可用于 CreateOrchestrationRunInput.plan[].adapterId */
  adapterId: string;
  /** 去掉命中的 @ 标记后的正文，已 trim；调用方应在为空时视为"没有可执行指令" */
  instruction: string;
}

export interface ActiveMentionQuery {
  /** 触发中的 '@' 字符在原始文本里的绝对下标，用于替换插入 */
  start: number;
  /** '@' 之后、光标之前已经输入的候选过滤词（不含 '@' 本身） */
  query: string;
}

export interface LeadingMentionChip {
  token: string;
  /** 去掉前导召唤标记（含其后一个空白）后剩余的正文，未 trim 结尾，仅 trimStart */
  remainder: string;
}

const ALL_MENTION_TOKENS = new Set(["all", "bots", "全体"]);

export function isAllMentionToken(token: string): boolean {
  return ALL_MENTION_TOKENS.has(token.toLowerCase());
}

/**
 * 命中"行首、空白、中文标点或汉字后的 @token"边界规则：
 * 英文/数字紧接 @（如 foo@bar.com 或代码装饰器）不触发召唤，中文句子如「看下@claude」可直接触发。
 */
const MENTION_PATTERN = /(^|[\s，。！？、；：（）【】《》“”‘’\p{Script=Han}])@([A-Za-z][\w-]*|全体)/u;

const LEADING_MENTION_PATTERN = /^@([A-Za-z][\w-]*|全体)(\s|$)/u;

/** 召唤名来自 AgentDefinition.mentionAlias；旧能力快照回退 actorId。 */
export function getMentionToken(adapter: OrchestrationAdapter): string {
  return adapter.mentionAlias ?? adapter.actorId;
}

/**
 * 逐行标记"该行处于围栏代码块内部"（含起止围栏行本身）；规则与 selectors.ts 的
 * extractMermaidBlocks 保持一致（同字符、闭合长度 >= 起始长度），但这里不关心语言、
 * 也不提取代码块内容，只用于从召唤扫描里排除代码块，防止 ```@claude``` 这类示例代码
 * 被误当成真实召唤。
 */
function computeFenceFlags(lines: readonly string[]): boolean[] {
  const fenceStartPattern = /^ {0,3}(`{3,}|~{3,})/;
  const flags: boolean[] = new Array(lines.length).fill(false);
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLength = 0;

  lines.forEach((line, index) => {
    if (openFenceChar === null) {
      const match = fenceStartPattern.exec(line);
      if (match) {
        const marker = match[1] ?? "";
        openFenceChar = marker.startsWith("~") ? "~" : "`";
        openFenceLength = marker.length;
        flags[index] = true;
      }
      return;
    }
    flags[index] = true;
    const closePattern = new RegExp(`^ {0,3}(?:\\${openFenceChar}){${String(openFenceLength)},}\\s*$`);
    if (closePattern.test(line)) {
      openFenceChar = null;
      openFenceLength = 0;
    }
  });

  return flags;
}

interface MentionMatch {
  lines: string[];
  lineIndex: number;
  prefix: string;
  token: string;
  atIndex: number;
  matchEnd: number;
}

/**
 * 找到文本里第一个"围栏外、边界合法"的 @token，不做 adapter 解析。
 * 多个 @ 只认这一个——找到即返回，不继续往后找"是否有另一个能解析成功的"。
 */
function findFirstMentionMatch(text: string): MentionMatch | null {
  const lines = text.split(/\r\n|\r|\n/);
  const fenceFlags = computeFenceFlags(lines);

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    if (fenceFlags[lineIndex]) {
      continue;
    }
    const line = lines[lineIndex] ?? "";
    const match = MENTION_PATTERN.exec(line);
    if (!match) {
      continue;
    }
    const prefix = match[1] ?? "";
    const token = match[2] ?? "";
    const atIndex = match.index + prefix.length;
    const matchEnd = atIndex + 1 + token.length;
    return { lines, lineIndex, prefix, token, atIndex, matchEnd };
  }
  return null;
}

function stripMatchedRange(
  lines: readonly string[],
  lineIndex: number,
  prefix: string,
  atIndex: number,
  matchEnd: number,
): string {
  const line = lines[lineIndex] ?? "";
  const consumeTrailingSpace =
    (atIndex === 0 || /\s/u.test(prefix)) && line[matchEnd] === " ";
  const sliceEnd = consumeTrailingSpace ? matchEnd + 1 : matchEnd;
  const nextLines = [...lines];
  nextLines[lineIndex] = line.slice(0, atIndex) + line.slice(sliceEnd);
  return nextLines.join("\n").trim();
}

export function parseMention(
  text: string,
  adapters: readonly OrchestrationAdapter[],
): ParsedMention | null {
  const found = findFirstMentionMatch(text);
  if (!found) {
    return null;
  }
  const lowerToken = found.token.toLowerCase();
  const adapter = adapters.find((candidate) => getMentionToken(candidate).toLowerCase() === lowerToken);
  if (!adapter) {
    return null;
  }
  const instruction = stripMatchedRange(
    found.lines,
    found.lineIndex,
    found.prefix,
    found.atIndex,
    found.matchEnd,
  );
  if (!instruction) {
    return null;
  }
  return { adapterId: adapter.id, instruction };
}

export interface ParsedMentions {
  /** 去重后的 OrchestrationAdapter.id，按书写顺序依次回答 */
  adapterIds: string[];
  /** 去掉全部命中的 @ 标记后的正文，已 trim */
  instruction: string;
}

/** 第一个召唤之后紧跟的下一个召唤：中间只允许空白或「、，, & 和」这类连接符。 */
const FOLLOWING_MENTION_PATTERN = /^(?:\s|[、，,&]|和)+@([A-Za-z][\w-]*|全体)/u;

/**
 * 解析连写的多个召唤或 @all/@bots/@全体。
 * - @all / @bots / @全体 展开为全部可用 Bot（若当前尚无 available 则回退全部已注册 Bot 以便上层提示原因）。
 * - 连写多个 @alias 时按书写顺序去重排列，依次回答。
 */
export function parseMentions(
  text: string,
  adapters: readonly OrchestrationAdapter[],
): ParsedMentions | null {
  const found = findFirstMentionMatch(text);
  if (!found) {
    return null;
  }
  const resolveToken = (token: string): readonly OrchestrationAdapter[] => {
    if (isAllMentionToken(token)) {
      const available = adapters.filter((candidate) => candidate.available);
      return available.length > 0 ? available : adapters;
    }
    const matched = adapters.find(
      (candidate) => getMentionToken(candidate).toLowerCase() === token.toLowerCase(),
    );
    return matched ? [matched] : [];
  };
  const firstTargets = resolveToken(found.token);
  if (firstTargets.length === 0) {
    return null;
  }
  const line = found.lines[found.lineIndex] ?? "";
  const adapterIds: string[] = [];
  for (const target of firstTargets) {
    if (!adapterIds.includes(target.id)) {
      adapterIds.push(target.id);
    }
  }
  let matchEnd = found.matchEnd;
  for (;;) {
    const next = FOLLOWING_MENTION_PATTERN.exec(line.slice(matchEnd));
    const targets = next ? resolveToken(next[1] ?? "") : [];
    if (!next || targets.length === 0) {
      break;
    }
    for (const target of targets) {
      if (!adapterIds.includes(target.id)) {
        adapterIds.push(target.id);
      }
    }
    matchEnd += next[0].length;
  }
  const instruction = stripMatchedRange(
    found.lines,
    found.lineIndex,
    found.prefix,
    found.atIndex,
    matchEnd,
  );
  if (!instruction) {
    return null;
  }
  return { adapterIds, instruction };
}

/**
 * 在草稿中切换指定 Bot 的 @ 点名，严格复用 findFirstMentionMatch 与 FOLLOWING_MENTION_PATTERN，
 * 保证行首、空白、中文或全角标点后的内联 @（如「看下@claude 怎么改」）增删后与 parseMentions 完全一致。
 */
export function toggleMentionInText(
  text: string,
  targetAdapter: OrchestrationAdapter,
  adapters: readonly OrchestrationAdapter[],
): string {
  const targetToken = getMentionToken(targetAdapter);
  const found = findFirstMentionMatch(text);
  const resolveToken = (token: string): readonly OrchestrationAdapter[] => {
    if (isAllMentionToken(token)) {
      const available = adapters.filter((candidate) => candidate.available);
      return available.length > 0 ? available : adapters;
    }
    const matched = adapters.find(
      (candidate) => getMentionToken(candidate).toLowerCase() === token.toLowerCase(),
    );
    return matched ? [matched] : [];
  };
  const firstTargets = found ? resolveToken(found.token) : [];
  if (!found || firstTargets.length === 0) {
    return text ? `@${targetToken} ${text}` : `@${targetToken} `;
  }

  const line = found.lines[found.lineIndex] ?? "";
  const currentIds: string[] = [];
  for (const item of firstTargets) {
    if (!currentIds.includes(item.id)) {
      currentIds.push(item.id);
    }
  }
  let matchEnd = found.matchEnd;
  for (;;) {
    const next = FOLLOWING_MENTION_PATTERN.exec(line.slice(matchEnd));
    const targets = next ? resolveToken(next[1] ?? "") : [];
    if (!next || targets.length === 0) {
      break;
    }
    for (const item of targets) {
      if (!currentIds.includes(item.id)) {
        currentIds.push(item.id);
      }
    }
    matchEnd += next[0].length;
  }

  const nextIds = currentIds.includes(targetAdapter.id)
    ? currentIds.filter((id) => id !== targetAdapter.id)
    : [...currentIds, targetAdapter.id];

  if (nextIds.length === 0) {
    const consumeTrailingSpace =
      (found.atIndex === 0 || /\s/u.test(found.prefix)) && line[matchEnd] === " ";
    const sliceEnd = consumeTrailingSpace ? matchEnd + 1 : matchEnd;
    const nextLines = [...found.lines];
    nextLines[found.lineIndex] = line.slice(0, found.atIndex) + line.slice(sliceEnd);
    const joined = nextLines.join("\n");
    return joined.trim() ? joined : "";
  }

  const nextChain = nextIds
    .map((id) => {
      const adapter = adapters.find((candidate) => candidate.id === id);
      return `@${adapter ? getMentionToken(adapter) : targetToken}`;
    })
    .join(" ");
  const afterChar = line[matchEnd];
  const needsSpaceAfter = afterChar === undefined || !/\s/u.test(afterChar);
  const nextLines = [...found.lines];
  nextLines[found.lineIndex] =
    line.slice(0, found.atIndex)
    + nextChain
    + (needsSpaceAfter ? " " : "")
    + line.slice(matchEnd);
  return nextLines.join("\n");
}

/**
 * 不依赖 adapters 解析、只探测"文本里是否存在一个语法上合法的召唤标记"。
 * 供 Composer 在编排离线（此时 adapters 只剩占位条目，parseMention 必然解析失败）
 * 场景下区分"用户压根没打算召唤"和"打算召唤但当前系统不可用"，从而给出诚实提示
 * 而不是把 @claude 悄悄当成普通文本发布出去。
 */
export function hasMentionAttempt(text: string): boolean {
  return findFirstMentionMatch(text) !== null;
}

/**
 * 定位光标所在处"正在输入中的" @ 候选：从光标向前找最近一个合法边界的 @，
 * 且 @ 与光标之间不能有空白（否则视为已经输入完毕，不再是"输入中"状态，
 * 与主流聊天工具的 @ 自动补全关闭时机一致）。用于 Composer 弹出/过滤候选列表。
 */
export function findActiveMentionQuery(content: string, cursorIndex: number): ActiveMentionQuery | null {
  const upToCursor = content.slice(0, Math.max(0, Math.min(cursorIndex, content.length)));
  const activePattern = /(?:^|[\s，。！？、；：（）【】《》“”‘’\p{Script=Han}])@([^\s@]*)$/u;
  const match = activePattern.exec(upToCursor);
  if (!match) {
    return null;
  }
  const query = match[1] ?? "";
  const start = match.index + match[0].length - query.length - 1;
  return { start, query };
}

/**
 * 消息流展示专用：只认正文最开头的合法召唤标识（大小写不敏感），用于 MessageCard
 * 把它渲染成召唤芯片、正文其余部分照常交给 MarkdownContent。故意只认绝对开头这一种
 * 位置（比 parseMention 更严格）：消息中间提到 "...@claude 的方案..." 属于正常讨论文本，
 * 不该被当成召唤强行抠出来做成芯片。历史展示不依赖当前 adapters 列表，因此删除
 * Agent 后旧消息的 @alias 仍保持原貌；未来新增供应商也不需要修改硬编码白名单。
 */
export function extractLeadingMentionChip(content: string): LeadingMentionChip | null {
  const match = LEADING_MENTION_PATTERN.exec(content);
  if (!match) {
    return null;
  }
  const token = (match[1] ?? "").toLowerCase();
  return {
    token,
    remainder: content.slice(match[0].length).trimStart(),
  };
}

export interface LeadingMentionChips {
  /** 按出现顺序、已小写；同一 token 只出现一次 */
  tokens: string[];
  /** 去掉全部前导召唤标记后剩余的正文，仅 trimStart */
  remainder: string;
}

const FOLLOWING_LEADING_MENTION_PATTERN = /^(?:\s|[、，,&]|和)*@([A-Za-z][\w-]*|全体)(\s|$)/u;

/**
 * extractLeadingMentionChip 的多召唤版本：正文开头连写的「@claude @codex …」全部抠成芯片。
 * 只吸收紧跟在开头召唤之后、由空白或「、，, & 和」相连的 @token，正文中段的 @ 照旧保留。
 */
export function extractLeadingMentionChips(content: string): LeadingMentionChips | null {
  const first = extractLeadingMentionChip(content);
  if (!first) {
    return null;
  }
  const tokens = [first.token];
  let remainder = first.remainder;
  for (;;) {
    const next = FOLLOWING_LEADING_MENTION_PATTERN.exec(remainder);
    if (!next) {
      break;
    }
    const token = (next[1] ?? "").toLowerCase();
    if (!tokens.includes(token)) {
      tokens.push(token);
    }
    remainder = remainder.slice(next[0].length).trimStart();
  }
  return { tokens, remainder };
}
