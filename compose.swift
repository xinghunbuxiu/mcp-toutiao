// 图文配乐视频合成器（AVFoundation 版，ffmpeg 不可用时的兜底）
// 用法与 video-compose.py 一致：
//   compose --images a.jpg,b.jpg --lines "句1|句2" --title "标题" --music m.mp3 --out o.mp4 --duration 30
// 输出 JSON 到 stdout。
import Foundation
import AVFoundation
import CoreGraphics
import CoreText
import ImageIO

let W = 720
let H = 1280
let FPS: Int32 = 24

func argValue(_ name: String) -> String {
    let a = CommandLine.arguments
    if let i = a.firstIndex(of: name), i + 1 < a.count { return a[i + 1] }
    return ""
}

func fail(_ msg: String) -> Never {
    let esc = msg.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
    print("{\"ok\":false,\"error\":\"\(esc)\"}")
    exit(1)
}

let imagesArg = argValue("--images")
let linesArg = argValue("--lines")
let title = argValue("--title")
let musicPath = argValue("--music")
let outPath = argValue("--out")
// 动态背景风格：非空时完全不读图片，逐帧程序化绘制动态画面（助眠视频流）
let motionStyle = argValue("--motion").trimmingCharacters(in: .whitespaces).lowercased()

// 画面元素层：叠在底景上的透明素材，格式 "lightning:1.0,rainfall:0.8,birds:0.6"
// 底景负责"场景"（天/地/光），元素负责"内容"（雨/闪/鸟/鸡/狗），
// 所以雷雨夜 = storm + lightning + rainfall，乡村清晨 = village + rooster + dog + birds。
struct MotionLayer { let id: String; let level: Double }
var mLayers: [MotionLayer] = []
for part in argValue("--layers").split(separator: ",") {
    let seg = part.split(separator: ":")
    let id = seg.first.map { String($0).trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
    if id.isEmpty { continue }
    var lv = 1.0
    if seg.count > 1, let v = Double(seg[1].trimmingCharacters(in: .whitespaces)) { lv = v }
    mLayers.append(MotionLayer(id: id, level: max(0.0, min(1.0, lv))))
}
var bitrateOverride = Int(argValue("--bitrate")) ?? 0
if bitrateOverride > 0 { bitrateOverride = max(400_000, min(8_000_000, bitrateOverride)) }
var duration = Double(argValue("--duration")) ?? 30.0
duration = max(5, min(1800, duration))

// ---------- 素材烘焙：把底景/元素渲成独立视频文件（一次），出片时纯 ffmpeg 合并 ----------
// 这样 Swift 只是"造素材的工具"，不是运行时的依赖；Windows/Linux 只需 ffmpeg。
let bakeKind = argValue("--bake").trimmingCharacters(in: .whitespaces).lowercased()
let bakeId = argValue("--bake-id").trimmingCharacters(in: .whitespaces).lowercased()

let images = imagesArg.split(separator: ",").map { String($0).trimmingCharacters(in: .whitespaces) }
    .filter { FileManager.default.fileExists(atPath: $0) }
if images.isEmpty && motionStyle.isEmpty && bakeKind.isEmpty { fail("没有找到可用的背景图") }
var lines = linesArg.split(separator: "|").map { String($0).trimmingCharacters(in: .whitespaces) }
    .filter { !$0.isEmpty }
if lines.isEmpty { lines = [title.isEmpty ? "图文视频" : title] }
if outPath.isEmpty { fail("缺少输出路径") }

let outURL = URL(fileURLWithPath: outPath)
try? FileManager.default.createDirectory(at: outURL.deletingLastPathComponent(),
                                         withIntermediateDirectories: true)

// ---------- 字体 ----------
func font(_ size: CGFloat, bold: Bool) -> CTFont {
    let name = bold ? "PingFangSC-Semibold" : "PingFangSC-Regular"
    let f = CTFontCreateWithName(name as CFString, size, nil)
    if CTFontGetGlyphCount(f) > 0 { return f }
    return CTFontCreateWithName("STHeitiSC-Medium" as CFString, size, nil)
}

func drawLine(_ ctx: CGContext, _ text: String, size: CGFloat, bold: Bool,
              centerX: CGFloat, topY: CGFloat, maxWidth: CGFloat, alpha: Double = 1.0) {
    if alpha <= 0.01 { return }
    let attrs: [NSAttributedString.Key: Any] = [
        kCTFontAttributeName as NSAttributedString.Key: font(size, bold: bold),
        kCTForegroundColorAttributeName as NSAttributedString.Key:
            CGColor(red: 1, green: 1, blue: 1, alpha: CGFloat(min(1, alpha))),
    ]
    let attr = NSAttributedString(string: text, attributes: attrs)
    let line = CTLineCreateWithAttributedString(attr)
    var ascent: CGFloat = 0, descent: CGFloat = 0, leading: CGFloat = 0
    let width = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))
    let textH = ascent + descent
    // CG 坐标原点在左下角：topY 是"距顶部"的距离，需要换算
    let padX: CGFloat = 18, padY: CGFloat = 12
    let boxW = min(width + padX * 2, maxWidth)
    let boxH = textH + padY * 2
    let bx = centerX - boxW / 2
    let by = CGFloat(H) - topY - boxH
    ctx.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 0.5 * CGFloat(min(1, alpha))))
    let rounded = CGPath(roundedRect: CGRect(x: bx, y: by, width: boxW, height: boxH),
                         cornerWidth: 10, cornerHeight: 10, transform: nil)
    ctx.addPath(rounded)
    ctx.fillPath()
    ctx.textPosition = CGPoint(x: centerX - width / 2, y: by + padY + descent)
    CTLineDraw(line, ctx)
}

// 单行文字宽度（用于判断是否需要缩字号）
func textWidth(_ text: String, size: CGFloat, bold: Bool) -> CGFloat {
    let attrs: [NSAttributedString.Key: Any] = [
        kCTFontAttributeName as NSAttributedString.Key: font(size, bold: bold),
    ]
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: attrs))
    var a: CGFloat = 0, d: CGFloat = 0, l: CGFloat = 0
    return CGFloat(CTLineGetTypographicBounds(line, &a, &d, &l))
}

// ---------- 程序化动态背景（助眠视频流：逐帧绘制，不读图片） ----------
// 画面全部由代码现算：柔和渐变底 + 漂移光斑 + 粒子/雨丝/波纹。
// 好处是每帧连续变化、没有图片轮播的跳切，体积也只有几百 KB。

let Wf = CGFloat(W)
let Hf = CGFloat(H)

/// 确定性伪随机：同一下标永远得到同一个数，保证渲染可重入、画面不抖。
func frand(_ i: Int) -> Double {
    var x = UInt64(bitPattern: Int64(i)) &* 6364136223846793005 &+ 1442695040888963407
    x ^= x >> 33
    x = x &* 0xff51afd7ed558ccd
    x ^= x >> 29
    return Double(x % 1_000_003) / 1_000_003.0
}

func hexc(_ hex: UInt32, _ a: Double = 1.0) -> CGColor {
    CGColor(red: CGFloat((hex >> 16) & 0xFF) / 255.0,
            green: CGFloat((hex >> 8) & 0xFF) / 255.0,
            blue: CGFloat(hex & 0xFF) / 255.0,
            alpha: CGFloat(max(0.0, min(1.0, a))))
}

/// 竖向渐变铺底（数组颜色均分）
func vgrad(_ ctx: CGContext, _ hexes: [UInt32]) {
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let g = CGGradient(colorsSpace: cs, colors: hexes.map { hexc($0) } as CFArray,
                             locations: nil) else { return }
    ctx.drawLinearGradient(g, start: CGPoint(x: 0, y: Hf), end: CGPoint(x: 0, y: 0),
                           options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
}

/// 一团柔光：中心亮、边缘化开。plusLighter 叠出"发光"感。
func glow(_ ctx: CGContext, _ x: CGFloat, _ y: CGFloat, _ r: CGFloat,
          _ hex: UInt32, _ a: Double, blend: CGBlendMode = .plusLighter) {
    guard a > 0.002, r > 1 else { return }
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let g = CGGradient(colorsSpace: cs,
                             colors: [hexc(hex, a), hexc(hex, a * 0.32), hexc(hex, 0)] as CFArray,
                             locations: [0, 0.52, 1]) else { return }
    ctx.saveGState()
    ctx.setBlendMode(blend)
    ctx.drawRadialGradient(g, startCenter: CGPoint(x: x, y: y), startRadius: 0,
                           endCenter: CGPoint(x: x, y: y), endRadius: r, options: [])
    ctx.restoreGState()
}

/// 四角压暗，把注意力收到画面中间
func vignette(_ ctx: CGContext, _ strength: Double = 0.5) {
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let g = CGGradient(colorsSpace: cs,
                             colors: [hexc(0x000000, 0), hexc(0x000000, 0),
                                      hexc(0x000000, strength)] as CFArray,
                             locations: [0, 0.55, 1]) else { return }
    let c = CGPoint(x: Wf / 2, y: Hf / 2)
    ctx.drawRadialGradient(g, startCenter: c, startRadius: 0, endCenter: c,
                           endRadius: max(Wf, Hf) * 0.80, options: [.drawsAfterEndLocation])
}

/// 竖向拉长的柔光（做极光帘幕用）
func glowTall(_ ctx: CGContext, _ cx: CGFloat, _ cy: CGFloat,
              _ rx: CGFloat, _ ry: CGFloat, _ hex: UInt32, _ a: Double) {
    guard a > 0.002, rx > 1, ry > 1 else { return }
    ctx.saveGState()
    ctx.translateBy(x: cx, y: cy)
    ctx.scaleBy(x: 1.0, y: ry / rx)
    glow(ctx, 0, 0, rx, hex, a)
    ctx.restoreGState()
}

/// 极光：三条竖向流动帘幕（上亮下淡），横向缓缓推移
func motionAurora(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x050b16, 0x081627, 0x03060d])
    let bands: [(UInt32, Double, Double)] = [
        (0x2ee6c0, 0.0, 0.30),
        (0x4a8dff, 1.9, 0.46),
        (0x9a6bff, 3.6, 0.62),
    ]
    for (bi, band) in bands.enumerated() {
        let hex = band.0
        let ph = band.1
        let baseX = band.2
        let segs = 5
        for j in 0..<segs {
            let p = Double(j) / Double(segs - 1) - 0.5   // -0.5..0.5
            // 整条帘幕横向漂移 + 自身宽窄呼吸
            let drift = 0.05 * sin(t * 0.09 + ph)
            let x = Wf * CGFloat(baseX + p * (0.34 + 0.05 * sin(t * 0.13 + ph)) + drift)
            let wave = 0.10 * sin(p * 5.0 + t * 0.28 + ph) + 0.05 * sin(p * 9.0 - t * 0.19)
            let y = Hf * CGFloat(0.52 + wave + 0.04 * sin(t * 0.11 + ph)) - Hf * CGFloat(Double(bi) * 0.02)
            let rx = Wf * CGFloat(0.11 + 0.02 * sin(p * 4.0 + t * 0.3 + ph))
            let ry = Hf * CGFloat(0.34 + 0.06 * sin(p * 2.3 + t * 0.17 + ph))
            let a = (0.12 + 0.06 * cos(Double(j) / Double(segs - 1) * 3.14))
                * (0.7 + 0.3 * sin(t * 0.21 + ph))
            glowTall(ctx, x, y, rx, ry, hex, max(0, a))
        }
    }
    glow(ctx, Wf * 0.5, Hf * 0.02, Wf * 0.9, 0x2a6fa0, 0.10)
}

/// 雨夜：冷蓝底 + 斜落雨丝 + 远处暖黄路灯
func motionRain(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x0a1120, 0x141d2c, 0x080d16])
    glow(ctx, Wf * 0.22, Hf * 0.74, Wf * 0.55, 0xffcf8a, 0.10)
    glow(ctx, Wf * 0.82, Hf * 0.88, Wf * 0.45, 0xffb570, 0.07)
    for grp in 0..<2 {
        ctx.saveGState()
        ctx.setLineCap(.round)
        ctx.setStrokeColor(hexc(0xdceaff, grp == 0 ? 0.20 : 0.09))
        ctx.setLineWidth(grp == 0 ? 1.5 : 1.0)
        ctx.beginPath()
        let n = grp == 0 ? 95 : 70
        for i in 0..<n {
            let k = grp * 5000 + i
            let sp = 620.0 + frand(k) * 640.0 + Double(grp) * 130
            let y0 = (frand(k + 31) * Double(H) + sp * t)
                .truncatingRemainder(dividingBy: Double(H) + 160) - 80
            let x0 = Wf * CGFloat(frand(k + 77)) + CGFloat(sin(t * 0.6 + frand(k) * 6.28) * 6)
            let len = CGFloat(30 + frand(k + 5) * 62)
            ctx.move(to: CGPoint(x: x0, y: Hf - CGFloat(y0)))
            ctx.addLine(to: CGPoint(x: x0 - 3, y: Hf - CGFloat(y0) - len))
        }
        ctx.strokePath()
        ctx.restoreGState()
    }
    glow(ctx, Wf * 0.5, 0, Wf * 1.1, 0x1c3a5c, 0.18)
}

