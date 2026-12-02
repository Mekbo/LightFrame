import io
import os
import re
from pathlib import Path

from PIL import Image, ImageFilter, ImageDraw, ImageFont

from .fonts import get_font

RESIZE_ALGOS = {
    "lanczos": Image.LANCZOS,
    "bicubic": Image.BICUBIC,
    "bilinear": Image.BILINEAR,
    "nearest": Image.NEAREST,
}


def parse_ratio(s: str):
    if not s or s == "free":
        return None
    try:
        a, b = s.split(":")
        return float(a) / float(b)
    except Exception:
        return None


def crop_to_ratio(img, ratio):
    w, h = img.size
    cur = w / h
    if abs(cur - ratio) < 1e-3:
        return img
    if cur > ratio:
        new_w = int(h * ratio)
        x = (w - new_w) // 2
        return img.crop((x, 0, x + new_w, h))
    else:
        new_h = int(w / ratio)
        y = (h - new_h) // 2
        return img.crop((0, y, w, y + new_h))


def crop_to_size(img, tw, th):
    w, h = img.size
    scale = max(tw / w, th / h)
    nw, nh = int(w * scale), int(h * scale)
    img = img.resize((nw, nh), Image.LANCZOS)
    x = (nw - tw) // 2
    y = (nh - th) // 2
    return img.crop((x, y, x + tw, y + th))


def apply_resize(img, mode, value):
    """放大/缩小：按最长边、宽度或百分比。"""
    if not mode or mode == "none" or not value:
        return img
    w, h = img.size
    if mode == "longest":
        if max(w, h) == value:
            return img
        ratio = value / max(w, h)
    elif mode == "width":
        if w == value:
            return img
        ratio = value / w
    elif mode == "percent":
        ratio = value / 100.0
    else:
        return img
    nw, nh = max(1, int(w * ratio)), max(1, int(h * ratio))
    return img.resize((nw, nh), Image.LANCZOS)


def apply_watermark_cover(img):
    """简单去水印：右下角区域做高斯模糊覆盖（适用于角落 logo）。

    保留为旧行为（watermark.mode == 'cover'），坐标固定，不依赖用户配置。
    """
    w, h = img.size
    bw = max(20, int(w * 0.25))
    bh = max(20, int(h * 0.12))
    box = (w - bw, h - bh, w, h)
    region = img.crop(box)
    region = region.filter(ImageFilter.GaussianBlur(15))
    img.paste(region, box)
    return img


# ---------------------- 框选区域去水印（v1.0.0 累积增强） ----------------------
# 坐标统一使用归一化 0..1 比例：{x, y, w, h}（左上角 + 宽高）。
# 这样同一组框选可跨不同分辨率图片复用，且不受缩放/裁切影响。
def _norm_wm_regions(regions):
    """把归一化矩形列表规范化为 [(x0, y0, x1, y1)]，越界裁剪、过小的丢弃。"""
    out = []
    for r in (regions or []):
        if not isinstance(r, dict):
            continue
        try:
            x, y = float(r.get("x", 0)), float(r.get("y", 0))
            w, h = float(r.get("w", 0)), float(r.get("h", 0))
        except (TypeError, ValueError):
            continue
        if w <= 0 or h <= 0:
            continue
        x0, y0 = min(max(x, 0.0), 1.0), min(max(y, 0.0), 1.0)
        x1, y1 = min(max(x + w, 0.0), 1.0), min(max(y + h, 0.0), 1.0)
        if (x1 - x0) < 0.002 or (y1 - y0) < 0.002:
            continue
        out.append((x0, y0, x1, y1))
    return out


def _wm_region_to_pixels(box01, size):
    """归一化矩形 → 像素矩形，保证至少 2px 且不越界。"""
    w, h = size
    x0, y0, x1, y1 = box01
    px0 = max(0, min(int(x0 * w), w - 1))
    py0 = max(0, min(int(y0 * h), h - 1))
    px1 = max(px0 + 1, min(int(x1 * w), w))
    py1 = max(py0 + 1, min(int(y1 * h), h))
    return (px0, py0, px1, py1)


