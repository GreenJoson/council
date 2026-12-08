/**
 * @input  依赖：GeneratedCardSlide、card-studio-themes（画幅、12 套视觉风格、6 种封面版式）与可选项目图片列表
 * @output 导出：renderSlideToCanvas、loadHtmlImage、canvasToPngBlob 及主题类型重导出
 * @pos    纯前端 Canvas 2D 高清小红书/图文卡片渲染引擎（支持女生手帐贴纸、游戏安利海报、APP 新品发布、大数字爆款、图格杂志、刊头社论）
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import type { GeneratedCardSlide } from "../../data/publish";
import {
  CARD_ASPECTS,
  CARD_THEMES,
  type CardAspectId,
  type CardThemeId,
  type CardThemeSpec,
  type CoverLayoutId,
} from "./card-studio-themes";

export * from "./card-studio-themes";

const SANS_FONT = '"PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, sans-serif';
const SERIF_FONT = '"Songti SC", "STSong", "Noto Serif CJK SC", Georgia, serif';

function drawRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const paragraphs = text.replace(/\r/g, "").split("\n");
  const lines: string[] = [];

  for (const para of paragraphs) {
    if (!para.trim()) {
      lines.push("");
      continue;
    }
    let current = "";
    for (const ch of para) {
      const candidate = current + ch;
      if (ctx.measureText(candidate).width > maxWidth && current.length > 0) {
        lines.push(current);
        current = ch;
        if (lines.length >= maxLines) break;
      } else {
        current = candidate;
      }
    }
    if (current && lines.length < maxLines) {
      lines.push(current);
    }
    if (lines.length >= maxLines) break;
  }

  if (lines.length === maxLines) {
    const last = lines[maxLines - 1] ?? "";
    if (ctx.measureText(last).width > maxWidth - 12 && last.length > 2) {
      lines[maxLines - 1] = `${last.slice(0, -1)}…`;
    }
  }
  return lines;
}

function drawImageCover(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  ctx.save();
  drawRoundRect(ctx, x, y, w, h, radius);
  ctx.clip();
  const imgRatio = img.naturalWidth / Math.max(1, img.naturalHeight);
  const boxRatio = w / Math.max(1, h);
  let dw = w;
  let dh = h;
  let dx = x;
  let dy = y;
  if (imgRatio > boxRatio) {
    dw = h * imgRatio;
    dx = x - (dw - w) / 2;
  } else {
    dh = w / imgRatio;
    dy = y - (dh - h) / 2;
  }
  ctx.drawImage(img, dx, dy, dw, dh);
  ctx.restore();
}

function drawSparkle(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  color: string,
): void {
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx, cy - size);
  ctx.quadraticCurveTo(cx + size * 0.16, cy - size * 0.16, cx + size, cy);
  ctx.quadraticCurveTo(cx + size * 0.16, cy + size * 0.16, cx, cy + size);
  ctx.quadraticCurveTo(cx - size * 0.16, cy + size * 0.16, cx - size, cy);
  ctx.quadraticCurveTo(cx - size * 0.16, cy - size * 0.16, cx, cy - size);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawHeart(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  color: string,
): void {
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx, cy + size * 0.35);
  ctx.bezierCurveTo(cx - size, cy - size * 0.35, cx - size * 0.55, cy - size, cx, cy - size * 0.35);
  ctx.bezierCurveTo(cx + size * 0.55, cy - size, cx + size, cy - size * 0.35, cx, cy + size * 0.35);
  ctx.fill();
  ctx.restore();
}

function drawBackground(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  theme: CardThemeSpec,
): void {
  const grad = ctx.createLinearGradient(0, 0, width, height);
  grad.addColorStop(0, theme.bg);
  grad.addColorStop(1, theme.bgSecondary);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  if (theme.pattern === "aurora") {
    const blobs = [
      { x: width * 0.16, y: height * 0.14, r: width * 0.48, color: "rgba(167, 139, 250, 0.34)" },
      { x: width * 0.86, y: height * 0.26, r: width * 0.44, color: "rgba(56, 189, 248, 0.28)" },
      { x: width * 0.72, y: height * 0.88, r: width * 0.48, color: "rgba(244, 114, 182, 0.26)" },
    ];
    for (const b of blobs) {
      const rg = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, b.r);
      rg.addColorStop(0, b.color);
      rg.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = rg;
      ctx.fillRect(0, 0, width, height);
    }
  } else if (theme.pattern === "sparkles") {
    // 奶油少女柔粉光晕 + 可爱四角星/爱心贴纸点缀
    const glows = [
      { x: width * 0.15, y: height * 0.12, r: width * 0.42, c: "rgba(251, 113, 133, 0.22)" },
      { x: width * 0.88, y: height * 0.85, r: width * 0.45, c: "rgba(251, 191, 36, 0.22)" },
    ];
    for (const g of glows) {
      const rg = ctx.createRadialGradient(g.x, g.y, 0, g.x, g.y, g.r);
      rg.addColorStop(0, g.c);
      rg.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = rg;
      ctx.fillRect(0, 0, width, height);
    }
    drawSparkle(ctx, width * 0.91, height * 0.08, 22, "rgba(244, 63, 94, 0.45)");
    drawSparkle(ctx, width * 0.08, height * 0.92, 18, "rgba(251, 146, 60, 0.50)");
    drawHeart(ctx, width * 0.07, height * 0.09, 16, "rgba(244, 63, 94, 0.35)");
  } else if (theme.pattern === "dots") {
    ctx.fillStyle = theme.isDark ? "rgba(255,255,255,0.06)" : "rgba(234, 88, 12, 0.08)";
    const step = 42;
    for (let y = 24; y < height; y += step) {
      for (let x = 24; x < width; x += step) {
        ctx.beginPath();
        ctx.arc(x, y, 3, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else if (theme.pattern === "grid") {
    ctx.strokeStyle = theme.isDark ? "rgba(129, 140, 248, 0.10)" : "rgba(77, 124, 15, 0.08)";
    ctx.lineWidth = 1.5;
    const step = 48;
    for (let x = 0; x < width; x += step) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
    for (let y = 0; y < height; y += step) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }
    if (theme.isDark) {
      const rg = ctx.createRadialGradient(width * 0.82, height * 0.14, 0, width * 0.82, height * 0.14, width * 0.58);
      rg.addColorStop(0, "rgba(56, 189, 248, 0.28)");
      rg.addColorStop(1, "rgba(9, 15, 31, 0)");
      ctx.fillStyle = rg;
      ctx.fillRect(0, 0, width, height);
    }
  } else if (theme.pattern === "cyber") {
    const rg1 = ctx.createRadialGradient(width * 0.15, height * 0.12, 0, width * 0.15, height * 0.12, width * 0.55);
    rg1.addColorStop(0, "rgba(244, 63, 94, 0.32)");
    rg1.addColorStop(1, "rgba(14, 8, 32, 0)");
    ctx.fillStyle = rg1;
    ctx.fillRect(0, 0, width, height);
    const rg2 = ctx.createRadialGradient(width * 0.88, height * 0.82, 0, width * 0.88, height * 0.82, width * 0.55);
    rg2.addColorStop(0, "rgba(56, 189, 248, 0.30)");
    rg2.addColorStop(1, "rgba(14, 8, 32, 0)");
    ctx.fillStyle = rg2;
    ctx.fillRect(0, 0, width, height);
  } else if (theme.pattern === "glow") {
    const rg = ctx.createRadialGradient(width * 0.82, height * 0.16, 0, width * 0.82, height * 0.16, width * 0.65);
    rg.addColorStop(0, theme.isDark ? "rgba(245, 158, 11, 0.24)" : "rgba(37, 99, 235, 0.18)");
    rg.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = rg;
    ctx.fillRect(0, 0, width, height);
  }
}

function drawInnerCardShell(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  theme: CardThemeSpec,
): { padX: number; padY: number; innerW: number; innerH: number } {
  const outer = Math.round(Math.min(width, height) * 0.052);
  const x = outer;
  const y = outer;
  const w = width - outer * 2;
  const h = height - outer * 2;

  ctx.save();
  ctx.shadowColor = theme.isDark ? "rgba(0,0,0,0.45)" : "rgba(15,23,42,0.09)";
  ctx.shadowBlur = 42;
  ctx.shadowOffsetY = 16;
  drawRoundRect(ctx, x, y, w, h, theme.category === "cute" ? 44 : 34);
  ctx.fillStyle = theme.cardBg;
  ctx.fill();
  ctx.restore();

  drawRoundRect(ctx, x, y, w, h, theme.category === "cute" ? 44 : 34);
  ctx.strokeStyle = theme.border;
  ctx.lineWidth = theme.category === "cute" ? 3 : 2;
  ctx.stroke();

  if (theme.pattern === "paper") {
    ctx.save();
    ctx.setLineDash([12, 12]);
    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x + 48, y + h - 118);
    ctx.lineTo(x + w - 48, y + h - 118);
    ctx.stroke();
    ctx.restore();
  }

  return {
    padX: x + Math.round(w * 0.072),
    padY: y + Math.round(h * 0.062),
    innerW: Math.round(w * 0.856),
    innerH: Math.round(h * 0.876),
  };
}

function drawHeaderFooter(
  ctx: CanvasRenderingContext2D,
  slide: GeneratedCardSlide,
  slideIndex: number,
  totalSlides: number,
  brandName: string,
  theme: CardThemeSpec,
  box: { padX: number; padY: number; innerW: number; innerH: number },
): { contentTop: number; contentBottom: number } {
  const { padX, padY, innerW, innerH } = box;
  const headerY = padY + 12;

  ctx.save();
  ctx.fillStyle = theme.accentSoft;
  ctx.font = `700 28px ${SANS_FONT}`;
  const kickerText = (slide.kicker || brandName || "精选笔记").slice(0, 26);
  const pillW = Math.min(innerW * 0.72, ctx.measureText(kickerText).width + 46);
  drawRoundRect(ctx, padX, headerY - 28, pillW, 52, 26);
  ctx.fill();

  ctx.fillStyle = theme.accent;
  ctx.textBaseline = "middle";
  ctx.fillText(kickerText, padX + 23, headerY - 1, pillW - 46);

  const pageLabel = `${String(slideIndex + 1).padStart(2, "0")} / ${String(totalSlides).padStart(2, "0")}`;
  ctx.font = `600 26px ${SANS_FONT}`;
  ctx.fillStyle = theme.muted;
  ctx.textAlign = "right";
  ctx.fillText(pageLabel, padX + innerW, headerY - 1);
  ctx.textAlign = "left";
  ctx.restore();

  const footerY = padY + innerH - 18;
  ctx.save();
  if (theme.pattern !== "paper") {
    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(padX, footerY - 46);
    ctx.lineTo(padX + innerW, footerY - 46);
    ctx.stroke();
  }
  ctx.font = `600 26px ${SANS_FONT}`;
  ctx.fillStyle = theme.muted;
  ctx.textBaseline = "middle";
  ctx.fillText(slide.footer || brandName, padX, footerY - 8, innerW * 0.72);

  ctx.fillStyle = theme.accent;
  ctx.textAlign = "right";
  ctx.fillText(slideIndex === 0 ? "向左滑看更多 →" : brandName, padX + innerW, footerY - 8, innerW * 0.35);
  ctx.textAlign = "left";
  ctx.restore();

  return {
    contentTop: headerY + 56,
    contentBottom: footerY - 76,
  };
}

function drawPillRow(
  ctx: CanvasRenderingContext2D,
  pills: readonly string[],
  x: number,
  y: number,
  maxWidth: number,
  theme: CardThemeSpec,
  inverted?: boolean,
): void {
  if (!pills.length) return;
  let cx = x;
  ctx.save();
  ctx.font = `600 27px ${SANS_FONT}`;
  ctx.textBaseline = "middle";
  for (const item of pills.slice(0, 4)) {
    const label = `# ${item.slice(0, 12)}`;
    const w = ctx.measureText(label).width + 38;
    if (cx + w > x + maxWidth) break;
    drawRoundRect(ctx, cx, y - 24, w, 48, 24);
    ctx.fillStyle = inverted ? "rgba(255,255,255,0.20)" : theme.accentSoft;
    ctx.fill();
    ctx.fillStyle = inverted ? "#ffffff" : theme.accent;
    ctx.fillText(label, cx + 19, y);
    cx += w + 16;
  }
  ctx.restore();
}

function renderCoverSlide(
  ctx: CanvasRenderingContext2D,
  slide: GeneratedCardSlide,
  theme: CardThemeSpec,
  coverLayout: CoverLayoutId,
  images: readonly HTMLImageElement[],
  box: { padX: number; padY: number; innerW: number; innerH: number },
  contentTop: number,
  contentBottom: number,
): void {
  const { padX, innerW } = box;
  const availH = contentBottom - contentTop;
  const headingFont = theme.id === "paper" || theme.id === "magazine" ? SERIF_FONT : SANS_FONT;

  // —— 1. 少女手帐贴纸（小红书女生爆款：胶带拍立得相框 + 软萌贴纸 + 甜美大字） ——
  if (coverLayout === "cute-sticker") {
    let cursorY = contentTop + 14;
    // 软萌大标题 + 高亮荧光底条
    ctx.save();
    ctx.font = `800 72px ${SANS_FONT}`;
    ctx.textBaseline = "top";
    const titleLines = wrapTextLines(ctx, slide.title, innerW - 36, 2);
    for (let i = 0; i < titleLines.length; i++) {
      const line = titleLines[i]!;
      const tw = ctx.measureText(line).width;
      // 柔和荧光笔下划线装饰
      drawRoundRect(ctx, padX - 6, cursorY + 48, Math.min(innerW, tw + 20), 26, 13);
      ctx.fillStyle = theme.accentSoft;
      ctx.fill();
      ctx.fillStyle = theme.ink;
      ctx.fillText(line, padX, cursorY);
      cursorY += 94;
    }
    ctx.restore();

    if (slide.subtitle) {
      cursorY += 14;
      ctx.save();
      ctx.fillStyle = theme.muted;
      ctx.font = `500 32px ${SANS_FONT}`;
      ctx.textBaseline = "top";
      const subLines = wrapTextLines(ctx, slide.subtitle, innerW, 2);
      for (const line of subLines) {
        ctx.fillText(line, padX, cursorY);
        cursorY += 48;
      }
      ctx.restore();
    }

    // 拍立得白框卡片 + 顶部斜贴纸胶带（预留足够间距，不贴住副标题）
    cursorY += 34;
    const polaroidH = Math.max(300, contentBottom - cursorY - 76);
    const frameX = padX + 12;
    const frameW = innerW - 24;
    ctx.save();
    ctx.shadowColor = "rgba(244, 63, 94, 0.14)";
    ctx.shadowBlur = 28;
    ctx.shadowOffsetY = 10;
    drawRoundRect(ctx, frameX, cursorY, frameW, polaroidH, 28);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.restore();
    drawRoundRect(ctx, frameX, cursorY, frameW, polaroidH, 28);
    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 3;
    ctx.stroke();

    // 顶部可爱纸胶带贴纸
    ctx.save();
    ctx.translate(frameX + frameW / 2, cursorY + 4);
    ctx.rotate(-0.04);
    drawRoundRect(ctx, -96, -20, 192, 40, 10);
    ctx.fillStyle = theme.accent;
    ctx.globalAlpha = 0.78;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.fillStyle = "#ffffff";
    ctx.font = `700 22px ${SANS_FONT}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(slide.bigNumber ? `♥ ${slide.bigNumber} ♥` : "♥ 强烈安利 ♥", 0, 1);
    ctx.restore();

    const photoX = frameX + 22;
    const photoY = cursorY + 32;
    const photoW = frameW - 44;
    const photoH = polaroidH - 54;
    if (images.length >= 2) {
      const gap = 14;
      const halfW = (photoW - gap) / 2;
      drawImageCover(ctx, images[0]!, photoX, photoY, halfW, photoH, 20);
      drawImageCover(ctx, images[1]!, photoX + halfW + gap, photoY, halfW, photoH, 20);
    } else if (images.length === 1) {
      drawImageCover(ctx, images[0]!, photoX, photoY, photoW, photoH, 20);
    } else {
      // 无图时的软萌手帐便签占位
      drawRoundRect(ctx, photoX, photoY, photoW, photoH, 20);
      ctx.fillStyle = theme.accentSoft;
      ctx.fill();
      drawSparkle(ctx, photoX + photoW * 0.2, photoY + photoH * 0.3, 28, theme.accent);
      drawHeart(ctx, photoX + photoW * 0.8, photoY + photoH * 0.32, 26, theme.accent);
      ctx.fillStyle = theme.ink;
      ctx.font = `700 40px ${SANS_FONT}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("✦ 在右侧选 1–2 张美图放进相框 ✦", photoX + photoW / 2, photoY + photoH / 2);
      ctx.textAlign = "left";
    }

    // 右下角可爱贴纸星标
    drawSparkle(ctx, frameX + frameW - 14, cursorY + polaroidH - 18, 28, theme.accent);
    drawPillRow(ctx, slide.bullets, padX, contentBottom - 40, innerW, theme);
    return;
  }

  // —— 2. 游戏安利海报（全幅实机主图 + 底部沉浸渐变 + 评分/推荐徽章） ——
  if (coverLayout === "game-poster") {
    const posterH = availH - 10;
    const posterY = contentTop;
    // 主图背景
    if (images.length > 0) {
      drawImageCover(ctx, images[0]!, padX, posterY, innerW, posterH, 28);
    } else {
      const g = ctx.createLinearGradient(padX, posterY, padX + innerW, posterY + posterH);
      g.addColorStop(0, theme.isDark ? "#311068" : "#fb923c");
      g.addColorStop(1, theme.isDark ? "#0f172a" : "#ea580c");
      drawRoundRect(ctx, padX, posterY, innerW, posterH, 28);
      ctx.fillStyle = g;
      ctx.fill();
    }

    // 底部深色渐变遮罩保证大字极高可读性
    ctx.save();
    drawRoundRect(ctx, padX, posterY, innerW, posterH, 28);
    ctx.clip();
    const scrim = ctx.createLinearGradient(0, posterY + posterH * 0.36, 0, posterY + posterH);
    scrim.addColorStop(0, "rgba(15, 23, 42, 0.0)");
    scrim.addColorStop(0.55, "rgba(15, 23, 42, 0.72)");
    scrim.addColorStop(1, "rgba(15, 23, 42, 0.94)");
    ctx.fillStyle = scrim;
    ctx.fillRect(padX, posterY, innerW, posterH);
    ctx.restore();

    // 左上角游戏评分 / 爆款角标
    const badgeText = slide.bigNumber ? `★ ${slide.bigNumber}` : "★ 实机必玩";
    ctx.save();
    ctx.font = `800 32px ${SANS_FONT}`;
    const bw = ctx.measureText(badgeText).width + 44;
    drawRoundRect(ctx, padX + 26, posterY + 26, bw, 58, 29);
    ctx.fillStyle = theme.accent;
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.textBaseline = "middle";
    ctx.fillText(badgeText, padX + 48, posterY + 56);
    ctx.restore();

    // 如果有第 2 张实机图，右上角叠放迷你画中画小卡
    if (images.length >= 2) {
      const pipW = Math.round(innerW * 0.27);
      const pipH = Math.round(pipW * 1.15);
      const pipX = padX + innerW - pipW - 24;
      const pipY = posterY + 24;
      ctx.save();
      drawRoundRect(ctx, pipX - 6, pipY - 6, pipW + 12, pipH + 12, 22);
      ctx.fillStyle = "rgba(255,255,255,0.92)";
      ctx.fill();
      ctx.restore();
      drawImageCover(ctx, images[1]!, pipX, pipY, pipW, pipH, 16);
    }

    // 底部高对比游戏标题与卖点
    const textX = padX + 34;
    const textW = innerW - 68;
    let bottomY = posterY + posterH - 36;
    drawPillRow(ctx, slide.bullets, textX, bottomY - 14, textW, theme, true);
    bottomY -= 80;

    if (slide.subtitle) {
      ctx.font = `500 32px ${SANS_FONT}`;
      const subLines = wrapTextLines(ctx, slide.subtitle, textW, 2);
      bottomY -= subLines.length * 46;
      ctx.fillStyle = "rgba(248, 250, 252, 0.90)";
      ctx.textBaseline = "top";
      subLines.forEach((line, i) => ctx.fillText(line, textX, bottomY + i * 46));
      bottomY -= 24;
    }

    ctx.font = `900 72px ${SANS_FONT}`;
    const titleLines = wrapTextLines(ctx, slide.title, textW, 2);
    bottomY -= titleLines.length * 90;
    ctx.fillStyle = "#ffffff";
    ctx.textBaseline = "top";
    titleLines.forEach((line, i) => ctx.fillText(line, textX, bottomY + i * 90));
    return;
  }

  // —— 3. APP 新品发布卡（发布会级徽标 + 悬浮设备预览框 + 核心卖点） ——
  if (coverLayout === "app-card") {
    let cursorY = contentTop + 8;

    // 版本 / 发布状态小徽标
    const versionBadge = slide.bigNumber ? `NEW RELEASE · ${slide.bigNumber}` : "NEW RELEASE · 正式发布";
    ctx.save();
    ctx.font = `700 26px ${SANS_FONT}`;
    const vw = ctx.measureText(versionBadge).width + 44;
    drawRoundRect(ctx, padX, cursorY, vw, 48, 24);
    ctx.fillStyle = theme.accent;
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.textBaseline = "middle";
    ctx.fillText(versionBadge, padX + 22, cursorY + 25);
    ctx.restore();
    cursorY += 72;

    // 清晰锐利的大标题
    ctx.fillStyle = theme.ink;
    ctx.font = `800 72px ${SANS_FONT}`;
    ctx.textBaseline = "top";
    const titleLines = wrapTextLines(ctx, slide.title, innerW, 2);
    for (const line of titleLines) {
      ctx.fillText(line, padX, cursorY);
      cursorY += 88;
    }

    if (slide.subtitle) {
      cursorY += 16;
      ctx.fillStyle = theme.muted;
      ctx.font = `500 32px ${SANS_FONT}`;
      ctx.textBaseline = "top";
      const subLines = wrapTextLines(ctx, slide.subtitle, innerW, 2);
      for (const line of subLines) {
        ctx.fillText(line, padX, cursorY);
        cursorY += 48;
      }
    }

    // 悬浮设备/窗口 Mockup 框
    cursorY += 30;
    const mockH = Math.max(280, contentBottom - cursorY - 76);
    ctx.save();
    ctx.shadowColor = theme.isDark ? "rgba(0,0,0,0.5)" : "rgba(37, 99, 235, 0.16)";
    ctx.shadowBlur = 36;
    ctx.shadowOffsetY = 14;
    drawRoundRect(ctx, padX, cursorY, innerW, mockH, 28);
    ctx.fillStyle = theme.isDark ? "#111827" : "#0f172a";
    ctx.fill();
    ctx.restore();

    // 顶部三色窗口圆点
    const dotColors = ["#ef4444", "#f59e0b", "#10b981"];
    dotColors.forEach((c, idx) => {
      ctx.fillStyle = c;
      ctx.beginPath();
      ctx.arc(padX + 34 + idx * 24, cursorY + 28, 7, 0, Math.PI * 2);
      ctx.fill();
    });

    const screenX = padX + 16;
    const screenY = cursorY + 52;
    const screenW = innerW - 32;
    const screenH = mockH - 68;
    if (images.length > 0) {
      drawImageCover(ctx, images[0]!, screenX, screenY, screenW, screenH, 18);
    } else {
      drawRoundRect(ctx, screenX, screenY, screenW, screenH, 18);
      ctx.fillStyle = "rgba(255,255,255,0.06)";
      ctx.fill();
      ctx.fillStyle = "#e2e8f0";
      ctx.font = `700 34px ${SANS_FONT}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("✦ 选择产品截图 / APP 界面自动嵌入 ✦", screenX + screenW / 2, screenY + screenH / 2);
      ctx.textAlign = "left";
    }

    drawPillRow(ctx, slide.bullets, padX, contentBottom - 40, innerW, theme);
    return;
  }

  // —— 4. 图格杂志 ——
  if (coverLayout === "collage" && images.length > 0) {
    let cursorY = contentTop + 12;
    ctx.fillStyle = theme.ink;
    ctx.font = `800 68px ${headingFont}`;
    ctx.textBaseline = "top";
    const titleLines = wrapTextLines(ctx, slide.title, innerW, 2);
    for (const line of titleLines) {
      ctx.fillText(line, padX, cursorY);
      cursorY += 86;
    }
    if (slide.subtitle) {
      cursorY += 16;
      ctx.fillStyle = theme.muted;
      ctx.font = `500 32px ${SANS_FONT}`;
      ctx.textBaseline = "top";
      const subLines = wrapTextLines(ctx, slide.subtitle, innerW, 2);
      for (const line of subLines) {
        ctx.fillText(line, padX, cursorY);
        cursorY += 48;
      }
    }
    cursorY += 28;
    const gridH = Math.max(260, contentBottom - cursorY - 64);
    const gap = 18;
    const shown = images.slice(0, 4);
    if (shown.length === 1) {
      drawImageCover(ctx, shown[0]!, padX, cursorY, innerW, gridH, 24);
    } else if (shown.length === 2) {
      const colW = (innerW - gap) / 2;
      drawImageCover(ctx, shown[0]!, padX, cursorY, colW, gridH, 22);
      drawImageCover(ctx, shown[1]!, padX + colW + gap, cursorY, colW, gridH, 22);
    } else if (shown.length === 3) {
      const leftW = innerW * 0.56;
      const rightW = innerW - leftW - gap;
      const halfH = (gridH - gap) / 2;
      drawImageCover(ctx, shown[0]!, padX, cursorY, leftW, gridH, 22);
      drawImageCover(ctx, shown[1]!, padX + leftW + gap, cursorY, rightW, halfH, 20);
      drawImageCover(ctx, shown[2]!, padX + leftW + gap, cursorY + halfH + gap, rightW, halfH, 20);
    } else {
      const cellW = (innerW - gap) / 2;
      const cellH = (gridH - gap) / 2;
      drawImageCover(ctx, shown[0]!, padX, cursorY, cellW, cellH, 20);
      drawImageCover(ctx, shown[1]!, padX + cellW + gap, cursorY, cellW, cellH, 20);
      drawImageCover(ctx, shown[2]!, padX, cursorY + cellH + gap, cellW, cellH, 20);
      drawImageCover(ctx, shown[3]!, padX + cellW + gap, cursorY + cellH + gap, cellW, cellH, 20);
    }
    drawPillRow(ctx, slide.bullets, padX, contentBottom - 46, innerW, theme);
    return;
  }

  // —— 5. 刊头社论 ——
  if (coverLayout === "editorial") {
    let cursorY = contentTop + 14;
    if (images.length > 0) {
      const bannerH = Math.round(availH * 0.44);
      drawImageCover(ctx, images[0]!, padX, cursorY, innerW, bannerH, 26);
      cursorY += bannerH + 40;
    } else {
      ctx.fillStyle = theme.accent;
      ctx.fillRect(padX, cursorY, 96, 10);
      cursorY += 46;
    }

    ctx.fillStyle = theme.ink;
    ctx.font = `800 76px ${headingFont}`;
    ctx.textBaseline = "top";
    const titleLines = wrapTextLines(ctx, slide.title, innerW, 3);
    for (const line of titleLines) {
      ctx.fillText(line, padX, cursorY);
      cursorY += 96;
    }

    if (slide.subtitle) {
      cursorY += 14;
      ctx.fillStyle = theme.muted;
      ctx.font = `500 34px ${SANS_FONT}`;
      const subLines = wrapTextLines(ctx, slide.subtitle, innerW, 3);
      for (const line of subLines) {
        ctx.fillText(line, padX, cursorY);
        cursorY += 50;
      }
    }
    drawPillRow(ctx, slide.bullets, padX, contentBottom - 54, innerW, theme);
    return;
  }

  // —— 6. 大数字爆款（默认） ——
  let cursorY = contentTop + Math.round(availH * 0.04);
  const heroNum = (slide.bigNumber || "01").trim();

  ctx.save();
  ctx.fillStyle = theme.accent;
  ctx.font = `900 ${heroNum.length > 3 ? 128 : 172}px ${SANS_FONT}`;
  ctx.textBaseline = "top";
  ctx.fillText(heroNum, padX, cursorY);
  cursorY += heroNum.length > 3 ? 152 : 192;
  ctx.restore();

  ctx.fillStyle = theme.accent;
  drawRoundRect(ctx, padX, cursorY, 112, 10, 5);
  ctx.fill();
  cursorY += 44;

  ctx.fillStyle = theme.ink;
  ctx.font = `800 78px ${headingFont}`;
  ctx.textBaseline = "top";
  const titleLines = wrapTextLines(ctx, slide.title, innerW, 3);
  for (const line of titleLines) {
    ctx.fillText(line, padX, cursorY);
    cursorY += 98;
  }

  if (slide.subtitle) {
    cursorY += 16;
    ctx.fillStyle = theme.muted;
    ctx.font = `500 34px ${SANS_FONT}`;
    const subLines = wrapTextLines(ctx, slide.subtitle, innerW, 3);
    for (const line of subLines) {
      ctx.fillText(line, padX, cursorY);
      cursorY += 52;
    }
  }

  if (images.length > 0 && contentBottom - cursorY > 220) {
    const thumbH = Math.min(240, contentBottom - cursorY - 90);
    drawImageCover(ctx, images[0]!, padX, cursorY + 20, innerW, thumbH, 24);
  }

  drawPillRow(ctx, slide.bullets, padX, contentBottom - 52, innerW, theme);
}

function renderContentSlide(
  ctx: CanvasRenderingContext2D,
  slide: GeneratedCardSlide,
  theme: CardThemeSpec,
  box: { padX: number; padY: number; innerW: number; innerH: number },
  contentTop: number,
  contentBottom: number,
): void {
  const { padX, innerW } = box;
  const headingFont = theme.id === "paper" || theme.id === "magazine" ? SERIF_FONT : SANS_FONT;
  let cursorY = contentTop + 20;

  ctx.fillStyle = theme.ink;
  ctx.font = `800 62px ${headingFont}`;
  ctx.textBaseline = "top";
  const titleLines = wrapTextLines(ctx, slide.title, innerW, 2);
  for (const line of titleLines) {
    ctx.fillText(line, padX, cursorY);
    cursorY += 82;
  }

  cursorY += 26;

  const bullets = slide.bullets.slice(0, 4);
  const cardGap = 24;
  for (let i = 0; i < bullets.length; i++) {
    const text = bullets[i]!;
    ctx.font = `500 34px ${SANS_FONT}`;
    const lines = wrapTextLines(ctx, text, innerW - 110, 3);
    const itemH = Math.max(106, lines.length * 48 + 44);
    if (cursorY + itemH > contentBottom - (slide.highlight ? 160 : 20)) break;

    drawRoundRect(ctx, padX, cursorY, innerW, itemH, 22);
    ctx.fillStyle = theme.isDark ? "rgba(255,255,255,0.06)" : "rgba(15,23,42,0.035)";
    ctx.fill();

    ctx.fillStyle = theme.accent;
    ctx.beginPath();
    ctx.arc(padX + 44, cursorY + 48, 22, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.font = `700 24px ${SANS_FONT}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(i + 1), padX + 44, cursorY + 49);
    ctx.textAlign = "left";

    ctx.fillStyle = theme.ink;
    ctx.font = `500 34px ${SANS_FONT}`;
    ctx.textBaseline = "top";
    let lineY = cursorY + 28;
    for (const line of lines) {
      ctx.fillText(line, padX + 86, lineY);
      lineY += 48;
    }

    cursorY += itemH + cardGap;
  }

  if (slide.highlight) {
    ctx.font = `600 32px ${SANS_FONT}`;
    const hlLines = wrapTextLines(ctx, slide.highlight, innerW - 64, 3);
    const hlH = hlLines.length * 46 + 44;
    const hlY = Math.max(cursorY + 12, contentBottom - hlH);
    drawRoundRect(ctx, padX, hlY, innerW, hlH, 22);
    ctx.fillStyle = theme.accentSoft;
    ctx.fill();
    drawRoundRect(ctx, padX, hlY, 10, hlH, 5);
    ctx.fillStyle = theme.accent;
    ctx.fill();

    ctx.fillStyle = theme.ink;
    ctx.textBaseline = "top";
    let ly = hlY + 24;
    for (const line of hlLines) {
      ctx.fillText(line, padX + 34, ly);
      ly += 46;
    }
  }
}

export function renderSlideToCanvas(
  canvas: HTMLCanvasElement,
  options: {
    slide: GeneratedCardSlide;
    slideIndex: number;
    totalSlides: number;
    brandName: string;
    aspectId: CardAspectId;
    themeId: CardThemeId;
    coverLayout: CoverLayoutId;
    images: readonly HTMLImageElement[];
    /** 渲染缩放比：实时预览可用 0.5（4 倍像素提速），导出 PNG 时用 1.0 全高清。 */
    scale?: number;
  },
): void {
  const aspect = CARD_ASPECTS.find((item) => item.id === options.aspectId) ?? CARD_ASPECTS[0]!;
  const theme = CARD_THEMES.find((item) => item.id === options.themeId) ?? CARD_THEMES[0]!;
  const scale = options.scale ?? 1;
  canvas.width = Math.round(aspect.width * scale);
  canvas.height = Math.round(aspect.height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.save();
  if (scale !== 1) {
    ctx.scale(scale, scale);
  }

  drawBackground(ctx, aspect.width, aspect.height, theme);
  const box = drawInnerCardShell(ctx, aspect.width, aspect.height, theme);
  const { contentTop, contentBottom } = drawHeaderFooter(
    ctx,
    options.slide,
    options.slideIndex,
    options.totalSlides,
    options.brandName,
    theme,
    box,
  );

  if (options.slide.kind === "cover" || options.slideIndex === 0) {
    renderCoverSlide(
      ctx,
      options.slide,
      theme,
      options.coverLayout,
      options.images,
      box,
      contentTop,
      contentBottom,
    );
  } else {
    renderContentSlide(ctx, options.slide, theme, box, contentTop, contentBottom);
  }
  ctx.restore();
}

export async function loadHtmlImage(url: string): Promise<HTMLImageElement | undefined> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(undefined);
    img.src = url;
  });
}

export function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error("无法导出 PNG 图片。"));
      }
    }, "image/png");
  });
}