/// 夜海：月亮 + 月光倒影 + 一层层推过来的涌浪
func motionOcean(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x061224, 0x0e2540, 0x050b14])
    glow(ctx, Wf * 0.68, Hf * 0.82, Wf * 0.34, 0xdfeaff, 0.20)
    glow(ctx, Wf * 0.68, Hf * 0.82, Wf * 0.075, 0xffffff, 0.60)
    ctx.saveGState()
    ctx.setFillColor(hexc(0x071a2c, 0.92))
    ctx.fill(CGRect(x: 0, y: 0, width: Wf, height: Hf * 0.50))
    ctx.restoreGState()
    // 海平线：月光把远处水面压出一条淡亮线
    glowTall(ctx, Wf * 0.68, Hf * 0.50, Wf * 0.30, Hf * 0.012, 0xbfd8ff, 0.35)
    // 月光在水面的竖直光路（越远越窄越淡）
    for i in 0..<10 {
        let d = Double(i)
        let y = Hf * CGFloat(0.02 + d * 0.05)
        glow(ctx, Wf * 0.68 + CGFloat(sin(t * 0.5 + d * 1.7) * 14), y,
             Wf * CGFloat(0.05 + d * 0.016), 0xfff0d0, max(0, 0.16 - d * 0.012))
    }
    // 涌浪：两段正弦叠加，近处振幅大、线更粗
    let rows = 12
    for i in 0..<rows {
        let d = Double(i) / Double(rows - 1)
        let baseY = Hf * CGFloat(0.02 + d * 0.48)
        let amp = 4.0 + d * d * 46.0
        let wl1 = 260.0 - d * 90.0
        let wl2 = 97.0 - d * 30.0
        let spd = 0.35 + d * 0.55
        ctx.saveGState()
        ctx.setStrokeColor(hexc(0xcde8ff, 0.05 + d * 0.10))
        ctx.setLineWidth(CGFloat(0.7 + d * 2.4))
        ctx.beginPath()
        var x: CGFloat = -10
        var first = true
        while x <= Wf + 10 {
            let xd = Double(x)
            let y = baseY + CGFloat(sin(xd / wl1 + t * spd + d * 2.0) * amp
                                    + sin(xd / wl2 - t * spd * 1.6 + d) * amp * 0.35)
            if first { ctx.move(to: CGPoint(x: x, y: y)); first = false }
            else { ctx.addLine(to: CGPoint(x: x, y: y)) }
            x += 7
        }
        ctx.strokePath()
        ctx.restoreGState()
    }
}

/// 可旋转的细长柔光（做斜射光柱用，边缘天然是软的）
func glowRot(_ ctx: CGContext, _ cx: CGFloat, _ cy: CGFloat, _ rx: CGFloat, _ ry: CGFloat,
             _ rot: CGFloat, _ hex: UInt32, _ a: Double) {
    guard a > 0.002, rx > 1, ry > 1 else { return }
    ctx.saveGState()
    ctx.translateBy(x: cx, y: cy)
    ctx.rotate(by: rot)
    ctx.scaleBy(x: 1.0, y: ry / rx)
    glow(ctx, 0, 0, rx, hex, a)
    ctx.restoreGState()
}

/// 林间：斜射光柱 + 呼吸光斑 + 飘浮尘埃
func motionForest(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x07130d, 0x10241a, 0x050c08])
    for i in 0..<3 {
        let d = Double(i)
        let bx = Wf * CGFloat(0.22 + 0.27 * d) + CGFloat(sin(t * 0.10 + d) * 24)
        for j in 0..<3 {
            let p = Double(j) / 2.0
            let x = bx + CGFloat(p) * Wf * 0.15
            let y = Hf * CGFloat(0.32 + p * 0.24)
            let rx = Wf * CGFloat(0.070 + 0.010 * sin(t * 0.2 + d))
            glowRot(ctx, x, y, rx, Hf * 0.32, -0.30, 0xd8f0b0, 0.080 * (1.0 - p * 0.42))
        }
    }
    for i in 0..<4 {
        let d = Double(i)
        let ph = d * 1.7
        glow(ctx, Wf * CGFloat(0.16 + 0.24 * d) + CGFloat(sin(t * 0.18 + ph) * 18),
             Hf * CGFloat(0.45 + 0.12 * sin(t * 0.23 + ph)),
             Wf * CGFloat(0.30 + 0.07 * sin(t * 0.15 + ph)),
             0xcaf0a0, 0.11 + 0.03 * sin(t * 0.4 + ph))
    }
    for i in 0..<60 {
        let k = i
        let x = Wf * CGFloat(frand(k)) + CGFloat(sin(t * 0.5 + frand(k + 3) * 6.28) * 14)
        let y = Hf * CGFloat(frand(k + 9)) + CGFloat(sin(t * 0.35 + frand(k) * 6.28) * 22)
        let r = CGFloat(1.2 + frand(k + 21) * 2.6)
        ctx.setFillColor(hexc(0xf2ffd8, 0.14 + 0.10 * sin(t * 0.9 + frand(k) * 6.28)))
        ctx.fillEllipse(in: CGRect(x: x, y: y, width: r, height: r))
    }
}

/// 篝火：暖橙火光呼吸 + 上升火星
func motionEmber(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x0a0604, 0x1c0e06, 0x070403])
    let flick = 0.70 + 0.14 * sin(t * 2.3) + 0.08 * sin(t * 5.1 + 1.3) + 0.05 * sin(t * 9.7)
    // 火心放在画面下三分之一处（避开底部字幕条）
    glow(ctx, Wf * 0.5, Hf * 0.34, Wf * 0.95, 0xff6a1e, 0.26 * flick)
    glow(ctx, Wf * 0.5, Hf * 0.32, Wf * 0.50, 0xffb45c, 0.30 * flick)
    glow(ctx, Wf * 0.5, Hf * 0.31, Wf * 0.20, 0xfff0c0, 0.38 * flick)
    // 火苗：一团整体起伏的火舌（多个宽椭圆重叠，不要排成栅栏）
    glowTall(ctx, Wf * 0.5, Hf * 0.305, Wf * 0.17, Hf * 0.115, 0xff8a3a, 0.30 * flick)
    for i in 0..<6 {
        let d = Double(i)
        let jit = 0.5 + 0.5 * sin(t * 2.9 + d * 2.1)
        let x = Wf * CGFloat(0.5 + (d - 2.5) * 0.030 + 0.020 * sin(t * 3.7 + d * 1.3))
        let ry = Hf * CGFloat(0.045 + 0.030 * jit + 0.012 * sin(t * 4.7 + d * 2.2))
        let rx = Wf * CGFloat(0.070 + 0.015 * sin(t * 3.1 + d * 1.7))
        glowTall(ctx, x, Hf * 0.320, rx, ry,
                 i % 2 == 0 ? 0xffd89a : 0xffa248, 0.17 * (0.55 + 0.45 * jit))
    }
    // 炭床：火苗底下一条暗红暖光
    glow(ctx, Wf * 0.5, Hf * 0.245, Wf * 0.32, 0xff7a24, 0.30 * flick)
    for i in 0..<80 {
        let k = i
        let sp = 90.0 + frand(k) * 210.0
        let life = (t * sp / Double(H) + frand(k + 13)).truncatingRemainder(dividingBy: 1.0)
        let y = Hf * 0.30 + CGFloat(life) * Hf * 0.66
        let x = Wf * CGFloat(0.5 + (frand(k + 41) - 0.5) * 0.52)
            + CGFloat(sin(t * 1.6 + frand(k) * 6.28) * 22)
        let r = CGFloat(2.2 + frand(k + 7) * 4.2) * CGFloat(1.0 - life * 0.5)
        ctx.setFillColor(hexc(frand(k + 2) > 0.45 ? 0xffc070 : 0xff7a2a,
                              max(0, 0.95 * (1.0 - life * 0.95))))
        ctx.fillEllipse(in: CGRect(x: x, y: y, width: r, height: r))
        if r > 4.0 && life < 0.45 {
            glow(ctx, x + r / 2, y + r / 2, r * 4.5, 0xff8a3a, 0.12 * (1.0 - life * 2.2))
        }
    }
}

/// 星夜：银河柔光 + 闪烁星点 + 偶尔一颗流星
func motionNight(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x02040c, 0x0a1226, 0x040713])
    for i in 0..<7 {
        let p = Double(i) / 6.0
        glow(ctx, Wf * CGFloat(0.15 + p * 0.72), Hf * CGFloat(0.60 + p * 0.30),
             Wf * 0.44, i % 2 == 0 ? 0x5a7ad0 : 0x8f7ad0, 0.075)
    }
    for i in 0..<150 {
        let k = i
        let tw = 0.35 + 0.65 * pow(max(0, sin(t * (0.6 + frand(k) * 2.2) + frand(k + 3) * 6.28)), 2)
        let x = Wf * CGFloat(frand(k + 11)) + CGFloat(sin(t * 0.05 + frand(k) * 6.28) * 3)
        let y = Hf * CGFloat(frand(k + 23))
        let r = CGFloat(0.9 + frand(k + 5) * 2.4)
        ctx.setFillColor(hexc(frand(k + 17) > 0.75 ? 0xcfe0ff : 0xffffff, 0.55 * tw))
        ctx.fillEllipse(in: CGRect(x: x, y: y, width: r, height: r))
    }
    // 流星：9 秒一轮，划过 2 秒
    let p = t.truncatingRemainder(dividingBy: 9.0) / 2.2
    if p >= 1 { return }
    let sx = Wf * 0.12 + CGFloat(p) * Wf * 0.55
    let sy = Hf * 0.92 - CGFloat(p) * Hf * 0.30
    ctx.saveGState()
    ctx.setStrokeColor(hexc(0xffffff, 0.55 * (1 - p)))
    ctx.setLineWidth(1.6)
    ctx.setLineCap(.round)
    ctx.beginPath()
    ctx.move(to: CGPoint(x: sx, y: sy))
    ctx.addLine(to: CGPoint(x: sx - 90, y: sy + 42))
    ctx.strokePath()
    ctx.restoreGState()
}

/// 晨雾：几条横向雾带交错漂移
func motionMist(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x0f181e, 0x22303a, 0x0b1216])
    let span = Double(W) * 1.6
    for i in 0..<6 {
        let d = Double(i)
        let dir = i % 2 == 0 ? 1.0 : -1.0
        var x = (frand(i * 7) * span + dir * (8.0 + d * 4.0) * t)
            .truncatingRemainder(dividingBy: span)
        if x < 0 { x += span }
        glowRot(ctx, CGFloat(x) - Wf * 0.3,
                Hf * CGFloat(0.20 + d * 0.12 + 0.04 * sin(t * 0.2 + d)),
                Wf * CGFloat(0.60 + 0.10 * sin(d)),
                Hf * CGFloat(0.085 + 0.030 * abs(sin(d * 1.7))), 0,
                0xdfeaf2, 0.10 + 0.030 * sin(t * 0.15 + d))
    }
    glow(ctx, Wf * 0.5, Hf * 0.02, Wf * 0.9, 0xbcd6e6, 0.12)
}

/// 落雪：冷蓝夜色 + 大小不一的飘雪
func motionSnow(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x0a1220, 0x172438, 0x070d17])
    glow(ctx, Wf * 0.5, Hf * 0.98, Wf * 1.0, 0x4a6f9c, 0.16)
    // 近景大雪花（虚化的）
    for i in 0..<18 {
        let k = 900 + i
        let sp = 55.0 + frand(k) * 60.0
        let raw = (frand(k + 31) * Double(H) + sp * t).truncatingRemainder(dividingBy: Double(H))
        let x = Wf * CGFloat(frand(k + 3)) + CGFloat(sin(t * 0.3 + frand(k) * 6.28) * 26)
        let r = CGFloat(9 + frand(k + 9) * 13)
        glow(ctx, x, Hf - CGFloat(raw), r, 0xd8ecff, 0.10 + frand(k + 5) * 0.10)
    }
    // 中远景雪点
    for i in 0..<130 {
        let k = i
        let sp = 30.0 + frand(k) * 80.0
        let raw = (frand(k + 31) * Double(H) + sp * t).truncatingRemainder(dividingBy: Double(H))
        let x = Wf * CGFloat(frand(k + 3))
            + CGFloat(sin(t * (0.4 + frand(k) * 0.8) + frand(k) * 6.28) * (10 + frand(k) * 22))
        let r = CGFloat(1.8 + frand(k + 9) * 4.0)
        ctx.setFillColor(hexc(0xffffff, 0.35 + frand(k + 5) * 0.45))
        ctx.fillEllipse(in: CGRect(x: x, y: Hf - CGFloat(raw), width: r, height: r))
    }
}

