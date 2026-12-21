#!/usr/bin/env python3
"""已废弃：正式版图标见 scripts/ci-build.sh 内嵌定版 PNG，勿运行本脚本（会覆盖新图标）。

原絮语 App 图标生成：蓝灰 #476b9c + 白色对话气泡 +「絮」。

源几何与 assets/app-icon.svg 一致；4x 超采样绘制后降采样，边缘平滑。
输出：assets/app-icon.png(1024)、src-tauri/icons 全尺寸（含 iOS）、
Android mipmap 各密度（gen/android 与 icons/android 两处同步）：
legacy/round 方形·圆形 + adaptive 前景（透明，母题在安全区内）/背景色。
用法：python3 scripts/gen-app-icon.py
"""
import os
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.join(os.path.dirname(__file__), "..")
ACCENT = (0x47, 0x6B, 0x9C, 255)
WHITE = (255, 255, 255, 255)
FONT = "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"
SS = 4  # 超采样倍数
BASE = 1024


def draw_motif(draw: ImageDraw.ImageDraw, s: float, dx: float = 0, dy: float = 0) -> None:
    """白色气泡 + 蓝灰「絮」，坐标按 1024 基准 * s 平移。"""
    def box(x0, y0, x1, y1):
        return [dx + x0 * s, dy + y0 * s, dx + x1 * s, dy + y1 * s]

    # 气泡尾（先画，与气泡同色合并）
    draw.polygon(
        [(dx + 470 * s, dy + 660 * s), (dx + 332 * s, dy + 810 * s), (dx + 332 * s, dy + 660 * s)],
        fill=WHITE,
    )
    draw.rounded_rectangle(box(212, 252, 812, 692), radius=120 * s, fill=WHITE)
    font = ImageFont.truetype(FONT, int(300 * s))
    draw.text((dx + 512 * s, dy + 472 * s), "絮", font=font, fill=ACCENT, anchor="mm")


def render(size: int, mode: str) -> Image.Image:
    """mode: rounded（展示/桌面）| square（legacy launcher）| round | foreground（adaptive 透明）"""
    big = size * SS
    s = big / BASE
    img = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    if mode == "foreground":
        # adaptive 安全区：母题缩至约 72%，居中
        k = 0.72
        draw_motif(draw, s * k, dx=big * (1 - k) / 2, dy=big * (1 - k) / 2)
    else:
        if mode == "rounded":
            draw.rounded_rectangle([0, 0, big - 1, big - 1], radius=224 * s, fill=ACCENT)
        elif mode == "round":
            draw.ellipse([0, 0, big - 1, big - 1], fill=ACCENT)
        else:  # square
            draw.rectangle([0, 0, big, big], fill=ACCENT)
        draw_motif(draw, s)
    return img.resize((size, size), Image.LANCZOS)


def save(img: Image.Image, *parts: str) -> None:
    path = os.path.join(ROOT, *parts)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.save(path, optimize=True)
    print(path, img.size, os.path.getsize(path))


def main() -> None:
    save(render(1024, "rounded"), "assets", "app-icon.png")
    # Tauri 桌面/商店图标
    for name, size in [
        ("32x32.png", 32), ("64x64.png", 64), ("128x128.png", 128),
        ("128x128@2x.png", 256), ("256x256.png", 256), ("icon.png", 512),
        ("Square30x30Logo.png", 30), ("Square44x44Logo.png", 44),
        ("Square71x71Logo.png", 71), ("Square89x89Logo.png", 89),
        ("Square107x107Logo.png", 107), ("Square142x142Logo.png", 142),
        ("Square150x150Logo.png", 150), ("Square284x284Logo.png", 284),
        ("Square310x310Logo.png", 310), ("StoreLogo.png", 50),
    ]:
        save(render(size, "rounded"), "src-tauri", "icons", name)
    # iOS（沿用既有文件名与尺寸）
    ios_dir = os.path.join(ROOT, "src-tauri", "icons", "ios")
    if os.path.isdir(ios_dir):
        for name in sorted(os.listdir(ios_dir)):
            if name.endswith(".png"):
                with Image.open(os.path.join(ios_dir, name)) as old:
                    save(render(old.width, "square"), "src-tauri", "icons", "ios", name)
    # Android mipmap：legacy 48dp 基准，adaptive 前景 108dp 基准
    densities = {"mdpi": 1, "hdpi": 1.5, "xhdpi": 2, "xxhdpi": 3, "xxxhdpi": 4}
    for base in [
        ("src-tauri", "gen", "android", "app", "src", "main", "res"),
        ("src-tauri", "icons", "android"),
    ]:
        for density, scale in densities.items():
            folder = f"mipmap-{density}"
            save(render(int(48 * scale), "square"), *base, folder, "ic_launcher.png")
            save(render(int(48 * scale), "round"), *base, folder, "ic_launcher_round.png")
            save(render(int(108 * scale), "foreground"), *base, folder, "ic_launcher_foreground.png")
        # adaptive 背景色 = 蓝灰（与前景白气泡对比）
        bg = os.path.join(ROOT, *base, "values", "ic_launcher_background.xml")
        os.makedirs(os.path.dirname(bg), exist_ok=True)
        with open(bg, "w", encoding="utf-8") as f:
            f.write('<?xml version="1.0" encoding="utf-8"?>\n<resources>\n'
                    '  <color name="ic_launcher_background">#476B9C</color>\n</resources>\n')
        print(bg)


if __name__ == "__main__":
    main()