def _wm_blur(img, box):
    """高斯模糊覆盖：简单稳妥，适合任意背景（旧版行为的任意坐标版）。"""
    bw, bh = box[2] - box[0], box[3] - box[1]
    radius = max(6, min(40, min(bw, bh) // 3))
    patch = img.crop(box).filter(ImageFilter.GaussianBlur(radius))
    img.paste(patch, box)
    return img


def _wm_fill(img, box):
    """邻近像素填充 + 羽化：取框外上下左右相邻纹理拉伸铺入，边缘渐隐衔接。

    Pillow 原生实现，不引入 OpenCV / numpy（安装包 runtime 底座保持不变）。
    纯色或纹理简单的背景效果明显好于纯模糊；复杂纹理建议改用 blur 或人工精修。
    """
    x0, y0, x1, y1 = box
    bw, bh = x1 - x0, y1 - y0
    if bw < 2 or bh < 2:
        return img
    w, h = img.size
    band = max(4, min(bw // 2, 24))
    samples = []
    if y0 - band >= 0:
        samples.append(img.crop((x0, y0 - band, x1, y0)).resize((bw, bh), Image.BILINEAR))
    if y1 + band <= h:
        samples.append(img.crop((x0, y1, x1, y1 + band)).resize((bw, bh), Image.BILINEAR))
    if x0 - band >= 0:
        samples.append(img.crop((x0 - band, y0, x0, y1)).resize((bw, bh), Image.BILINEAR))
    if x1 + band <= w:
        samples.append(img.crop((x1, y0, x1 + band, y1)).resize((bw, bh), Image.BILINEAR))
    if not samples:
        return _wm_blur(img, box)  # 全图覆盖 / 极小图：退化为模糊
    patch = samples[0]
    for i, s in enumerate(samples[1:], start=2):
        patch = Image.blend(patch, s, 1.0 / i)  # 逐个求平均
    feather = max(2, min(bw, bh) // 8)
    mask = Image.new("L", (bw, bh), 0)
    ImageDraw.Draw(mask).rectangle((feather, feather, bw - feather, bh - feather), fill=255)
    mask = mask.filter(ImageFilter.GaussianBlur(feather))
    img.paste(patch, (x0, y0), mask)
    return img


def _wm_solid(img, box, color, strength=60):
    """高斯模糊 + 用户选色融合 + 边缘羽化。

    纯色直接填充会丢失原图纹理、显得死板；而只做高斯模糊又会残留水印的色调。
    这里先把框选区域高斯模糊柔化水印细节，再按 strength 混入用户选的背景色
    （strength 越高越接近纯色、越干净；越低越保留模糊后的纹理），最后边缘羽化
    与原图自然衔接。Pillow 原生实现，不引入新依赖。
    """
    x0, y0, x1, y1 = box
    bw, bh = x1 - x0, y1 - y0
    if bw < 2 or bh < 2:
        return img
    # 1) 高斯模糊原区域：柔化水印边缘与笔画细节
    radius = max(6, min(48, min(bw, bh) // 3))
    blurred = img.crop(box).filter(ImageFilter.GaussianBlur(radius))
    # 2) 按强度混入用户选色（容错：非法值回落到 60%）
    try:
        s = float(strength)
    except (TypeError, ValueError):
        s = 60.0
    s = max(0.0, min(100.0, s)) / 100.0
    rgb = _hex_to_rgba(color)[:3]
    solid = Image.new("RGB", (bw, bh), rgb)
    patch = Image.blend(blurred, solid, s) if s > 0 else blurred
    # 3) 边缘羽化衔接原图，避免出现生硬方块边界
    feather = max(2, min(bw, bh) // 8)
    mask = Image.new("L", (bw, bh), 0)
    ImageDraw.Draw(mask).rectangle((feather, feather, bw - feather, bh - feather), fill=255)
    mask = mask.filter(ImageFilter.GaussianBlur(feather))
    img.paste(patch, (x0, y0), mask)
    return img


def apply_watermark_regions(img, regions=None, per_file=None, filename="",
                            algorithm="blur", fill_color="#FFFFFF", color_strength=60):
    """按框选区域去水印。

    regions: 共享区域（应用到所有图片）；per_file: {文件名: [区域]} 逐图框选；
    filename: 当前图片名（按 basename 匹配 per_file）；
    algorithm: blur / fill / solid（solid = 高斯模糊 + fill_color 选色按 color_strength 融合）。
    """
    regs = []
    if per_file and filename:
        key = os.path.basename(str(filename)).lower()
        for k, v in per_file.items():
            if os.path.basename(str(k)).lower() == key and isinstance(v, list):
                regs.extend(v)
    if not regs:
        regs = regions or []
    boxes = [_wm_region_to_pixels(b, img.size) for b in _norm_wm_regions(regs)]
    if not boxes:
        return img
    for box in boxes:
        if algorithm == "solid":
            img = _wm_solid(img, box, fill_color, color_strength)
        elif algorithm == "fill":
            img = _wm_fill(img, box)
        else:
            img = _wm_blur(img, box)
    return img


def _hex_to_rgba(hex_color, alpha=255):
    h = str(hex_color or "#000000").strip().lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    h = (h + "000000")[:6]
    try:
        return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), int(alpha))
    except (ValueError, TypeError):
        return (0, 0, 0, int(alpha))   # 颜色值被改坏时兜底为黑色，绝不中断批处理


def _anchor_x(anchor, cx, tw, max_w, W):
    """把「对齐方式」换算成该行文字的绘制起点 x。

    模板语义（见 图片文字布局模板_实施方案_v1.md）：pos.x 是文字区域的**中心点**，
    max_width_ratio 是该区域的宽度。因此对齐是在这个框内进行的：
      - 左对齐：文字左边缘贴框左边（cx - max_w/2）
      - 右对齐：文字右边缘贴框右边（cx + max_w/2）
      - 居中  ：文字中心贴框中心（cx）
    旧实现把 cx 当成文字边缘锚点（left→cx、right→cx-tw），从用户视角看左右正好相反：
    选「左对齐」文字却从中心往右伸。此处按框内对齐修正，图片与视频字幕共用同一逻辑。

    框靠近画面边缘时把它钳制在 [0, W] 内，避免贴边位置的文字被裁掉半截。
    """
    frame_l = max(0.0, cx - max_w / 2.0)
    frame_r = min(float(W), cx + max_w / 2.0)
    if anchor == "left":
        return frame_l
    if anchor == "right":
        return max(0.0, frame_r - tw)
    return max(0.0, min(float(W) - tw, cx - tw / 2.0))


def _wrap_text(text, font, max_width):
    """按最大宽度换行：中文逐字、英文按词；保留显式换行。"""
    lines = []
    for para in (text or "").split("\n"):
        if not para:
            lines.append("")
            continue
        cur = ""
        for ch in para:
            test = cur + ch
            if font.getlength(test) <= max_width or not cur:
                cur = test
            else:
                lines.append(cur)
                cur = ch
        lines.append(cur)
    return lines


def _legacy_style(tc: dict) -> dict:
    """兼容旧版绝对像素配置，转换为相对样式。"""
    pos_map = {
        "top-left": (0.05, 0.06), "top-center": (0.5, 0.06), "top-right": (0.95, 0.06),
        "center": (0.5, 0.5), "bottom-left": (0.05, 0.92),
        "bottom-center": (0.5, 0.92), "bottom-right": (0.95, 0.92),
    }
    x, y = pos_map.get(tc.get("position", "bottom-center"), (0.5, 0.92))
    size = int(tc.get("size", 36)) or 36
    return {
        "spec": "9:16", "font": "思源黑体",
        "color": tc.get("color", "#FFFFFF"), "weight": 400,
        "stroke": {"width": 2, "color": "#000000"},
        "shadow": {"width": 2, "color": "#000000", "blur": 3},
        "opacity": 1.0, "bg": False,
        "pos": {"x": x, "y": y}, "anchor": "center",
        "size_ratio": 0.045, "stroke_ratio": 0.0025, "shadow_ratio": 0.0025,
        "max_width_ratio": 0.9, "line_spacing": 1.2,
        "_legacy_size_px": size,
    }


def _paint_line(layer, x, y, line, font, fill, *, font_size, stroke_w=0,
                stroke_color=None, bold=False, italic=False, underline=False,
                ascent=0):
    """在 layer 的 (x, y) 处绘制一行文字，应用 B/I/U 字体样式。

    - 加粗 B：同色描边撑大字形（伪粗体，跨字体有效，不依赖字库 Bold 变体）；
    - 倾斜 I：把单行画到临时透明图后做水平错切（shear）再贴回，模拟斜体；
    - 下划线 U：在该行基线下画一条与文字同色的横线。
    阴影层与文字层都走这里，保证 B/I/U 在两层上一致。
    """
    draw = ImageDraw.Draw(layer)
    bold_px = max(1, int(round(font_size * 0.09))) if bold else 0
    ul_w = max(2, int(round(font_size * 0.05)))
    ul_gap = max(2, int(round(font_size * 0.03)))
    shear = 0.38                      # 斜体倾斜系数（放大到肉眼明显）

    def paint(d, px, py):
        # 加粗：先铺一层同色描边撑大字形
        if bold_px:
            d.text((px, py), line, font=font, fill=fill,
                   stroke_width=bold_px, stroke_fill=fill)
        # 用户描边（在加粗之外）
        if stroke_w:
            d.text((px, py), line, font=font, fill=fill,
                   stroke_width=stroke_w, stroke_fill=stroke_color)
        elif not bold_px:
            d.text((px, py), line, font=font, fill=fill)
        # 下划线
        if underline:
            tw = d.textlength(line, font=font)
            uy = py + ascent + ul_gap
            d.line([(px, uy), (px + tw, uy)], fill=fill, width=ul_w)

    if not italic:
        paint(draw, x, y)
        return

    # 斜体：单行临时图 + 水平错切后合成回主层（锚点跟随该行，避免整体位移）
    try:
        tw = int(draw.textlength(line, font=font))
    except Exception:
        tw = int(font_size * max(1, len(line)) * 0.9)
    pad = max(4, (stroke_w or 0) + bold_px + ul_w + 2)
    tmp_w = max(1, tw + pad * 2)
    tmp_h = max(1, font_size + pad * 2 + ul_gap + ul_w)
    tmp = Image.new("RGBA", (tmp_w, tmp_h), (0, 0, 0, 0))
    paint(ImageDraw.Draw(tmp), pad, pad)
    # 标准右斜体：顶部右移、底部左移（字形 /）。
    # AFFINE 逆映射矩阵取 (1, shear, -shear*anchor_y, 0, 1, 0)，
    # 使 dest_x = X - shear*(Y-anchor_y)：Y 越小（越靠顶部）右移越多。
    anchor_y = tmp_h / 2.0
    sheared = tmp.transform(
        (tmp_w, tmp_h), Image.AFFINE,
        (1, shear, -shear * anchor_y, 0, 1, 0),
        resample=Image.BICUBIC, fillcolor=(0, 0, 0, 0))
    dx, dy = int(x - pad), int(y - pad)
    # 斜体错切后可能越出画幅，裁剪到 layer 范围内再合成，避免贴回报错
    left, top = max(0, dx), max(0, dy)
    right = min(layer.width, dx + sheared.width)
    bottom = min(layer.height, dy + sheared.height)
    if right > left and bottom > top:
        crop = sheared.crop((left - dx, top - dy, right - dx, bottom - dy))
        layer.alpha_composite(crop, (left, top))


def _draw_text_layers(W: int, H: int, style: dict, content: str):
    """按模板样式绘制两张透明 RGBA 图层：(阴影层或 None, 主文字层)。

    图片加文字与视频硬字幕共用此逻辑，保证同一套模板在两种产物里效果完全一致。
    位置用归一化坐标（pos.x/pos.y 为宽/高比例），字号 = 高度 * size_ratio，
    描边/阴影 = 高度 * ratio（width<=0 时禁用，否则下限 1px）。不绘制字体背景。
    字体样式 B/I/U（bold/italic/underline）由 _paint_line 统一处理。
    """
    if style.get("_legacy_size_px"):
        # 旧配置：用绝对字号，直接按高度比例换算以保持近似
        style = dict(style)
        style["size_ratio"] = max(0.02, min(0.2, style["_legacy_size_px"] / max(1, H)))
    size_ratio = float(style.get("size_ratio", 0.06))
    font_size = max(8, int(H * size_ratio))
    font = get_font(style.get("font"), font_size)

    opacity = max(0.1, min(1.0, float(style.get("opacity", 1.0))))
    anchor = style.get("anchor", "center")
    pos = style.get("pos", {"x": 0.5, "y": 0.5})
    cx = pos.get("x", 0.5) * W
    y0 = pos.get("y", 0.86) * H
    max_w = W * float(style.get("max_width_ratio", 0.9))
    line_spacing = float(style.get("line_spacing", 1.2))

    # 字体样式：新字段优先，兼容老模板 weight>=700 → 加粗
    weight_num = None
    try:
        weight_num = int(style.get("weight"))
    except (TypeError, ValueError):
        pass
    bold = bool(style.get("bold", weight_num is not None and weight_num >= 700))
    italic = bool(style.get("italic", False))
    underline = bool(style.get("underline", False))

    lines = _wrap_text(content, font, max_w)
    try:
        ascent, descent = font.getmetrics()
        lh = int((ascent + descent) * line_spacing)
    except Exception:
        ascent = int(font_size * 0.8)
        descent = int(font_size * 0.2)
        lh = int(font_size * 1.3 * line_spacing)
    # 多行时上下行间距整体收紧 3px（字幕 / 顶部标题 / 图片加文字共用，仅多行时有效）；
    # 用字号下限兜底，避免行距过小导致文字重叠。
    lh = max(int(font_size), lh - 3)

    # 阴影层（width<=0 时禁用；否则按 ratio 换算，下限 1px 偏移/模糊）
    shadow = style.get("shadow", {}) or {}
    if int(shadow.get("width", 0)) >= 1:
        sh_off = max(1, int(H * float(style.get("shadow_ratio", 0.0025))))
        sh_blur = max(1, int(H * float(style.get("shadow_ratio", 0.0025)) * 1.5))
        shadow_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        sh_color = _hex_to_rgba(shadow.get("color", "#000000"), int(255 * opacity))
        sd = ImageDraw.Draw(shadow_layer)
        for i, line in enumerate(lines):
            tw = sd.textlength(line, font=font)
            x = _anchor_x(anchor, cx, tw, max_w, W)
            _paint_line(shadow_layer, x + sh_off, y0 + i * lh + sh_off, line, font,
                        sh_color, font_size=font_size, bold=bold, italic=italic,
                        underline=underline, ascent=ascent)
        shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(sh_blur))
    else:
        shadow_layer = None

    # 主文字层（含描边：width<=0 时不描边；否则按 ratio 换算，下限 1px）
    main_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    md = ImageDraw.Draw(main_layer)
    text_color = _hex_to_rgba(style.get("color", "#FFFFFF"), int(255 * opacity))
    stroke = style.get("stroke", {}) or {}
    stroke_w = max(1, int(H * float(style.get("stroke_ratio", 0.0025)))) if int(stroke.get("width", 1)) >= 1 else 0
    stroke_color = _hex_to_rgba(stroke.get("color", "#000000"), int(255 * opacity))
    for i, line in enumerate(lines):
        tw = md.textlength(line, font=font)
        x = _anchor_x(anchor, cx, tw, max_w, W)
        _paint_line(main_layer, x, y0 + i * lh, line, font, text_color,
                    font_size=font_size, stroke_w=stroke_w, stroke_color=stroke_color,
                    bold=bold, italic=italic, underline=underline, ascent=ascent)
    return shadow_layer, main_layer


def render_text_layer(w: int, h: int, style: dict, content: str):
    """生成一张「只有文字、其余全透明」的 RGBA 图层（视频硬字幕 / 顶部标题用）。

    视频侧把它作为 overlay 输入，按时间轴 enable 显示，即可实现与图片加文字
    完全相同的位置、字号、颜色、描边、阴影、透明度与自动换行效果。
    """
    out = Image.new("RGBA", (int(w), int(h)), (0, 0, 0, 0))
    if not content:
        return out
    shadow_layer, main_layer = _draw_text_layers(int(w), int(h), style, content)
    if shadow_layer is not None:
        out = Image.alpha_composite(out, shadow_layer)
    return Image.alpha_composite(out, main_layer)


def render_layout_on_image(img, regions, overrides: dict = None):
    """按多区域布局在图片上叠字，所有区域共用同一套渲染逻辑。

    regions: 已规范化的区域列表（每项自带 style + id/text + enabled）；
    overrides: {region_id: 文案}，非空时覆盖预设文案——批量场景用每条素材的文案替换。
    空文案区域跳过；无 regions 时原样返回，便于调用方无脑调用。
    """
    if not regions:
        return img
    out = img
    overrides = overrides or {}
    for region in regions:
        if not isinstance(region, dict):
            continue
        if region.get("enabled") is False:
            continue
        rid = str(region.get("id") or "")
        text = overrides.get(rid)
        if text is None:
            text = region.get("text") or ""
        text = str(text).strip()
        if not text:
            continue
        style = {k: v for k, v in region.items()
                 if k not in ("id", "text", "enabled")}
        out = render_text_on_image(out, style, text)
    return out


# ------------------------------ 多行文案 · 按区域注入协议 ------------------------------
# 批处理时「每行 / 每条脚本」只有一条文案，但布局模板可能有多处文字区域。
# 统一约定：用 | ｜ 或 Tab 把一条文案拆成多段，第 i 段注入第 i 个区域。
_REGION_SEP_RE = re.compile(r"\s*[|｜]\s*|\t")


def split_region_content(content: str) -> list:
    """把一条文案按区域分隔符拆段；空段保留占位（表示该区域沿用模板预设文案）。"""
    if not content:
        return []
    parts = _REGION_SEP_RE.split(str(content).replace("\r", ""))
    return [p.strip() for p in parts]


def has_region_separator(content: str) -> bool:
    """文案里是否写了多位置分隔符（| ｜ Tab）。

    AI 生图用它区分两种意图：单段文案沿用「只补第一个空白位置」的旧行为；
    写了分隔符则按区域顺序逐位注入。
    """
    return bool(_REGION_SEP_RE.search(str(content or "").replace("\r", "")))


def flatten_region_content(content: str) -> str:
    """没有布局时把多段文案展平成多行文本，避免把 | 竖线画到图上。

    空段跳过（不产生空行），全部为空时回退原文。render_text_on_image
    的 _wrap_text 保留显式换行，所以每段会各占一行。
    """
    segs = [s for s in split_region_content(content) if s]
    return "\n".join(segs) if segs else str(content or "").strip()


def build_region_overrides(regions, content: str, only_empty: bool = False) -> tuple:
    """把一条文案注入多区域布局，返回 (overrides, note)。

    规则（regions 为空时返回空字典，调用方回落旧的单区域路径，老模板零影响）：
      - 用 | / ｜ / Tab 把 content 拆成段；
      - only_empty=False（批量加文案 / 封面批量）：第 i 段覆盖第 i 个「启用」区域，
        空段不覆盖（沿用模板预设文案）；段数不足时其余区域沿用预设文案；
        多余段忽略并在 note 里说明；
      - only_empty=True（AI 生图提示词文案兜底）：只把整条 content 注入第一个
        「预设文案为空」的启用区域，不覆盖模板里已写死的文案。
    """
    regs = [r for r in (regions or [])
            if isinstance(r, dict) and r.get("enabled") is not False]
    if not regs:
        return {}, ""
    overrides = {}
    note = ""
    if only_empty:
        txt = str(content or "").strip()
        if txt:
            for r in regs:
                if not str(r.get("text") or "").strip():
                    rid = str(r.get("id") or "")
                    if rid:
                        overrides[rid] = txt
                        note = "已把提示词文案注入 1 处空白区域"
                    break
        return overrides, note
    segs = split_region_content(content)
    for i, r in enumerate(regs):
        if i >= len(segs):
            break
        if segs[i]:
            rid = str(r.get("id") or "")
            if rid:
                overrides[rid] = segs[i]
    if overrides:
        note = "已按区域顺序注入 %d 处文案" % len(overrides)
    # 只统计「超出区域数的非空段」：A||C 里的空段是「沿用预设」占位，不算多余
    extra = sum(1 for s in segs[len(regs):] if s)
    if extra > 0:
        note += ("；" if note else "") + "多余 %d 段已忽略（布局仅 %d 处）" % (extra, len(regs))
    return overrides, note


# ------------------------------ 自动文案样式 ------------------------------

def auto_caption_style(img, font_name: str = "") -> dict:
    """AI 生图文案的自动样式：按文字所在底部区域亮度选黑字/白字+反色描边。

    font_name 为空时不指定字体，get_font()/resolve_path() 会自动回退到应用默认字体；
    只有用户在参数里主动选了字体，才传入具体名称使用指定字体。
    """
    W, H = img.size
    base = img.convert("RGB")
    region = base.crop((int(W * 0.08), int(H * 0.72), int(W * 0.92), min(H, int(H * 0.94))))
    region.thumbnail((64, 64))
    px = list(region.getdata())
    lum = (sum(0.299 * r + 0.587 * g + 0.114 * b for r, g, b in px) / len(px)) if px else 0.0
    light = lum >= 128
    color = "#151515" if light else "#FFFFFF"
    stroke_color = "#FFFFFF" if light else "#111111"
    return {
        "font": font_name or "",
        "color": color,
        "size_ratio": 0.062,
        "stroke": {"width": 1, "color": stroke_color},
        "stroke_ratio": 0.0032,
        "shadow": {"width": 1, "color": "#000000"} if not light else {"width": 0},
        "shadow_ratio": 0.002,
        "anchor": "center",
        "pos": {"x": 0.5, "y": 0.85},
        "max_width_ratio": 0.88,
        "line_spacing": 1.2,
    }


def render_text_on_image(img, style: dict, content: str):
    """按模板样式在图片上加文字：所有尺寸均相对图片，确保同规格不同尺寸效果一致。"""
    if not content:
        return img
    base = img.convert("RGBA")
    W, H = base.size
    shadow_layer, main_layer = _draw_text_layers(W, H, style, content)
    out = base
    if shadow_layer is not None:
        out = Image.alpha_composite(out, shadow_layer)
    out = Image.alpha_composite(out, main_layer)
    return out.convert("RGB")


def save_with_constraint(img, fmt, quality, max_bytes, path):
    fmt_up = fmt.upper()
    if fmt_up == "BMP":
        img.save(path, format="BMP")
        return
    if fmt_up == "PNG":
        scale = 1.0
        cur = img
        for _ in range(20):
            buf = io.BytesIO()
            cur.save(buf, format="PNG")
            if buf.tell() <= max_bytes or scale <= 0.3:
                cur.save(path, format="PNG")
                return
            scale *= 0.9
            cur = img.resize((max(1, int(img.width * scale)), max(1, int(img.height * scale))), Image.LANCZOS)
        cur.save(path, format="PNG")
        return
    # JPG
    q = quality
    cur = img
    scale = 1.0
    for _ in range(25):
        buf = io.BytesIO()
        cur.save(buf, format="JPEG", quality=q)
        if buf.tell() <= max_bytes:
            cur.save(path, format="JPEG", quality=q)
            return
        if q > 30:
            q -= 10
        else:
            scale *= 0.85
            if scale < 0.3:
                cur.save(path, format="JPEG", quality=q)
                return
            cur = img.resize((max(1, int(img.width * scale)), max(1, int(img.height * scale))), Image.LANCZOS)


def _out_suffix_and_fmt(conv_enabled, conv_cfg, filename):
    """根据是否启用格式转换，决定输出格式与扩展名。"""
    if conv_enabled:
        fmt = (conv_cfg.get("format") or "png").lower()
    else:
        # 未启用转换：保持原格式（仅支持 png/jpg/bmp，其余回退 png）
        ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else "png"
        fmt = "jpg" if ext in ("jpg", "jpeg") else (ext if ext in ("png", "bmp") else "png")
    suffix = {"png": ".png", "jpg": ".jpg", "bmp": ".bmp"}.get(fmt, ".png")
    return fmt, suffix


def process_image(data: bytes, filename: str, cfg: dict, out_dir: str, text_override=None) -> str:
    """处理单张图片：仅应用 config['image'] 中 enabled=True 的工具。
    管线顺序：缩放 → 裁切 → 去水印 → 文字 → 格式转换/保存。
    text_override：当「图片加文字」启用且传入时，用此单行文案覆盖配置的 content（用于多行循环）。
    """
    img_cfg = cfg.get("image", {})
    img = Image.open(io.BytesIO(data))
    img = img.convert("RGB")

    wc = img_cfg.get("watermark", {}) or {}

    # 0) 框选去水印（mode=region）：坐标基于用户看到的原图，必须在缩放/裁切之前处理，
    #    否则前面的尺寸/构图变化会让框选位置漂移。旧 cover 模式不受影响，仍在步骤 3。
    if wc.get("enabled") and wc.get("mode", "cover") == "region":
        img = apply_watermark_regions(
            img,
            wc.get("regions") or [],
            wc.get("per_file") or {},
            filename,
            wc.get("algorithm", "blur"),
            wc.get("fill_color", "#FFFFFF"),
            wc.get("color_strength", 60),
        )

    # 1) 缩放（放大 / 缩小）
    rc = img_cfg.get("resize", {})
    if rc.get("enabled"):
        img = apply_resize(img, rc.get("mode", "none"), int(rc.get("value", 0) or 0))

    # 2) 裁切
    cc = img_cfg.get("crop", {})
    if cc.get("enabled"):
        mode = cc.get("mode", "9:16") or "9:16"
        if mode == "free":
            fw = int(cc.get("free_w", 0) or 0)
            fh = int(cc.get("free_h", 0) or 0)
            if fw and fh:
                img = crop_to_size(img, fw, fh)
        else:
            ratio = parse_ratio(mode)
            if ratio:
                img = crop_to_ratio(img, ratio)

    # 3) 去水印（旧版固定右下角；框选模式已在步骤 0 处理）
    if wc.get("enabled") and wc.get("mode", "cover") == "cover":
        img = apply_watermark_cover(img)

    # 4) 图片加文字（模板样式，尺寸相对以保证同规格跨尺寸一致）
    tc = img_cfg.get("text", {})
    if tc.get("enabled"):
        style = tc.get("style") or _legacy_style(tc)
        # text_override 优先（多行循环时逐图单独传），否则用配置里的 content
        content = text_override if text_override is not None else tc.get("content", "")
        regions = style.get("regions") or []
        if regions:
            # 多区域布局模板：每行文案按 | 分段注入各区域，未给段的区域沿用预设文案
            overrides, _ = build_region_overrides(regions, content)
            img = render_layout_on_image(img, regions, overrides)
        else:
            img = render_text_on_image(img, style, content)

    # 5) 保存（格式转换 + 大小约束）
    conv = img_cfg.get("convert", {})
    conv_enabled = conv.get("enabled", False)
    fmt, suffix = _out_suffix_and_fmt(conv_enabled, conv, filename)

    stem = Path(filename).stem
    out_name = f"{stem}_out{suffix}"
    out_path = os.path.join(out_dir, out_name)

    if conv_enabled:
        max_mb = float(conv.get("max_size_mb", 3))
        quality = int(conv.get("quality", 90))
        max_bytes = int(max_mb * 1024 * 1024)
        save_with_constraint(img, fmt, quality, max_bytes, out_path)
    else:
        # 不转换：原格式保存，无大小约束
        pil_fmt = "JPEG" if fmt == "jpg" else fmt.upper()
        img.save(out_path, format=pil_fmt)

    return out_path