/// 晨光/余晖：暖橙紫的柔和天光，地平线一条亮带
func motionDawn(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x0f0a16, 0x2a1a2c, 0x0a0710])
    glow(ctx, Wf * 0.5, Hf * 0.28, Wf * 1.05, 0xff8a46, 0.20 + 0.03 * sin(t * 0.16))
    glow(ctx, Wf * 0.5, Hf * 0.26, Wf * 0.55, 0xffcf8e, 0.22)
    // 地平线亮带
    glowRot(ctx, Wf * 0.5, Hf * 0.26, Wf * 0.75, Hf * 0.022, 0, 0xffd6a0, 0.30)
    // 云带
    for i in 0..<4 {
        let d = Double(i)
        let ph = d * 1.4
        glowRot(ctx, Wf * CGFloat(0.24 + 0.18 * d) + CGFloat(sin(t * 0.09 + ph) * 30),
                Hf * CGFloat(0.42 + 0.10 * sin(t * 0.13 + ph)),
                Wf * 0.45, Hf * CGFloat(0.045 + 0.02 * sin(d * 2.1)), 0,
                i % 2 == 0 ? 0xffb070 : 0xc98aa0, 0.075)
    }
    glow(ctx, Wf * 0.5, Hf * 0.98, Wf * 0.9, 0x2a1830, 0.30)
}

/// 烛光：一支蜡烛的暖黄火焰在暗处轻抖
func motionCandle(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x0a0806, 0x14110b, 0x060404])
    let jx = CGFloat(sin(t * 2.7) * 5 + sin(t * 7.3) * 2)
    let jy = CGFloat(sin(t * 3.9) * 4 + sin(t * 9.1) * 1.5)
    let breathe = 0.85 + 0.15 * sin(t * 1.9)
    // 大面积弱光晕
    glow(ctx, Wf * 0.5 + jx, Hf * 0.44 + jy, Wf * 0.80, 0xff8a30, 0.13 * breathe)
    glow(ctx, Wf * 0.5 + jx, Hf * 0.43 + jy, Wf * 0.26, 0xffb45a, 0.20 * breathe)
    // 焰体（竖长）
    glowTall(ctx, Wf * 0.5 + jx, Hf * 0.435 + jy, Wf * 0.050, Hf * 0.085,
             0xfff0b8, 0.42 * breathe)
    // 焰心
    glow(ctx, Wf * 0.5 + jx, Hf * 0.425 + jy, Wf * 0.030, 0xfffdf0, 0.55 * breathe)
    // 桌面一点反光
    glowRot(ctx, Wf * 0.5, Hf * 0.10, Wf * 0.30, Hf * 0.035, 0, 0x8a4a18, 0.10)
}

/// 水面涟漪：一圈圈慢慢荡开的同心圆
func motionRipple(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x050a12, 0x0b1824, 0x04080e])
    glow(ctx, Wf * 0.5, Hf * 0.62, Wf * 0.95, 0x1b3a56, 0.30)
    glow(ctx, Wf * 0.5, Hf * 0.95, Wf * 0.6, 0x2a5478, 0.12)
    for i in 0..<10 {
        let period = 4.5 + frand(i) * 3.0
        let ph = frand(i + 11)
        let prog = ((t / period) + ph).truncatingRemainder(dividingBy: 1.0)
        let cx = Wf * CGFloat(0.20 + frand(i + 3) * 0.60)
        let cy = Hf * CGFloat(0.06 + frand(i + 7) * 0.30)
        let r = Wf * CGFloat(0.025 + prog * 0.34)
        let a = 0.18 * (1.0 - prog) * (1.0 - prog)
        if a < 0.003 { continue }
        ctx.saveGState()
        ctx.setStrokeColor(hexc(0xcfe6ff, a))
        ctx.setLineWidth(CGFloat(1.0 + prog * 2.0))
        ctx.strokeEllipse(in: CGRect(x: cx - r, y: cy - r * 0.22,
                                     width: r * 2, height: r * 0.44))
        ctx.restoreGState()
    }
    // 缓慢流动的水面亮带
    for i in 0..<4 {
        let d = Double(i)
        glowRot(ctx, Wf * CGFloat(0.2 + 0.2 * d) + CGFloat(sin(t * 0.10 + d) * 40),
                Hf * CGFloat(0.25 + d * 0.17), Wf * 0.34, Hf * 0.035, 0,
                0x9fc4e0, 0.05)
    }
}

/// 云海：一层层云带在天光里缓慢流动
func motionClouds(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x0e1622, 0x243244, 0x121a24])
    glow(ctx, Wf * 0.5, Hf * 0.86, Wf * 0.95, 0xffc890, 0.20)
    glow(ctx, Wf * 0.5, Hf * 0.90, Wf * 0.50, 0xffe0b0, 0.20)
    // 星点（高处）
    for i in 0..<40 {
        let k = 400 + i
        let tw = 0.4 + 0.6 * pow(max(0, sin(t * (0.5 + frand(k) * 1.6) + frand(k + 3) * 6.28)), 2)
        ctx.setFillColor(hexc(0xffffff, 0.35 * tw))
        ctx.fillEllipse(in: CGRect(x: Wf * CGFloat(frand(k + 11)), y: Hf * CGFloat(0.62 + frand(k + 23) * 0.34),
                                   width: CGFloat(1.2 + frand(k + 5) * 2.0),
                                   height: CGFloat(1.2 + frand(k + 5) * 2.0)))
    }
    // 云团：一节节错落推过去，越靠下越亮越厚
    let span = Double(W) * 2.2
    for i in 0..<14 {
        let d = Double(i % 7) / 6.0
        let speed = 5.0 + (1.0 - d) * 13.0
        var x = (frand(i * 13) * span + speed * t).truncatingRemainder(dividingBy: span)
        if x < 0 { x += span }
        let cy = Hf * CGFloat(0.10 + d * 0.58 + 0.02 * sin(t * 0.11 + Double(i)))
        let rx = Wf * CGFloat(0.16 + frand(i + 2) * 0.22)
        let ry = Hf * CGFloat(0.055 + d * 0.055 + frand(i + 5) * 0.03)
        let alpha = 0.07 + d * 0.09
        glowRot(ctx, CGFloat(x) - Wf * 0.3, cy, rx, ry, 0, 0xdce6f2, alpha)
    }
    glow(ctx, Wf * 0.5, Hf * 0.02, Wf * 1.0, 0x2a3a4a, 0.35)
}

/// 萤火虫：暗林里一小片飘动的光点
func motionFirefly(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x050d08, 0x0d1c13, 0x040906])
    // 林影：几条模糊暗带
    for i in 0..<3 {
        let d = Double(i)
        glowRot(ctx, Wf * CGFloat(0.2 + 0.3 * d), Hf * CGFloat(0.5 + 0.1 * sin(d)),
                Wf * 0.30, Hf * 0.55, -0.15, 0x16301e, 0.35)
    }
    for i in 0..<18 {
        let k = i
        let ph = frand(k) * 6.28
        let sp1 = 0.18 + frand(k + 5) * 0.28
        let sp2 = 0.13 + frand(k + 9) * 0.22
        let x = Wf * CGFloat(0.12 + frand(k + 13) * 0.76)
            + CGFloat(sin(t * sp1 + ph) * 60 + sin(t * sp2 * 2.1 + ph) * 18)
        let y = Hf * CGFloat(0.18 + frand(k + 17) * 0.62)
            + CGFloat(cos(t * sp2 + ph * 1.7) * 45)
        // 闪烁：慢呼吸 + 快微闪
        let bl = pow(max(0, sin(t * (0.5 + frand(k + 21) * 0.9) + ph)), 2.2)
        let a = 0.25 + 0.75 * bl
        glow(ctx, x, y, CGFloat(20 + frand(k + 3) * 18), 0xcaff6a, 0.38 * a)
        ctx.setFillColor(hexc(0xf6ffc8, 0.92 * a))
        let r = CGFloat(3.2 + frand(k + 7) * 2.6)
        ctx.fillEllipse(in: CGRect(x: x, y: y, width: r, height: r))
    }
}

/// 落叶/花瓣：暖色叶片旋转飘落
func motionPetals(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x180f08, 0x2a1c11, 0x0c0705])
    glow(ctx, Wf * 0.5, Hf * 0.92, Wf * 1.0, 0xffa860, 0.13)
    glow(ctx, Wf * 0.5, Hf * 0.95, Wf * 0.5, 0xffd0a0, 0.14)
    let dH = Double(H)
    for i in 0..<22 {
        let k = i
        let sp = 38.0 + frand(k) * 66.0
        let raw = (frand(k + 31) * dH + sp * t).truncatingRemainder(dividingBy: dH)
        let sway = sin(t * (0.5 + frand(k) * 0.7) + frand(k) * 6.28)
        let x = Wf * CGFloat(frand(k + 3)) + CGFloat(sway * 40)
        let y = Hf - CGFloat(raw)
        let rot = CGFloat(t * (0.6 + frand(k + 11) * 1.4) + frand(k) * 6.28)
        let w = CGFloat(20 + frand(k + 9) * 18)
        let h = CGFloat(10 + frand(k + 13) * 9)
        let hue = frand(k + 17)
        let col: UInt32 = hue > 0.66 ? 0xe0a070 : (hue > 0.33 ? 0xd08050 : 0xf0c090)
        ctx.saveGState()
        ctx.translateBy(x: x, y: y)
        ctx.rotate(by: rot)
        ctx.setFillColor(hexc(col, 0.58 + frand(k + 19) * 0.34))
        ctx.fillEllipse(in: CGRect(x: -w / 2, y: -h / 2, width: w, height: h))
        ctx.restoreGState()
    }
}


/// 雷雨：厚重乌云翻滚 + 密集斜雨 + 偶发闪电把云层照亮
func motionStorm(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x04070d, 0x0e1620, 0x03050a])

    // 乌云：一大片翻涌的暗云压在画面上方
    let span = Double(W) * 1.9
    for i in 0..<14 {
        let d = Double(i)
        var x = (frand(i * 17 + 3) * span + (9.0 + d * 1.4) * t).truncatingRemainder(dividingBy: span)
        if x < 0 { x += span }
        let cy = Hf * CGFloat(0.86 + 0.10 * sin(t * 0.10 + d * 1.3))
        let r = Wf * CGFloat(0.24 + frand(i + 31) * 0.22)
        glowRot(ctx, CGFloat(x) - Wf * 0.40, cy, r, r * 0.46, 0,
                i % 3 == 0 ? 0x54677f : 0x38485c, 0.34)
    }
    // 云底一线微光
    glowRot(ctx, Wf * 0.5, Hf * 0.665, Wf * 1.1, Hf * 0.035, 0, 0x5a6c84, 0.12)
    // 地面：积水反光（雨丝和闪电交给元素层，避免叠两遍）
    glowRot(ctx, Wf * 0.5, Hf * 0.015, Wf * 1.0, Hf * 0.05, 0, 0x2a4a68, 0.22)
}

/// 火车车窗：近处电线杆飞速掠过，远处田野灯火缓移，玻璃带反光，车身轻微晃
func spanX4() -> CGFloat { return Wf * 0.46 }

