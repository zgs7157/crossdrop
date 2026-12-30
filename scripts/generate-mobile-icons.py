import os, json, sys

from PIL import Image, ImageDraw

def make_icon(size, fg=False):
    # 4x 超采样
    s = size * 4
    img = Image.new('RGBA', (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if not fg:
        # 薄荷绿圆角方底（自适应前景使用纯透明底）
        d.rounded_rectangle([0, 0, s - 1, s - 1], radius=int(s * 0.22), fill=(15, 169, 142, 255))
        # 左侧圆点装饰
        d.ellipse([int(s*0.18), int(s*0.44), int(s*0.26), int(s*0.52)], fill=(201, 242, 231, 235))
        cx_scale = 1.0
    else:
        # 自适应图标前景：内容放在安全区（约中心 58%）
        cx_scale = 0.78

    # 白色右箭头（粗线条圆角感）
    def tx(x): return s / 2 + (x - s / 2) * cx_scale
    def ty(y): return s / 2 + (y - s / 2) * cx_scale
    lw = max(4, int(s * 0.088 * cx_scale))
    x1, y1 = tx(s * 0.28), ty(s * 0.5)
    x2, y2 = tx(s * 0.72), ty(s * 0.5)
    d.line([(x1, y1), (x2, y2)], fill=(255, 255, 255, 255), width=lw)
    # 圆头端点
    r = lw / 2
    for px, py in [(x1, y1), (x2, y2)]:
        d.ellipse([px - r, py - r, px + r, py + r], fill=(255, 255, 255, 255))
    # 箭头头部
    ax, ay = tx(s * 0.48), ty(s * 0.30)
    bx, by = tx(s * 0.50), ty(s * 0.31)
    d.line([(ax, ay), (x2, y2), (ax, ty(s * 0.70))], fill=(255, 255, 255, 255), width=lw, joint='curve')
    for px, py in [(ax, ay), (ax, ty(s * 0.70))]:
        d.ellipse([px - r, py - r, px + r, py + r], fill=(255, 255, 255, 255))

    return img.resize((size, size), Image.LANCZOS)

android_sizes = [
    ('mipmap-mdpi', 48, 108),
    ('mipmap-hdpi', 72, 162),
    ('mipmap-xhdpi', 96, 216),
    ('mipmap-xxhdpi', 144, 324),
    ('mipmap-xxxhdpi', 192, 432),
]
for folder, legacy, fg in android_sizes:
    out = f'android/app/src/main/res/{folder}'
    os.makedirs(out, exist_ok=True)
    make_icon(legacy, fg=False).save(f'{out}/ic_launcher.png')
    make_icon(fg, fg=True).save(f'{out}/ic_launcher_foreground.png')

# iOS AppIcon
aset = 'ios/Resources/Assets.xcassets/AppIcon.appiconset'
os.makedirs(aset, exist_ok=True)
base = make_icon(1024, fg=False).convert('RGB') # RGB 无 alpha，符合 App Store 图标规范
specs = [
    ('iphone', '20x20', '2x'), ('iphone', '20x20', '3x'),
    ('iphone', '29x29', '2x'), ('iphone', '29x29', '3x'),
    ('iphone', '40x40', '2x'), ('iphone', '40x40', '3x'),
    ('iphone', '60x60', '2x'), ('iphone', '60x60', '3x'),
    ('ipad', '20x20', '1x'), ('ipad', '20x20', '2x'),
    ('ipad', '29x29', '1x'), ('ipad', '29x29', '2x'),
    ('ipad', '40x40', '1x'), ('ipad', '40x40', '2x'),
    ('ipad', '76x76', '1x'), ('ipad', '76x76', '2x'),
    ('ipad', '83.5x83.5', '2x'),
    ('ios-marketing', '1024x1024', '1x'),
]
images = []
for idiom, size_pt, scale in specs:
    px = int(round(float(size_pt.split('x')[0]) * int(scale[0])))
    stem = f'icon-{idiom}-{size_pt}@{scale}'.replace('.', '_'); name = stem + '.png'
    # 直接用像素尺寸从原图缩放
    im = make_icon(px, fg=False).convert('RGB')
    im.save(f'{aset}/{name}', optimize=True)
    images.append({'idiom': idiom, 'size': size_pt, 'scale': scale, 'filename': name})
json.dump({'images': images, 'info': {'version': 1, 'author': 'xcode'}}, open(f'{aset}/Contents.json', 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
print('Icons generated OK')