func motionTrain(_ ctx: CGContext, _ t: Double) {
    // 车厢晃动
    let shakeX = CGFloat(sin(t * 2.3) * 2.4 + sin(t * 5.7) * 1.0)
    let shakeY = CGFloat(sin(t * 1.7) * 2.8 + sin(t * 3.9) * 1.2)
    ctx.saveGState()
    ctx.translateBy(x: shakeX, y: shakeY)

    vgrad(ctx, [0x05090f, 0x0f1c26, 0x070c11])

    // 远处地平线微光
    glowRot(ctx, Wf * 0.5, Hf * 0.27, Wf * 1.4, Hf * 0.12, 0, 0x2e5a78, 0.30)
    glowRot(ctx, Wf * 0.5, Hf * 0.245, Wf * 1.0, Hf * 0.045, 0, 0xffb877, 0.10)

    // 远山：极慢移动
    for i in 0..<5 {
        let d = Double(i)
        let x = Wf * CGFloat(0.02 + 0.24 * d) - CGFloat((t * 4.0).truncatingRemainder(dividingBy: 520))
        glowRot(ctx, x, Hf * CGFloat(0.235 + 0.012 * d), Wf * 0.34, Hf * 0.048, 0, 0x1a2c3a, 0.60)
    }

    // 远处村镇灯火
    for i in 0..<34 {
        let k = i
        let speed = 11.0 + frand(k) * 16.0
        var x = (frand(k + 3) * (Double(W) + 80) - speed * t).truncatingRemainder(dividingBy: Double(W) + 80)
        if x < 0 { x += Double(W) + 80 }
        let y = Hf * CGFloat(0.245 + frand(k + 9) * 0.075)
        let b = 0.45 + 0.55 * abs(sin(t * 0.6 + frand(k) * 6.28))
        glow(ctx, CGFloat(x) - 40, y, CGFloat(10 + frand(k + 5) * 14), 0xffcf8a, 0.20 * b)
    }

    // 中景树影：加速后退
    for i in 0..<14 {
        let k = i
        let speed = 170.0 + frand(k) * 120.0
        let span2 = Double(W) + 300
        var x = (frand(k + 13) * span2 - speed * t).truncatingRemainder(dividingBy: span2)
        if x < 0 { x += span2 }
        glowRot(ctx, CGFloat(x) - 150, Hf * CGFloat(0.155 + frand(k + 21) * 0.075),
                Wf * CGFloat(0.055 + frand(k + 33) * 0.05),
                Hf * CGFloat(0.075 + frand(k + 41) * 0.05), 0, 0x060d12, 0.68)
    }

    // 田野：地平线下方压暗（下方是近处的田，不是空的）
    glowRot(ctx, Wf * 0.5, Hf * 0.13, Wf * 1.3, Hf * 0.20, 0, 0x05090d, 0.72)
    // 田里的零星灯（远处农舍）
    for i in 0..<12 {
        let k = i + 900
        let sp3 = 420.0 + frand(k) * 260.0
        let span4 = Double(W) + 200
        var x = (frand(k + 7) * span4 - sp3 * t).truncatingRemainder(dividingBy: span4)
        if x < 0 { x += span4 }
        let b = 0.5 + 0.5 * abs(sin(t * 0.9 + frand(k) * 6.28))
        glow(ctx, CGFloat(x) - 100, Hf * CGFloat(0.09 + frand(k + 13) * 0.16),
             CGFloat(12 + frand(k + 19) * 16), 0xffc48a, 0.18 * b)
    }
    // 掠过的田垄：横向快速移动的暗条
    for i in 0..<12 {
        let k = i + 300
        let speed = 620.0 + frand(k) * 380.0
        let sp2 = Double(W) + 260
        var x = (frand(k + 17) * sp2 - speed * t).truncatingRemainder(dividingBy: sp2)
        if x < 0 { x += sp2 }
        glowRot(ctx, CGFloat(x) - 130, Hf * CGFloat(0.04 + frand(k + 23) * 0.11),
                Wf * CGFloat(0.10 + frand(k + 29) * 0.10), Hf * 0.012, 0, 0x0a1016, 0.55)
    }
    for i in 0..<10 {
        let k = i
        let speed = 900.0 + frand(k) * 500.0
        let span3 = Double(W) + 200
        var x = (frand(k + 51) * span3 - speed * t).truncatingRemainder(dividingBy: span3)
        if x < 0 { x += span3 }
        glowRot(ctx, CGFloat(x) - 100, Hf * CGFloat(0.055 + frand(k + 61) * 0.03),
                Wf * 0.05, Hf * 0.012, 0, 0x8fa8b8, 0.10)
    }

    // 近景电线杆：等距、统一飞速掠过
    let spacing = Wf * 0.33
    let nPole = 7
    let total = spacing * CGFloat(nPole)
    let poleSpeed = CGFloat(1080.0)
    let offset = CGFloat(t) * poleSpeed
    for i in 0..<nPole {
        var x = (CGFloat(i) * spacing - offset).truncatingRemainder(dividingBy: total)
        if x < 0 { x += total }
        x -= spacing * 0.4
        let px = x

        // 电线（先画，压在杆子下面）：两根下垂弧线，连到下一根杆
        ctx.saveGState()
        ctx.setStrokeColor(hexc(0x04070a, 0.90))
        ctx.setLineWidth(1.8)
        for w in 0..<2 {
            let yTop = Hf * (0.700 + CGFloat(w) * 0.052)
            ctx.beginPath()
            ctx.move(to: CGPoint(x: px, y: yTop))
            ctx.addQuadCurve(to: CGPoint(x: px + spacing, y: yTop),
                             control: CGPoint(x: px + spacing / 2, y: yTop - Hf * 0.055))
            ctx.strokePath()
        }
        ctx.restoreGState()

        // 速度残影（拖在后面的淡影，制造快到模糊的感觉）
        ctx.setFillColor(hexc(0x0a1420, 0.22))
        ctx.fill(CGRect(x: px + 9, y: Hf * 0.295, width: 7, height: Hf * 0.50))
        ctx.setFillColor(hexc(0x0a1420, 0.12))
        ctx.fill(CGRect(x: px + 20, y: Hf * 0.295, width: 5, height: Hf * 0.50))
        // 杆身：从地平线处竖起，不是从画面底边穿上来
        ctx.setFillColor(hexc(0x03060a, 0.95))
        ctx.fill(CGRect(x: px - 5, y: Hf * 0.295, width: 10, height: Hf * 0.50))
        // 杆基（地平线上一点点）
        ctx.fill(CGRect(x: px - 9, y: Hf * 0.295, width: 18, height: 5))
        // 横担
        ctx.fill(CGRect(x: px - 36, y: Hf * 0.700, width: 72, height: 4.8))
        ctx.fill(CGRect(x: px - 26, y: Hf * 0.752, width: 52, height: 3.8))
        // 绝缘子
        for j in 0..<3 {
            ctx.setFillColor(hexc(0x22303e, 0.92))
            ctx.fillEllipse(in: CGRect(x: px - 38 + CGFloat(j) * 27, y: Hf * 0.710,
                                       width: 7.5, height: 7.5))
        }
        // 杆身顶端封口
        ctx.setFillColor(hexc(0x03060a, 0.95))
        ctx.fill(CGRect(x: px - 4, y: Hf * 0.752, width: 8, height: Hf * 0.30))
    }

    // 近景：路基旁的大块树影/建筑影子，极快掠过（速度感主要靠这个）
    for i in 0..<6 {
        let k = i + 700
        let sp4 = 1750.0 + frand(k) * 900.0
        let span5 = Double(W) + 520
        var x = (frand(k + 3) * span5 - sp4 * t).truncatingRemainder(dividingBy: span5)
        if x < 0 { x += span5 }
        // 用柔边椭圆代替硬矩形，才是"掠过的树影/墙影"，不是黑积木
        let wBlk = Wf * CGFloat(0.14 + frand(k + 11) * 0.16)
        let hBlk = Hf * CGFloat(0.16 + frand(k + 17) * 0.20)
        let cyBlk = Hf * CGFloat(0.02 + frand(k + 29) * 0.22)
        glowRot(ctx, CGFloat(x) - 260, cyBlk, wBlk, hBlk, 0, 0x02060a, 0.55)
        glowRot(ctx, CGFloat(x) - 260 + wBlk * 0.5, cyBlk + hBlk * 0.4,
                wBlk * 0.7, hBlk * 0.7, 0, 0x02060a, 0.40)
    }

    // 路灯扫过：每几秒一道暖光横向掠过
    for i in 0..<3 {
        let per = 3.4 + Double(i) * 1.7
        let ph2 = ((t + Double(i) * 1.3) / per).truncatingRemainder(dividingBy: 1.0)
        let sx = Wf * CGFloat(1.2 - ph2 * 1.7)
        let a = 0.20 * sin(ph2 * Double.pi)
        if a > 0.005 {
            glow(ctx, sx, Hf * CGFloat(0.30 + 0.05 * Double(i)), Wf * 0.16, 0xffcf94, a)
            glow(ctx, sx, Hf * CGFloat(0.30 + 0.05 * Double(i)), Wf * 0.05, 0xfff2d8, a * 1.4)
        }
    }

    // 玻璃反光
    ctx.saveGState()
    ctx.setFillColor(hexc(0xe6f4ff, 0.05))
    ctx.beginPath()
    ctx.move(to: CGPoint(x: -Wf * 0.15, y: Hf * 0.60))
    ctx.addLine(to: CGPoint(x: Wf * 0.34, y: Hf))
    ctx.addLine(to: CGPoint(x: Wf * 0.52, y: Hf))
    ctx.addLine(to: CGPoint(x: Wf * 0.06, y: Hf * 0.56))
    ctx.closePath()
    ctx.fillPath()
    ctx.restoreGState()

    ctx.restoreGState()

    // 车窗框：上下左右压暗，形成"往外看"的框
    let cs = CGColorSpaceCreateDeviceRGB()
    let frameCols = [hexc(0x000000, 0.86), hexc(0x000000, 0.0),
                     hexc(0x000000, 0.0), hexc(0x000000, 0.88)] as CFArray
    if let g = CGGradient(colorsSpace: cs, colors: frameCols, locations: [0, 0.16, 0.84, 1]) {
        ctx.saveGState()
        ctx.drawLinearGradient(g, start: CGPoint(x: 0, y: 0),
                               end: CGPoint(x: 0, y: Hf), options: [])
        ctx.restoreGState()
    }
    glowRot(ctx, 0, Hf * 0.5, Wf * 0.12, Hf * 1.1, 0, 0x000000, 0.62)
    glowRot(ctx, Wf, Hf * 0.5, Wf * 0.12, Hf * 1.1, 0, 0x000000, 0.62)
}

/// 瀑布：水帘高速下坠 + 底部白沫翻腾 + 上升水汽
func motionWaterfall(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x03090c, 0x0b1e24, 0x03070a])

    // 两侧岩壁：暗色竖块，把画面框成一条峡谷
    // 左右岩壁：实心暗块，把画面夹成一条峡谷
    ctx.setFillColor(hexc(0x040a0d, 0.96))
    ctx.fill(CGRect(x: -10, y: -10, width: Wf * 0.155 + 10, height: Hf + 20))
    ctx.fill(CGRect(x: Wf * 0.845, y: -10, width: Wf * 0.155 + 10, height: Hf + 20))
    // 岩壁边缘一点点水汽高光，别是硬切
    glowRot(ctx, Wf * 0.155, Hf * 0.45, Wf * 0.05, Hf * 0.9, 0, 0x0a1a20, 0.55)
    glowRot(ctx, Wf * 0.845, Hf * 0.45, Wf * 0.05, Hf * 0.9, 0, 0x0a1a20, 0.55)

    // 顶部岩檐
    glowRot(ctx, Wf * 0.5, Hf * 1.03, Wf * 0.95, Hf * 0.085, 0, 0x071114, 0.88)
    for i in 0..<6 {
        let d = Double(i)
        glowRot(ctx, Wf * CGFloat(0.06 + 0.18 * d), Hf * CGFloat(1.0 - 0.012 * d),
                Wf * 0.16, Hf * 0.035, 0.1, 0x0a1418, 0.7)
    }

    // 水幕：横向中亮边虚（这是关键，只做上下渐变会渲成一块平板）
    let csB = CGColorSpaceCreateDeviceRGB()
    let bodyRect = CGRect(x: Wf * 0.13, y: Hf * 0.04, width: Wf * 0.74, height: Hf * 0.93)
    ctx.saveGState()
    ctx.clip(to: bodyRect)
    let bodyCols = [hexc(0x9fc4d8, 0.0), hexc(0xb8dcee, 0.10),
                    hexc(0xe6f7ff, 0.26), hexc(0xffffff, 0.34),
                    hexc(0xe6f7ff, 0.26), hexc(0xa8cade, 0.10),
                    hexc(0x8fb4c8, 0.0)] as CFArray
    if let g = CGGradient(colorsSpace: csB, colors: bodyCols,
                          locations: [0, 0.16, 0.34, 0.5, 0.66, 0.84, 1]) {
        // 横向：中间最亮，两边化到透明
        ctx.drawLinearGradient(g, start: CGPoint(x: bodyRect.minX, y: 0),
                               end: CGPoint(x: bodyRect.maxX, y: 0), options: [])
    }
    ctx.restoreGState()

    let fallSpan = Double(H) * 1.05
    for i in 0..<78 {
        let k = i
        let x = Wf * CGFloat(0.13 + 0.74 * frand(k + 7))
        let w = CGFloat(2.5 + frand(k + 13) * 7.5)
        let sp = 820.0 + frand(k + 19) * 700.0
        let topRaw = (frand(k + 23) * fallSpan + sp * t).truncatingRemainder(dividingBy: fallSpan)
        let top = Hf * 0.965 - CGFloat(topRaw)
        let h = Hf * CGFloat(0.13 + frand(k + 29) * 0.32)
        let a = 0.07 + 0.15 * frand(k + 31)
        ctx.setFillColor(hexc(0xffffff, a))
        ctx.fill(CGRect(x: x - w / 2, y: top - h, width: w, height: h))
    }

    // 上下方向的亮度（上淡、中亮、底亮），叠在已经横向衰减过的水体上
    let waterRect = bodyRect
    ctx.saveGState()
    ctx.clip(to: waterRect)
    let csW = CGColorSpaceCreateDeviceRGB()
    let wcols = [hexc(0x000000, 0.0), hexc(0x000000, 0.0),
                 hexc(0xffffff, 0.0), hexc(0xffffff, 0.10)] as CFArray
    if let g = CGGradient(colorsSpace: csW, colors: wcols, locations: [0, 0.35, 0.72, 1]) {
        ctx.drawLinearGradient(g, start: CGPoint(x: 0, y: Hf),
                               end: CGPoint(x: 0, y: 0), options: [])
    }
    ctx.restoreGState()

    // 中间水芯：一条更亮更窄的竖直亮带，集中下落的水
    let coreRect = CGRect(x: Wf * 0.40, y: Hf * 0.03, width: Wf * 0.20, height: Hf * 0.94)
    ctx.saveGState()
    ctx.clip(to: coreRect)
    let csC = CGColorSpaceCreateDeviceRGB()
    let coreCols = [hexc(0xeaf9ff, 0.12), hexc(0xffffff, 0.30),
                    hexc(0xffffff, 0.34), hexc(0xf0fbff, 0.26)] as CFArray
    if let g = CGGradient(colorsSpace: csC, colors: coreCols, locations: [0, 0.4, 0.75, 1]) {
        ctx.drawLinearGradient(g, start: CGPoint(x: Wf * 0.40, y: 0),
                               end: CGPoint(x: Wf * 0.60, y: 0), options: [])
    }
    ctx.restoreGState()

    // 底部飞溅的水花点
    for i in 0..<40 {
        let k = i + 2000
        let sp5 = 300.0 + frand(k) * 420.0
        let life = (t * sp5 / Double(H) * 0.5 + frand(k + 3)).truncatingRemainder(dividingBy: 1.0)
        let x = Wf * CGFloat(0.12 + 0.76 * frand(k + 11))
        let y = Hf * CGFloat(0.02 + life * 0.09)
        ctx.setFillColor(hexc(0xffffff, 0.30 * (1.0 - life)))
        let r = CGFloat(2.0 + frand(k + 5) * 3.4)
        ctx.fillEllipse(in: CGRect(x: x, y: y, width: r, height: r))
    }

    // 底部白沫：厚厚一层翻滚的白
    for i in 0..<14 {
        let d = Double(i)
        let ph = d * 1.1
        let cx = Wf * CGFloat(0.10 + 0.80 * frand(i + 91)) + CGFloat(sin(t * 0.62 + ph) * 30)
        let cy = Hf * CGFloat(0.03 + 0.06 * frand(i + 7)) + CGFloat(sin(t * 0.85 + ph) * 6)
        let r = Wf * CGFloat(0.13 + 0.14 * frand(i + 23))
        glow(ctx, cx, cy, r, 0xffffff, 0.30 + 0.12 * sin(t * 0.8 + ph))
    }
    glowRot(ctx, Wf * 0.5, Hf * 0.02, Wf * 0.90, Hf * 0.05, 0, 0xffffff, 0.22)

    // 上升水汽
    for i in 0..<18 {
        let k = i
        let sp = 65.0 + frand(k) * 85.0
        let raw = (frand(k + 31) * Double(H) * 0.45 + sp * t).truncatingRemainder(dividingBy: Double(H) * 0.5)
        let x = Wf * CGFloat(0.18 + 0.64 * frand(k + 3)) + CGFloat(sin(t * 0.55 + frand(k) * 6.28) * 34)
        let fade = 1.0 - Double(raw) / (Double(H) * 0.5)
        glow(ctx, x, Hf * 0.10 + CGFloat(raw), CGFloat(20 + frand(k + 5) * 26),
             0xd8f2ff, 0.075 * fade)
    }
}

// ======================= 乡村院落（底景） =======================
// 远山、屋脊、篱笆、月光。给公鸡/狗/飞鸟这类"具象元素"一个能落脚的场景。
func ridge(_ ctx: CGContext, _ baseY: CGFloat, _ amp: CGFloat, _ hex: UInt32,
           _ alpha: Double, _ seed: Int, _ steps: Int) {
    ctx.saveGState()
    ctx.setFillColor(hexc(hex, alpha))
    ctx.beginPath()
    ctx.move(to: CGPoint(x: 0, y: baseY - amp))
    for i in 0...steps {
        let x = Wf * CGFloat(i) / CGFloat(steps)
        let h = amp * CGFloat(0.30 + 0.70 * frand(seed + i * 3))
        ctx.addLine(to: CGPoint(x: x, y: baseY + h * 0.85))
    }
    ctx.addLine(to: CGPoint(x: Wf, y: baseY - amp))
    ctx.closePath()
    ctx.fillPath()
    ctx.restoreGState()
}

func motionVillage(_ ctx: CGContext, _ t: Double) {
    vgrad(ctx, [0x070b14, 0x14202f, 0x070b12])
    // 星
    for i in 0..<80 {
        let k = 3000 + i
        let tw = 0.35 + 0.65 * pow(max(0, sin(t * (0.4 + frand(k) * 1.4) + frand(k + 3) * 6.28)), 2)
        ctx.setFillColor(hexc(0xffffff, 0.30 * tw))
        let r = CGFloat(1.0 + frand(k + 5) * 1.8)
        ctx.fillEllipse(in: CGRect(x: Wf * CGFloat(frand(k + 11)),
                                   y: Hf * CGFloat(0.42 + frand(k + 23) * 0.52),
                                   width: r, height: r))
    }
    // 月亮 + 月晕
    let mx = Wf * 0.78, my = Hf * 0.79
    glow(ctx, mx, my, Wf * 0.46, 0x9fc0e8, 0.13)
    glow(ctx, mx, my, Wf * 0.100, 0xe8f2ff, 0.34)
    glow(ctx, mx, my, Wf * 0.054, 0xffffff, 0.80)
    // 地平线一层月光雾
    glowRot(ctx, Wf * 0.55, Hf * 0.315, Wf * 1.3, Hf * 0.075, 0, 0x6f8fb4, 0.16)
    // 远山
    ridge(ctx, Hf * 0.315, Hf * 0.080, 0x16243a, 0.80, 91, 9)
    ridge(ctx, Hf * 0.295, Hf * 0.055, 0x0b131f, 0.95, 41, 7)
    // 院子地面（比后面亮一点，剪影才立得住）
    ctx.setFillColor(hexc(0x101a26, 1.0))
    ctx.fill(CGRect(x: 0, y: 0, width: Wf, height: Hf * 0.055))
    glowRot(ctx, Wf * 0.62, Hf * 0.045, Wf * 0.85, Hf * 0.035, 0, 0x4a6a92, 0.22)
    // 屋脊剪影
    let hx1 = Wf * 0.40, eave = Hf * 0.200, peakY = Hf * 0.290
    ctx.setFillColor(hexc(0x03060b, 1.0))
    ctx.beginPath()
    ctx.move(to: CGPoint(x: 0, y: 0))
    ctx.addLine(to: CGPoint(x: 0, y: eave))
    ctx.addLine(to: CGPoint(x: hx1 * 0.5, y: peakY))
    ctx.addLine(to: CGPoint(x: hx1, y: eave))
    ctx.addLine(to: CGPoint(x: hx1, y: 0))
    ctx.closePath()
    ctx.fillPath()
    // 烟囱
    ctx.fill(CGRect(x: hx1 * 0.70, y: eave + Hf * 0.050, width: Wf * 0.019, height: Hf * 0.052))
    // 一扇亮着的窗（乡村夜里的那点人味）
    ctx.setFillColor(hexc(0x2a3550, 0.55))
    ctx.fill(CGRect(x: hx1 * 0.28, y: eave * 0.42, width: Wf * 0.052, height: Hf * 0.038))
    // 篱笆：竖条 + 两道横杆
    ctx.setFillColor(hexc(0x05090f, 1.0))
    for i in 0..<17 {
        let x = Wf * 0.355 + CGFloat(i) * (Wf * 0.039)
        let h = Hf * CGFloat(0.128 + frand(700 + i) * 0.024)
        ctx.fill(CGRect(x: x, y: Hf * 0.045, width: Wf * 0.012, height: h))
    }
    ctx.fill(CGRect(x: Wf * 0.345, y: Hf * 0.135, width: Wf * 0.665, height: Hf * 0.009))
    ctx.fill(CGRect(x: Wf * 0.345, y: Hf * 0.078, width: Wf * 0.665, height: Hf * 0.008))
}

// ======================= 画面元素层（透明叠加） =======================
// 每个元素只画自己那点内容，用包一层 setAlpha 让 level 生效，
// 所以同一套元素可以叠到任意底景上，权重还能单独调。

/// 闪电：整屏提亮 + 云底强光 + 一条折线电弧
func elLightning(_ ctx: CGContext, _ t: Double, _ lv: Double) {
    let period = 7.0
    let cyc = Int(t / period)
    let ph = (t / period).truncatingRemainder(dividingBy: 1.0)
    var flash = 0.0
    if ph < 0.05 {
        flash = sin(ph / 0.05 * Double.pi)
    } else if ph > 0.075 && ph < 0.115 {
        flash = sin((ph - 0.075) / 0.04 * Double.pi) * 0.6
    }
    flash *= lv
    if flash <= 0.02 { return }

    ctx.saveGState()
    ctx.setBlendMode(.plusLighter)
    ctx.setFillColor(hexc(0xc9d8f2, 0.17 * flash))
    ctx.fill(CGRect(x: 0, y: 0, width: Wf, height: Hf))
    ctx.restoreGState()

    let cx = Wf * CGFloat(0.22 + 0.56 * frand(cyc &* 7 + 5))
    let topY = Hf * 0.80
    glow(ctx, cx, topY, Wf * 0.60, 0xf2f6ff, 0.48 * flash)
    glow(ctx, cx, topY - Hf * 0.06, Wf * 0.20, 0xffffff, 0.55 * flash)
    glowRot(ctx, Wf * 0.5, topY, Wf * 1.2, Hf * 0.22, 0, 0xa8bcd8, 0.26 * flash)
    glowRot(ctx, cx, Hf * 0.03, Wf * 0.9, Hf * 0.07, 0, 0x9fb6cc, 0.22 * flash)

    // 电弧：从云里斜劈下来，折几道
    ctx.saveGState()
    ctx.setBlendMode(.plusLighter)
    ctx.setStrokeColor(hexc(0xf6faff, 0.90 * flash))
    ctx.setLineWidth(2.8)
    ctx.setLineCap(.round)
    ctx.beginPath()
    var x = cx, y = topY
    ctx.move(to: CGPoint(x: x, y: y))
    for i in 0..<9 {
        x += CGFloat((frand(cyc &* 31 + i) - 0.5) * 96)
        y -= Hf * CGFloat(0.055 + frand(cyc &* 17 + i) * 0.035)
        ctx.addLine(to: CGPoint(x: x, y: y))
    }
    ctx.strokePath()
    ctx.restoreGState()
}

/// 雨丝：三层不同速度/粗细，斜着下
func elRainfall(_ ctx: CGContext, _ t: Double, _ lv: Double) {
    let alphas = [0.30, 0.17, 0.09]
    for grp in 0..<3 {
        ctx.saveGState()
        ctx.setLineCap(.round)
        ctx.setStrokeColor(hexc(0xdfeaff, alphas[grp] * lv))
        ctx.setLineWidth(grp == 0 ? 1.9 : 1.1)
        ctx.beginPath()
        let n = grp == 0 ? 110 : 88
        for i in 0..<n {
            let k = grp * 6000 + i + 1200
            let sp = 760.0 + frand(k) * 760.0 + Double(grp) * 170
            let y0 = (frand(k + 31) * Double(H) + sp * t)
                .truncatingRemainder(dividingBy: Double(H) + 260) - 130
            let x0 = Wf * CGFloat(frand(k + 77)) + CGFloat(sin(t * 0.5 + frand(k) * 6.28) * 7)
            let len = CGFloat(54 + frand(k + 5) * 96)
            ctx.move(to: CGPoint(x: x0, y: Hf - CGFloat(y0)))
            ctx.addLine(to: CGPoint(x: x0 - 27, y: Hf - CGFloat(y0) - len))
        }
        ctx.strokePath()
        ctx.restoreGState()
    }
}

/// 落雪：近景虚化大雪花 + 远景雪点
func elSnowfall(_ ctx: CGContext, _ t: Double, _ lv: Double) {
    for i in 0..<18 {
        let k = 900 + i
        let sp = 55.0 + frand(k) * 60.0
        let raw = (frand(k + 31) * Double(H) + sp * t).truncatingRemainder(dividingBy: Double(H))
        let x = Wf * CGFloat(frand(k + 3)) + CGFloat(sin(t * 0.3 + frand(k) * 6.28) * 26)
        glow(ctx, x, Hf - CGFloat(raw), CGFloat(9 + frand(k + 9) * 13), 0xd8ecff,
             (0.10 + frand(k + 5) * 0.10) * lv)
    }
    for i in 0..<130 {
        let k = i
        let sp = 30.0 + frand(k) * 80.0
        let raw = (frand(k + 31) * Double(H) + sp * t).truncatingRemainder(dividingBy: Double(H))
        let x = Wf * CGFloat(frand(k + 3))
            + CGFloat(sin(t * (0.4 + frand(k) * 0.8) + frand(k) * 6.28) * (10 + frand(k) * 22))
        let r = CGFloat(1.8 + frand(k + 9) * 4.0)
        ctx.setFillColor(hexc(0xffffff, (0.35 + frand(k + 5) * 0.45) * lv))
        ctx.fillEllipse(in: CGRect(x: x, y: Hf - CGFloat(raw), width: r, height: r))
    }
}

/// 花瓣：小椭圆边转边落
func elPetals(_ ctx: CGContext, _ t: Double, _ lv: Double) {
    for i in 0..<46 {
        let k = 500 + i
        let sp = 42.0 + frand(k) * 58.0
        let raw = (frand(k + 31) * Double(H) + sp * t).truncatingRemainder(dividingBy: Double(H) + 120) - 60
        let x = Wf * CGFloat(frand(k + 3)) + CGFloat(sin(t * 0.55 + frand(k) * 6.28) * 40)
        let s = CGFloat(4.5 + frand(k + 9) * 5.0)
        let rot = CGFloat(t * (0.6 + frand(k + 2)) + frand(k) * 6.28)
        ctx.saveGState()
        ctx.translateBy(x: x, y: Hf - CGFloat(raw))
        ctx.rotate(by: rot)
        ctx.setFillColor(hexc(i % 3 == 0 ? 0xe8a0a8 : 0xd88a96, (0.35 + frand(k + 5) * 0.30) * lv))
        ctx.fillEllipse(in: CGRect(x: -s, y: -s * 0.42, width: s * 2, height: s * 0.84))
        ctx.restoreGState()
    }
}

/// 萤火：慢速游走的小光点，一亮一暗
func elFireflies(_ ctx: CGContext, _ t: Double, _ lv: Double) {
    for i in 0..<34 {
        let k = 1300 + i
        let bx = Wf * CGFloat(0.08 + frand(k) * 0.84)
        let by = Hf * CGFloat(0.10 + frand(k + 7) * 0.55)
        let x = bx + CGFloat(sin(t * (0.18 + frand(k + 2) * 0.22) + frand(k) * 6.28) * 70)
        let y = by + CGFloat(cos(t * (0.14 + frand(k + 4) * 0.20) + frand(k + 9) * 6.28) * 50)
        let pulse = 0.25 + 0.75 * pow(max(0, sin(t * (0.7 + frand(k + 6) * 1.1) + frand(k + 3) * 6.28)), 3)
        glow(ctx, x, y, CGFloat(11 + frand(k + 11) * 14), 0xc8ff8a, 0.30 * pulse * lv)
        glow(ctx, x, y, CGFloat(3 + frand(k + 13) * 3), 0xf2ffd0, 0.55 * pulse * lv)
    }
}

/// 火星：从底部往上飘，边飘边熄
func elEmbers(_ ctx: CGContext, _ t: Double, _ lv: Double) {
    for i in 0..<40 {
        let k = 2100 + i
        let sp = 26.0 + frand(k) * 54.0
        let raw = (frand(k + 31) * Double(H) + sp * t).truncatingRemainder(dividingBy: Double(H) * 0.75)
        let x = Wf * CGFloat(0.15 + frand(k + 3) * 0.70)
            + CGFloat(sin(t * (0.4 + frand(k + 8)) + frand(k) * 6.28) * 24)
        let fade = max(0.0, 1.0 - raw / (Double(H) * 0.75))
        glow(ctx, x, CGFloat(raw), CGFloat(2 + frand(k + 5) * 4), 0xff9040, 0.55 * fade * fade * lv)
    }
}

/// 雾：几条横向柔光带缓慢漂移
func elMist(_ ctx: CGContext, _ t: Double, _ lv: Double) {
    let span = Double(W) * 1.6
    for i in 0..<6 {
        let d = Double(i)
        let dir = i % 2 == 0 ? 1.0 : -1.0
        var x = (frand(i * 7) * span + dir * (8.0 + d * 4.0) * t).truncatingRemainder(dividingBy: span)
        if x < 0 { x += span }
        glowRot(ctx, CGFloat(x) - Wf * 0.3,
                Hf * CGFloat(0.20 + d * 0.12 + 0.04 * sin(t * 0.2 + d)),
                Wf * CGFloat(0.60 + 0.10 * sin(d)),
                Hf * CGFloat(0.085 + 0.030 * abs(sin(d * 1.7))), 0,
                0xdfeaf2, (0.10 + 0.030 * sin(t * 0.15 + d)) * lv)
    }
}

/// 水纹：一圈圈荡开的同心椭圆
func elRipples(_ ctx: CGContext, _ t: Double, _ lv: Double) {
    for i in 0..<10 {
        let period = 4.5 + frand(i) * 3.0
        let ph = frand(i + 11)
        let prog = ((t / period) + ph).truncatingRemainder(dividingBy: 1.0)
        let cx = Wf * CGFloat(0.20 + frand(i + 3) * 0.60)
        let cy = Hf * CGFloat(0.06 + frand(i + 7) * 0.30)
        let r = Wf * CGFloat(0.025 + prog * 0.34)
        let a = 0.18 * (1.0 - prog) * (1.0 - prog) * lv
        if a < 0.003 { continue }
        ctx.saveGState()
        ctx.setStrokeColor(hexc(0xcfe6ff, a))
        ctx.setLineWidth(CGFloat(1.0 + prog * 2.0))
        ctx.strokeEllipse(in: CGRect(x: cx - r, y: cy - r * 0.22, width: r * 2, height: r * 0.44))
        ctx.restoreGState()
    }
}

/// 星点：上半屏微闪
func elStars(_ ctx: CGContext, _ t: Double, _ lv: Double) {
    for i in 0..<80 {
        let k = 3500 + i
        let tw = 0.30 + 0.70 * pow(max(0, sin(t * (0.5 + frand(k) * 1.7) + frand(k + 3) * 6.28)), 2)
        ctx.setFillColor(hexc(0xffffff, 0.42 * tw * lv))
        let r = CGFloat(1.2 + frand(k + 5) * 2.2)
        ctx.fillEllipse(in: CGRect(x: Wf * CGFloat(frand(k + 11)),
                                   y: Hf * CGFloat(0.58 + frand(k + 23) * 0.38),
                                   width: r, height: r))
    }
}

/// 飞鸟：几群剪影横穿，翅膀扇动
func elBirds(_ ctx: CGContext, _ t: Double, _ lv: Double) {
    ctx.saveGState()
    ctx.setStrokeColor(hexc(0x05080e, 0.80 * lv))
    ctx.setLineCap(.round)
    for g in 0..<3 {
        let count = 4 + g
        let speed = 32.0 + Double(g) * 13.0
        let span = Double(W) + 280.0
        let gx = (frand(g * 71 + 3) * span + speed * t).truncatingRemainder(dividingBy: span) - 140.0
        let gy = Double(H) * (0.64 + Double(g) * 0.055) + sin(t * 0.5 + Double(g)) * 14
        for b in 0..<count {
            let k = g * 40 + b
            let ox = gx + Double(b) * (26 + frand(k) * 18) - Double(b * b) * 2.2
            let oy = gy + (frand(k + 5) - 0.5) * 48 + Double(b) * 5
            let flap = sin(t * (5.2 + frand(k + 2) * 2.0) + frand(k) * 6.28)
            let s = CGFloat(9 + frand(k + 11) * 7)
            ctx.setLineWidth(max(1.2, s * 0.15))
            ctx.beginPath()
            ctx.move(to: CGPoint(x: CGFloat(ox) - s, y: CGFloat(oy) + CGFloat(flap) * s * 0.55))
            ctx.addQuadCurve(to: CGPoint(x: CGFloat(ox), y: CGFloat(oy)),
                             control: CGPoint(x: CGFloat(ox) - s * 0.45, y: CGFloat(oy) + s * 0.42))
            ctx.addQuadCurve(to: CGPoint(x: CGFloat(ox) + s, y: CGFloat(oy) + CGFloat(flap) * s * 0.55),
                             control: CGPoint(x: CGFloat(ox) + s * 0.45, y: CGFloat(oy) + s * 0.42))
            ctx.strokePath()
        }
    }
    ctx.restoreGState()
}

/// 按归一化坐标填一个多边形（剪影素材都用这个画，比一堆椭圆更像）
func polyFill(_ ctx: CGContext, _ pts: [(CGFloat, CGFloat)],
              _ ox: CGFloat, _ oy: CGFloat, _ s: CGFloat) {
    guard pts.count > 2 else { return }
    ctx.beginPath()
    ctx.move(to: CGPoint(x: ox + pts[0].0 * s, y: oy + pts[0].1 * s))
    for p in pts.dropFirst() {
        ctx.addLine(to: CGPoint(x: ox + p.0 * s, y: oy + p.1 * s))
    }
    ctx.closePath()
    ctx.fillPath()
}

/// 公鸡剪影：站在篱笆顶上。归一化坐标 [0,1]，(0,0) 在脚底中心。
func elRooster(_ ctx: CGContext, _ t: Double, _ lv: Double) {
    // 剪影靠"叠加同一颜色"成形：尾巴 + 身体 + 脖子 + 头 + 冠 各自画，重合处自然成一体
    let s = Wf * 0.150
    let bx = Wf * 0.395
    let by = Hf * 0.182
    let bob = CGFloat(sin(t * 0.9) * 0.008) * s
    let sway = CGFloat(sin(t * 1.6) * 0.012) * s
    let col = hexc(0x03060a, 0.93 * lv)
    ctx.saveGState()
    ctx.setFillColor(col)
    ctx.setStrokeColor(col)
    ctx.setLineCap(.round)

    // 尾羽：四五根长短不一的弯羽，扇形铺开（公鸡尾巴是最好认的特征，要蓬）
    for i in 0..<5 {
        let d = CGFloat(i)
        ctx.setLineWidth(s * (0.085 - 0.010 * d))
        ctx.beginPath()
        ctx.move(to: CGPoint(x: bx + s * 0.20, y: by + s * (0.50 + 0.03 * d)))
        ctx.addQuadCurve(
            to: CGPoint(x: bx - s * (0.06 + 0.075 * d) + sway,
                        y: by + s * (0.84 + 0.075 * d)),
            control: CGPoint(x: bx + s * 0.10, y: by + s * (0.74 + 0.04 * d)))
        ctx.strokePath()
    }

    // 身体：一个略向前倾的椭圆
    ctx.fillEllipse(in: CGRect(x: bx - s * 0.26, y: by + s * 0.30,
                               width: s * 0.72, height: s * 0.46))
    // 胸脯：往前下方鼓出来一块
    ctx.fillEllipse(in: CGRect(x: bx + s * 0.16, y: by + s * 0.28,
                               width: s * 0.30, height: s * 0.38))

    // 脖子：从背上斜着往上支起
    ctx.setLineWidth(s * 0.20)
    ctx.beginPath()
    ctx.move(to: CGPoint(x: bx + s * 0.30, y: by + s * 0.62))
    ctx.addLine(to: CGPoint(x: bx + s * 0.40, y: by + s * 0.86 + bob))
    ctx.strokePath()

    // 头
    let hx = bx + s * 0.44
    let hy = by + s * 0.90 + bob
    ctx.fillEllipse(in: CGRect(x: hx - s * 0.10, y: hy - s * 0.09,
                               width: s * 0.22, height: s * 0.21))

    // 鸡冠：头顶三个小圆丘
    for i in 0..<3 {
        let cx = hx - s * 0.06 + s * 0.075 * CGFloat(i)
        let cy = hy + s * 0.10 + CGFloat(sin(t * 0.9 + Double(i)) * 0.006) * s
        ctx.fillEllipse(in: CGRect(x: cx, y: cy, width: s * 0.085, height: s * 0.10))
    }
    // 喙：朝右的小三角
    ctx.beginPath()
    ctx.move(to: CGPoint(x: hx + s * 0.11, y: hy + s * 0.04))
    ctx.addLine(to: CGPoint(x: hx + s * 0.26, y: hy + s * 0.01))
    ctx.addLine(to: CGPoint(x: hx + s * 0.11, y: hy - s * 0.03))
    ctx.closePath()
    ctx.fillPath()
    // 肉垂：喙下面那一小坨
    ctx.fillEllipse(in: CGRect(x: hx + s * 0.08, y: hy - s * 0.09,
                               width: s * 0.07, height: s * 0.09))

    // 腿 + 爪
    for i in 0..<2 {
        let lx = bx + s * (0.10 + 0.16 * CGFloat(i))
        ctx.setLineWidth(s * 0.036)
        ctx.beginPath()
        ctx.move(to: CGPoint(x: lx, y: by + s * 0.34))
        ctx.addLine(to: CGPoint(x: lx, y: by))
        ctx.strokePath()
        ctx.setLineWidth(s * 0.026)
        ctx.beginPath()
        ctx.move(to: CGPoint(x: lx - s * 0.055, y: by))
        ctx.addLine(to: CGPoint(x: lx + s * 0.055, y: by))
        ctx.strokePath()
    }
    ctx.restoreGState()
}
/// 狗剪影：卧在院子地上，呼吸起伏、耳朵偶尔抖、尾巴慢摆
func elDog(_ ctx: CGContext, _ t: Double, _ lv: Double) {
    let s = Wf * 0.230
    let bx = Wf * 0.585
    let by = Hf * 0.048
    let breath = CGFloat(1.0 + 0.012 * sin(t * 1.3))
    let col = hexc(0x03060a, 0.90 * lv)
    ctx.saveGState()
    ctx.setFillColor(col)
    ctx.setStrokeColor(col)
    ctx.setLineCap(.round)

    // 尾巴
    ctx.setLineWidth(s * 0.048)
    ctx.beginPath()
    ctx.move(to: CGPoint(x: bx + s * 0.06, y: by + s * 0.50))
    ctx.addQuadCurve(to: CGPoint(x: bx - s * 0.14,
                                 y: by + s * 0.70 + CGFloat(sin(t * 1.6) * 0.03) * s),
                     control: CGPoint(x: bx - s * 0.10, y: by + s * 0.44))
    ctx.strokePath()

    // 身体 + 头 + 吻（卧姿，头朝右）
    polyFill(ctx, [
        (0.04, 0.42), (0.06, 0.56), (0.20, 0.62), (0.42, 0.62), (0.56, 0.58),
        (0.62, 0.66), (0.72, 0.70), (0.84, 0.66), (0.92, 0.56), (0.94, 0.48),
        (0.86, 0.44), (0.80, 0.38), (0.78, 0.26), (0.76, 0.12),
        (0.72, 0.00), (0.62, 0.00), (0.62, 0.20), (0.56, 0.26),
        (0.40, 0.24), (0.24, 0.20), (0.16, 0.12), (0.10, 0.00), (0.02, 0.00),
    ], bx, by, s)

    // 耳朵
    let twitch = max(0.0, sin(t * 0.75) - 0.88) * 0.09
    polyFill(ctx, [(0.68, 0.68), (0.70 + CGFloat(twitch), 0.82), (0.77, 0.68)],
             bx, by, s)
    ctx.restoreGState()
}

/// 前景草丛：底部一片草叶随风轻摆，给虫鸣一个视觉落点
func elGrass(_ ctx: CGContext, _ t: Double, _ lv: Double) {
    ctx.saveGState()
    ctx.setStrokeColor(hexc(0x0a1a12, 0.78 * lv))
    ctx.setLineCap(.round)
    // 成丛分布：几处密集、中间留空，看起来才像院子里的一排草
    let clusters: [Double] = [0.04, 0.13, 0.22, 0.46, 0.58, 0.86, 0.96]
    for c in 0..<clusters.count {
        let cx = clusters[c] + Double(c) * 0.004
        for i in 0..<9 {
            let k = 4000 + c * 17 + i
            let x = Wf * CGFloat(cx + (frand(k) - 0.5) * 0.075)
            let h = Hf * CGFloat(0.045 + frand(k + 3) * 0.085)
            let sway = CGFloat(sin(t * (0.9 + frand(k + 7) * 0.8) + frand(k) * 6.28)
                               * (4 + frand(k + 9) * 8))
            ctx.setLineWidth(CGFloat(1.4 + frand(k + 13) * 1.6))
            ctx.beginPath()
            ctx.move(to: CGPoint(x: x, y: 0))
            ctx.addQuadCurve(to: CGPoint(x: x + sway, y: h),
                             control: CGPoint(x: x + sway * 0.20, y: h * 0.60))
            ctx.strokePath()
        }
    }
    ctx.restoreGState()
}

func drawElements(_ ctx: CGContext, _ t: Double) {
    for l in mLayers {
        if l.level <= 0.01 { continue }
        switch l.id {
        case "lightning": elLightning(ctx, t, l.level)
        case "rainfall": elRainfall(ctx, t, l.level)
        case "snowfall": elSnowfall(ctx, t, l.level)
        case "petals": elPetals(ctx, t, l.level)
        case "fireflies": elFireflies(ctx, t, l.level)
        case "embers": elEmbers(ctx, t, l.level)
        case "mist": elMist(ctx, t, l.level)
        case "ripples": elRipples(ctx, t, l.level)
        case "stars": elStars(ctx, t, l.level)
        case "birds": elBirds(ctx, t, l.level)
        case "rooster": elRooster(ctx, t, l.level)
        case "dog": elDog(ctx, t, l.level)
        case "grass": elGrass(ctx, t, l.level)
        default: break
        }
    }
}

func drawMotion(_ ctx: CGContext, _ style: String, _ t: Double) {
    switch style {
    case "rain": motionRain(ctx, t)
    case "ocean": motionOcean(ctx, t)
    case "forest": motionForest(ctx, t)
    case "ember": motionEmber(ctx, t)
    case "night": motionNight(ctx, t)
    case "mist": motionMist(ctx, t)
    case "snow": motionSnow(ctx, t)
    case "dawn": motionDawn(ctx, t)
    case "candle": motionCandle(ctx, t)
    case "ripple": motionRipple(ctx, t)
    case "clouds": motionClouds(ctx, t)
    case "firefly": motionFirefly(ctx, t)
    case "petals": motionPetals(ctx, t)
    case "storm": motionStorm(ctx, t)
    case "train": motionTrain(ctx, t)
    case "waterfall": motionWaterfall(ctx, t)
    case "village": motionVillage(ctx, t)
    default: motionAurora(ctx, t)
    }
}

// ---------- 素材烘焙：把程序化画面固化成独立素材文件（一次性） ----------
// 这是 Swift 唯一的用途：造素材。出片时不跑 Swift，只用 ffmpeg 合并素材文件，
// 所以 Windows/Linux 只要能跑 ffmpeg + 同一批 assets 就能出片。
//   scene   → 不透明 mp4（底景，可循环）
//   element → 两种烘法，取决于它靠什么"存在"：
//       --bake-bg black  发光类（闪电/雨丝/雪/萤火/火星/雾/星）：烘在黑底上，
//                        亮度本身就是"光"，出片时用 screen 叠加，比 alpha 更准；
//       --bake-bg alpha  实体剪影类（公鸡/狗/草丛/飞鸟）：必须带 alpha，
//                        出片时用 overlay 叠，透明处不能变黑。
func bakeAsset(kind: String, id: String) -> Never {
    let isElement = (kind == "element")
    let bgArg = argValue("--bake-bg").trimmingCharacters(in: .whitespaces).lowercased()
    let onBlack = (bgArg == "black")
    let total = Int(duration * Double(FPS))
    if total < 1 { fail("烘焙时长太短") }

    if isElement {
        let dir = URL(fileURLWithPath: outPath)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        mLayers = [MotionLayer(id: id, level: 1.0)]
        let cs = CGColorSpaceCreateDeviceRGB()
        for f in 0..<total {
            guard let ctx = CGContext(data: nil, width: W, height: H, bitsPerComponent: 8,
                                      bytesPerRow: 0, space: cs,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue) else {
                fail("创建画布失败")
            }
            if onBlack {
                // 黑底：先把画布刷成不透明黑，再让元素用自己的加色混合往上打光
                ctx.setFillColor(hexc(0x000000, 1.0))
                ctx.fill(CGRect(x: 0, y: 0, width: Wf, height: Hf))
            } else {
                ctx.clear(CGRect(x: 0, y: 0, width: Wf, height: Hf))
            }
            drawElements(ctx, Double(f) / Double(FPS))
            guard let img = ctx.makeImage() else { fail("取帧失败") }
            let p = dir.appendingPathComponent(String(format: "f_%04d.png", f + 1))
            guard let dest = CGImageDestinationCreateWithURL(p as CFURL, "public.png" as CFString, 1, nil) else {
                fail("创建 PNG 失败")
            }
            CGImageDestinationAddImage(dest, img, nil)
            if !CGImageDestinationFinalize(dest) { fail("写 PNG 失败：\(p.path)") }
        }
        print("{\"ok\":true,\"kind\":\"element\",\"bg\":\"\(onBlack ? "black" : "alpha")\",\"id\":\"\(id)\",\"frames\":\(total),\"dir\":\"\(outPath)\"}")
        exit(0)
    }

    // scene：底景只画场景（云/地/光），不叠元素、不压字幕
    let url = URL(fileURLWithPath: outPath)
    try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(),
                                             withIntermediateDirectories: true)
    try? FileManager.default.removeItem(at: url)
    guard let writer = try? AVAssetWriter(outputURL: url, fileType: .mp4) else { fail("创建 writer 失败") }
    let settings: [String: Any] = [
        AVVideoCodecKey: AVVideoCodecType.h264,
        AVVideoWidthKey: W,
        AVVideoHeightKey: H,
        AVVideoCompressionPropertiesKey: [
            AVVideoAverageBitRateKey: bitrateOverride > 0 ? bitrateOverride : 2_600_000,
            AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
        ],
    ]
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    input.expectsMediaDataInRealTime = false
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(
        assetWriterInput: input,
        sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_32BGRA),
            kCVPixelBufferWidthKey as String: W,
            kCVPixelBufferHeightKey as String: H,
        ])
    writer.add(input)
    guard writer.startWriting() else { fail("startWriting 失败") }
    writer.startSession(atSourceTime: .zero)
    mLayers = []
    for f in 0..<total {
        while !input.isReadyForMoreMediaData { usleep(2000) }
        guard let pool = adaptor.pixelBufferPool else { fail("拿不到 pixelBufferPool") }
        var pbOut: CVPixelBuffer?
        CVPixelBufferPoolCreatePixelBuffer(nil, pool, &pbOut)
        guard let pb = pbOut else { fail("分配帧缓冲失败") }
        CVPixelBufferLockBaseAddress(pb, [])
        if let ctx = CGContext(data: CVPixelBufferGetBaseAddress(pb), width: W, height: H,
                               bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(pb),
                               space: CGColorSpaceCreateDeviceRGB(),
                               bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue
                                         | CGBitmapInfo.byteOrder32Little.rawValue) {
            drawMotion(ctx, id, Double(f) / Double(FPS))
            vignette(ctx)
            // 压暗烘焙进底景：出片端不再做二次调色，元素直接叠在上面
            shade(ctx, 0.34)
        }
        CVPixelBufferUnlockBaseAddress(pb, [])
        if !adaptor.append(pb, withPresentationTime: CMTime(value: CMTimeValue(f), timescale: FPS)) {
            fail("写入第 \(f) 帧失败")
        }
    }
    input.markAsFinished()
    let sem = DispatchSemaphore(value: 0)
    writer.finishWriting { sem.signal() }
    sem.wait()
    if writer.status != .completed { fail("烘焙失败：\(writer.error?.localizedDescription ?? "未知")") }
    let size = (try? FileManager.default.attributesOfItem(atPath: outPath)[.size] as? NSNumber)?.intValue ?? 0
    print("{\"ok\":true,\"kind\":\"scene\",\"id\":\"\(id)\",\"duration\":\(duration),\"size\":\(size),\"out\":\"\(outPath)\"}")
    exit(0)
}

// ---------- 背景图按"填充裁切"缩放并缓存 ----------
var cache: [Int: CGImage] = [:]
func background(_ idx: Int) -> CGImage {
    if let c = cache[idx] { return c }
    guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: images[idx]) as CFURL, nil),
          let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        fail("背景图读不出来：\(images[idx])")
    }
    let scale = max(CGFloat(W) / CGFloat(img.width), CGFloat(H) / CGFloat(img.height))
    let dw = Int(CGFloat(img.width) * scale), dh = Int(CGFloat(img.height) * scale)
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(data: nil, width: W, height: H, bitsPerComponent: 8,
                              bytesPerRow: 0, space: cs,
                              bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue) else {
        fail("创建画布失败")
    }
    ctx.interpolationQuality = .high
    ctx.draw(img, in: CGRect(x: (W - dw) / 2, y: (H - dh) / 2, width: dw, height: dh))
    guard let out = ctx.makeImage() else { fail("缩放背景图失败") }
    cache[idx] = out
    return out
}

// ---------- 素材烘焙入口：放在所有全局常量/函数初始化之后，避免读到未初始化的画布尺寸 ----------
if !bakeKind.isEmpty {
    if outPath.isEmpty { fail("缺少输出路径") }
    if bakeId.isEmpty { fail("--bake-id 为空") }
    bakeAsset(kind: bakeKind, id: bakeId)
}

// ---------- 长视频：只渲染一段基片，再用 composition 循环拼到目标时长 ----------
// 助眠视频往往要几分钟到十几分钟，逐帧画满那么长太慢；
// 基片段落画好后用流拼接重复，几乎不额外花时间。
var baseSec = Double(argValue("--base-sec")) ?? 40.0
baseSec = max(6, min(180, baseSec))
let looping = duration > baseSec + 2
let renderSec = looping ? baseSec : duration

// ---------- 先只写视频轨，音乐最后用 composition 合进来（避免双轨同时写导致卡死） ----------
let hasMusic = !musicPath.isEmpty && FileManager.default.fileExists(atPath: musicPath)
let videoURL = (hasMusic || looping) ? URL(fileURLWithPath: outPath + ".v.mp4") : outURL
try? FileManager.default.removeItem(at: videoURL)
guard let writer = try? AVAssetWriter(outputURL: videoURL, fileType: .mp4) else {
    fail("创建 AVAssetWriter 失败")
}

let vSettings: [String: Any] = [
    AVVideoCodecKey: AVVideoCodecType.h264,
    AVVideoWidthKey: W,
    AVVideoHeightKey: H,
    AVVideoCompressionPropertiesKey: [
        // 码率：长视频按预算压（20 分钟片子越小上传越快），图片画面保持清晰度
        AVVideoAverageBitRateKey: bitrateOverride > 0
            ? bitrateOverride
            : (motionStyle.isEmpty ? 2_500_000 : 1_600_000),
        AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
    ],
]
let vInput = AVAssetWriterInput(mediaType: .video, outputSettings: vSettings)
vInput.expectsMediaDataInRealTime = false
let adaptor = AVAssetWriterInputPixelBufferAdaptor(
    assetWriterInput: vInput,
    sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_32BGRA),
        kCVPixelBufferWidthKey as String: W,
        kCVPixelBufferHeightKey as String: H,
    ])
writer.add(vInput)

// ---------- 音频（可选）：视频写完后单独混流 ----------
func muxMusic(videoPath: String, music: String, duration: Double, out: String) -> Bool {
    let comp = AVMutableComposition()
    let va = AVURLAsset(url: URL(fileURLWithPath: videoPath))
    guard let vt = va.tracks(withMediaType: .video).first,
          let vTrack = comp.addMutableTrack(withMediaType: .video,
                                            preferredTrackID: kCMPersistentTrackID_Invalid) else {
        return false
    }
    do {
        try vTrack.insertTimeRange(CMTimeRange(start: .zero, duration: va.duration),
                                   of: vt, at: .zero)
    } catch { return false }

    let ma = AVURLAsset(url: URL(fileURLWithPath: music))
    if let at = ma.tracks(withMediaType: .audio).first,
       let aTrack = comp.addMutableTrack(withMediaType: .audio,
                                         preferredTrackID: kCMPersistentTrackID_Invalid) {
        let target = CMTime(seconds: duration, preferredTimescale: 600)
        let mDur = ma.duration
        if mDur.seconds > 0.05 {
            var cursor = CMTime.zero
            while CMTimeCompare(cursor, target) < 0 {
                let remain = CMTimeSubtract(target, cursor)
                let take = CMTimeMinimum(mDur, remain)
                try? aTrack.insertTimeRange(CMTimeRange(start: .zero, duration: take),
                                            of: at, at: cursor)
                cursor = CMTimeAdd(cursor, take)
            }
        }
    }

    guard let export = AVAssetExportSession(asset: comp,
                                            presetName: AVAssetExportPresetHighestQuality) else {
        return false
    }
    let outURL2 = URL(fileURLWithPath: out)
    try? FileManager.default.removeItem(at: outURL2)
    export.outputURL = outURL2
    export.outputFileType = .mp4
    export.shouldOptimizeForNetworkUse = true
    let sem = DispatchSemaphore(value: 0)
    export.exportAsynchronously { sem.signal() }
    sem.wait()
    return export.status == .completed
}

/// 把基片重复拼到目标时长，并把音频循环铺满。导出走系统硬编/拷贝，长视频只需几秒。
func assembleLoop(videoPath: String, music: String, target: Double, out: String) -> Bool {
    let comp = AVMutableComposition()
    let va = AVURLAsset(url: URL(fileURLWithPath: videoPath))
    guard let vt = va.tracks(withMediaType: .video).first,
          let vTrack = comp.addMutableTrack(withMediaType: .video,
                                            preferredTrackID: kCMPersistentTrackID_Invalid) else {
        return false
    }
    let seg = va.duration
    let tgt = CMTime(seconds: target, preferredTimescale: 600)
    var cur = CMTime.zero
    while CMTimeCompare(cur, tgt) < 0 {
        let take = CMTimeMinimum(seg, CMTimeSubtract(tgt, cur))
        if take.seconds <= 0.001 { break }
        try? vTrack.insertTimeRange(CMTimeRange(start: .zero, duration: take), of: vt, at: cur)
        cur = CMTimeAdd(cur, take)
    }

    if !music.isEmpty, FileManager.default.fileExists(atPath: music) {
        let ma = AVURLAsset(url: URL(fileURLWithPath: music))
        if let at = ma.tracks(withMediaType: .audio).first,
           let aTrack = comp.addMutableTrack(withMediaType: .audio,
                                             preferredTrackID: kCMPersistentTrackID_Invalid) {
            let mDur = ma.duration
            if mDur.seconds > 0.05 {
                var c2 = CMTime.zero
                while CMTimeCompare(c2, tgt) < 0 {
                    let take = CMTimeMinimum(mDur, CMTimeSubtract(tgt, c2))
                    if take.seconds <= 0.001 { break }
                    try? aTrack.insertTimeRange(CMTimeRange(start: .zero, duration: take),
                                                of: at, at: c2)
                    c2 = CMTimeAdd(c2, take)
                }
            }
        }
    }

    guard let export = AVAssetExportSession(asset: comp,
                                            presetName: AVAssetExportPresetHighestQuality) else {
        return false
    }
    let outURL2 = URL(fileURLWithPath: out)
    try? FileManager.default.removeItem(at: outURL2)
    export.outputURL = outURL2
    export.outputFileType = .mp4
    export.shouldOptimizeForNetworkUse = true
    let sem = DispatchSemaphore(value: 0)
    export.exportAsynchronously { sem.signal() }
    sem.wait()
    return export.status == .completed
}

guard writer.startWriting() else {
    fail("startWriting 失败：\(writer.error?.localizedDescription ?? "未知")")
}
writer.startSession(atSourceTime: .zero)

let totalFrames = Int(renderSec * Double(FPS))
let imgSeg = images.isEmpty ? max(renderSec, 1) : renderSec / Double(images.count)
let nSub = lines.count
let slot = renderSec / Double(nSub)
let useMotion = !motionStyle.isEmpty
// 循环片不显示顶部标题：每轮重复一次标题太抢眼，标题交给头条的标题栏
let showTitle = !looping && !title.isEmpty

/// 上下渐变压暗，保证标题/字幕可读（动态背景本身较暗，压得轻一点）
func shade(_ ctx: CGContext, _ strength: Double) {
    let cs = CGColorSpaceCreateDeviceRGB()
    let colors = [hexc(0x000000, strength), hexc(0x000000, strength * 0.42),
                  hexc(0x000000, 0)] as CFArray
    guard let g = CGGradient(colorsSpace: cs, colors: colors, locations: [0, 0.5, 1]) else { return }
    ctx.saveGState()
    ctx.drawLinearGradient(g, start: CGPoint(x: 0, y: Hf), end: CGPoint(x: 0, y: Hf - 400), options: [])
    ctx.drawLinearGradient(g, start: CGPoint(x: 0, y: 0), end: CGPoint(x: 0, y: 500), options: [])
    ctx.restoreGState()
}

func drawFrame(_ ctx: CGContext, t: Double) {
    if useMotion {
        drawMotion(ctx, motionStyle, t)
        // 元素层叠在底景上，之后统一压角/压暗，保证整幅画面调子一致
        if !mLayers.isEmpty { drawElements(ctx, t) }
        vignette(ctx)
        shade(ctx, 0.34)
    } else {
        let idx = min(images.count - 1, max(0, Int(t / imgSeg)))
        ctx.draw(background(idx), in: CGRect(x: 0, y: 0, width: Wf, height: Hf))
        if !mLayers.isEmpty { drawElements(ctx, t) }
        shade(ctx, 0.55)
    }

    if showTitle {
        // 标题开场淡入 0.8s，别一上来就砸字
        let ta = min(1.0, t / 0.8)
        var size: CGFloat = 46
        while textWidth(title, size: size, bold: true) > Wf - 90 && size > 26 { size -= 2 }
        drawLine(ctx, title, size: size, bold: true,
                 centerX: Wf / 2, topY: 80, maxWidth: Wf - 40, alpha: ta)
    }

    let si = min(nSub - 1, max(0, Int(t / slot)))
    let start = Double(si) * slot + 0.3
    let end = Double(si + 1) * slot - 0.3
    if t >= start && t <= end {
        // 句子淡入淡出 0.35s，切换不生硬
        var a = 1.0
        a = min(a, min(1.0, (t - start) / 0.35))
        a = min(a, min(1.0, (end - t) / 0.35))
        let text = lines[si]
        var size: CGFloat = 52
        while textWidth(text, size: size, bold: false) > Wf - 90 && size > 28 { size -= 2 }
        drawLine(ctx, text, size: size, bold: false,
                 centerX: Wf / 2, topY: Hf - 300, maxWidth: Wf - 40, alpha: a)
    }
}

var f = 0
while f < totalFrames {
    if !vInput.isReadyForMoreMediaData { usleep(2000); continue }
    guard let pool = adaptor.pixelBufferPool else { fail("拿不到 pixelBufferPool") }
    var pbOut: CVPixelBuffer?
    CVPixelBufferPoolCreatePixelBuffer(nil, pool, &pbOut)
    guard let pb = pbOut else { fail("分配帧缓冲失败") }
    CVPixelBufferLockBaseAddress(pb, [])
    if let ctx = CGContext(data: CVPixelBufferGetBaseAddress(pb), width: W, height: H,
                           bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(pb),
                           space: CGColorSpaceCreateDeviceRGB(),
                           bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue
                                     | CGBitmapInfo.byteOrder32Little.rawValue) {
        drawFrame(ctx, t: Double(f) / Double(FPS))
    }
    CVPixelBufferUnlockBaseAddress(pb, [])
    let pts = CMTime(value: CMTimeValue(f), timescale: FPS)
    if !adaptor.append(pb, withPresentationTime: pts) {
        fail("写入第 \(f) 帧失败：\(writer.error?.localizedDescription ?? "未知")")
    }

    f += 1
}

vInput.markAsFinished()

let sem = DispatchSemaphore(value: 0)
writer.finishWriting { sem.signal() }
sem.wait()

if writer.status != .completed {
    fail("合成失败：\(writer.error?.localizedDescription ?? "status=\(writer.status.rawValue)")")
}

var engineNote = "avfoundation"
if looping {
    // 基片（renderSec）+ 循环拼接 + 音频铺满
    let music = hasMusic ? musicPath : ""
    if assembleLoop(videoPath: videoURL.path, music: music, target: duration, out: outPath) {
        try? FileManager.default.removeItem(at: videoURL)
        engineNote = hasMusic ? "avfoundation+loop+music" : "avfoundation+loop"
    } else {
        try? FileManager.default.removeItem(at: outURL)
        try? FileManager.default.moveItem(at: videoURL, to: outURL)
        engineNote = "avfoundation(循环拼接失败，已输出基片)"
    }
} else if hasMusic {
    if muxMusic(videoPath: videoURL.path, music: musicPath, duration: duration, out: outPath) {
        try? FileManager.default.removeItem(at: videoURL)
        engineNote = "avfoundation+music"
    } else {
        // 混流失败也别丢视频：把纯画面版本交出去
        try? FileManager.default.removeItem(at: outURL)
        try? FileManager.default.moveItem(at: videoURL, to: outURL)
        engineNote = "avfoundation(音乐混流失败，已输出无声版)"
    }
}

let size = (try? FileManager.default.attributesOfItem(atPath: outPath)[.size] as? NSNumber)?.intValue ?? 0
let escOut = outPath.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
print("{\"ok\":true,\"out\":\"\(escOut)\",\"duration\":\(duration),\"size\":\(size),\"lines\":\(nSub),\"images\":\(images.count),\"motion\":\"\(motionStyle)\",\"engine\":\"\(engineNote)\"}")
