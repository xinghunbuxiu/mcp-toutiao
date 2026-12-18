// 头条小精灵 · Tauri 2 版（轻量，复用系统 WKWebView）
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::Cookie;
use tauri::{AppHandle, Manager, State, WebviewWindowBuilder};

struct AppState {
    server: Mutex<Option<Child>>,
    root: PathBuf,
    home: PathBuf,
    port: u16,
    /// 外壳包里的素材源。后端的 BUNDLE_ROOT 指向已安装的运行时目录，
    /// 那里的 media-source.txt 是打运行时包时的旧值，换仓库不会跟着变，
    /// 所以由外壳把它自己那份注入成 TT_MEDIA_SOURCE。
    media_src: Option<String>,
    /// 工作台页面所在的目录（外壳包 Contents/Resources）。
    /// server.mjs 默认从运行时目录读 dashboard.html，改一次界面就要重传 55MB
    /// 运行时包；把它搬到外壳里，界面迭代只重打 5.9MB 壳即可。
    ui_root: Option<String>,
}

impl AppState {
    fn base(&self) -> String { format!("http://127.0.0.1:{}", self.port) }
    fn log(&self, msg: &str) {
        let p = self.home.join(".toutiao-ops/sprite-app.log");
        let _ = std::fs::create_dir_all(p.parent().unwrap());
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(p) {
            let _ = writeln!(f, "[{}] {}", chrono_now(), msg);
        }
    }
}

fn chrono_now() -> String {
    // 用系统本地时区（本机 Asia/Shanghai = 北京时间），不再直接用 UTC 秒数取模
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    unsafe {
        let t = secs as libc::time_t;
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&t, &mut tm).is_null() {
            // 兜底：localtime 失败时按 UTC 输出
            let s = secs % 86400;
            return format!("{:02}:{:02}:{:02}", s / 3600, (s / 60) % 60, s % 60);
        }
        format!("{:02}:{:02}:{:02}", tm.tm_hour, tm.tm_min, tm.tm_sec)
    }
}

/// 轻量 HTTP GET：直接调 curl（系统自带），返回 body
fn http_get(url: &str, timeout_s: u64) -> Option<String> {
    let out = Command::new("curl")
        .args(["-s", "--max-time", &timeout_s.to_string(), url])
        .output().ok()?;
    if !out.status.success() { return None; }
    Some(String::from_utf8_lossy(&out.stdout).to_string())
}

/// 轻量 HTTP POST（JSON）：用系统 curl，返回 body
fn http_post_json(url: &str, json_body: &str, timeout_s: u64) -> Option<String> {
    let out = Command::new("curl")
        .args(["-s", "--max-time", &timeout_s.to_string(),
               "-H", "Content-Type: application/json",
               "-X", "POST", "--data-binary", json_body, url])
        .output().ok()?;
    if !out.status.success() { return None; }
    Some(String::from_utf8_lossy(&out.stdout).to_string())
}

fn server_alive(st: &AppState) -> bool {
    http_get(&format!("{}/api/status", st.base()), 2)
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .map(|v| v.get("ok") == Some(&serde_json::json!(true)))
        .unwrap_or(false)
}

fn start_server(st: &AppState) {
    let mut g = st.server.lock().unwrap();
    if g.as_ref().map(|c| c.id()).is_some() {
        if let Some(c) = g.as_mut() {
            if c.try_wait().ok().flatten().is_none() { return; } // 还活着
        }
    }
    st.log("starting server.mjs");
    // Node 运行时随包分发（bin/node/），外部用户机器不要求装 Node。
    // 只有在包内那份缺失时才退回系统 PATH——那种情况说明安装包不完整。
    let node_name = if cfg!(windows) { "node.exe" } else { "node" };
    let node_bin = st.root.join("bin/node").join(node_name);
    let node_bin = if node_bin.exists() {
        node_bin
    } else {
        st.log("警告：包内 Node 缺失，退回系统 node");
        PathBuf::from(node_name)
    };
    // ffmpeg 同样随包分发，bin/ffmpeg/{ffmpeg|ffmpeg.exe}
    let ff_name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    let ffmpeg = st.root.join("bin/ffmpeg").join(ff_name);
    let ffmpeg = if ffmpeg.exists() { Some(ffmpeg) } else { None };
    if let Some(ff) = &ffmpeg { st.log(&format!("ffmpeg: {}", ff.display())); }
    else { st.log("警告：包内 ffmpeg 缺失，交给脚本找系统 PATH"); }

    let mut cmd = Command::new(node_bin);
    cmd.arg("server.mjs")
        .current_dir(&st.root)
        .env("HOME", &st.home)
        .env("USER", std::env::var("USER").unwrap_or_else(|_| "lixiaohong".into()))
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    if let Some(src) = &st.media_src {
        cmd.env("TT_MEDIA_SOURCE", src);
        st.log(&format!("素材源（外壳注入）: {src}"));
    }
    if let Some(ui) = &st.ui_root {
        cmd.env("TT_UI_ROOT", ui);
        st.log(&format!("界面目录（外壳注入）: {ui}"));
    }
    if let Some(ff) = ffmpeg {
        cmd.env("FFMPEG_BIN", ff);
    }
    match cmd.spawn()
    {
        Ok(c) => { *g = Some(c); st.log("server spawned"); }
        Err(e) => st.log(&format!("server spawn failed: {}", e)),
    }
}

fn ensure_server(app: &AppHandle) {
    if let Some(st) = app.try_state::<AppState>() {
        if !server_alive(st.inner()) { start_server(st.inner()); }
    }
}

/* ---------- IPC 命令 ---------- */
#[tauri::command]
fn snapshot(st: State<'_, AppState>) -> serde_json::Value {
    let get = |route: &str| -> Option<serde_json::Value> {
        http_get(&format!("{}{}", st.base(), route), 3)
            .and_then(|s| serde_json::from_str(&s).ok())
    };
    let status = get("/api/status");
    let accounts = get("/api/accounts");
    let tools = get("/api/tools");
    let brain = get("/api/brain/decision");

    let me = accounts.as_ref()
        .and_then(|a| a.get("accounts"))
        .and_then(|a| a.as_array())
        .and_then(|a| a.iter().find(|x| x.get("name").and_then(|n| n.as_str()) == Some("default")).or_else(|| a.first()))
        .cloned();
    let session = me.as_ref().and_then(|m| m.get("session")).cloned()
        .or_else(|| status.as_ref().and_then(|s| s.get("session")).cloned());
    let account = me.as_ref().and_then(|m| m.get("label").or_else(|| m.get("name")))
        .and_then(|v| v.as_str()).unwrap_or("default").to_string();

    let decision_raw = brain.as_ref().and_then(|b| b.get("data").or_else(|| b.get("decision")).or(Some(b))).cloned();
    let decision = decision_raw.map(|d| serde_json::json!({
        "status": d.get("status").and_then(|v| v.as_str()).unwrap_or(""),
        "summary": d.get("summary").and_then(|v| v.as_str()).unwrap_or(""),
        "activity": d.get("activity").and_then(|a| a.get("hashtag")).and_then(|v| v.as_str()).unwrap_or(""),
    }));

    // 日志尾部
    let mut lines: Vec<String> = vec![];
    if let Ok(s) = std::fs::read_to_string(st.home.join(".toutiao-ops/sprite-app.log")) {
        for l in s.lines().rev().take(2) { lines.push(l.to_string()); }
    }
    if let Ok(q) = std::fs::read_to_string(st.home.join(".toutiao-ops/publish-queue.log")) {
        for l in q.lines().rev().take(4) { lines.push(l.to_string()); }
    }

    serde_json::json!({
        "ok": status.is_some(),
        "server": if status.is_some() { "running" } else { "stopped" },
        "protocol": status.as_ref().and_then(|s| s.get("protocol")).cloned(),
        "account": account,
        "session": session,
        "decision": decision,
        "tools": tools.as_ref().and_then(|t| t.get("count")).cloned(),
        "logTail": lines,
    })
}

/// 小精灵菜单点「扫码登录」时该开哪个账号的窗口：
/// 先用最近操作过的那账号，其次注册表里的活动账号，最后退回 default。
/// 避免多账号/改过名的用户被固定开成 default 把登录态写错账号。
fn pick_login_account(st: &AppState) -> Option<String> {
    let cur = BROWSER_ACCOUNT.lock().unwrap().clone();
    if !cur.is_empty() { return Some(cur); }
    let p = st.home.join(".toutiao-ops/intelligence/registry.json");
    if let Ok(s) = std::fs::read_to_string(&p) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&s) {
            if let Some(list) = v.get("accounts").and_then(|a| a.as_array()) {
                let pick = list.iter()
                    .find(|a| a.get("active").and_then(|x| x.as_bool()) == Some(true))
                    .or_else(|| list.first());
                if let Some(n) = pick.and_then(|a| a.get("name")).and_then(|n| n.as_str()) {
                    return Some(n.to_string());
                }
            }
        }
    }
    None
}

#[tauri::command]
fn open_view(app: AppHandle, st: State<'_, AppState>, view: String) {
    ensure_server(&app);
    // 需要真人交互/页面浏览的场景：直接用 Tauri 内嵌小窗口，不再拉起外部 Chromium
    if view == "login" || view == "browser" {
        let url = if view == "login" {
            "https://mp.toutiao.com/auth/page/login".to_string()
        } else {
            "https://mp.toutiao.com/profile_v4/index".to_string()
        };
        let _ = open_browser(app.clone(), Some(url), pick_login_account(&st));
        return;
    }
    let url = if view == "home" { st.base() } else { format!("{}/#{}", st.base(), view) };
    let _ = Command::new("open").arg(&url).spawn();
}

#[tauri::command]
fn restart_server(app: AppHandle) -> bool {
    if let Some(st) = app.try_state::<AppState>() {
        if let Some(c) = st.server.lock().unwrap().as_mut() { let _ = c.kill(); }
        std::thread::sleep(Duration::from_millis(500));
        start_server(st.inner());
    }
    std::thread::sleep(Duration::from_millis(1200));
    app.try_state::<AppState>().map(|s| server_alive(s.inner())).unwrap_or(false)
}

// 小精灵默认悬浮尺寸（贴合悟空图片比例 373:503，只保留精灵本体）
const SPRITE_W: f64 = 128.0;
const SPRITE_H: f64 = 172.0;

/* ---------- 菜单几何：小人固定，按钮排成一张「弓」 ----------
   规则：始终只有一个窗口；小人本体尺寸、屏幕位置全程不动。
   按钮排在同一段圆弧上：弧的两端拉直就是数学上的「弦」，弧 + 弦 = 弓形。
   弦竖直、弧朝小人那一侧收拢（顶点贴人），越往两端越向外张开——
   小人在下就往上张、在上就往下张，像一张搭好箭的弓。
   小人永远在弓的顶点附近，弓挂在空间更大的那一侧。
   按钮个数、大小、间距、弧度全部来自用户配置（设置面板里可改）。 */
const BTN_W: f64 = 76.0;       // 按钮基准宽（显示文字时）
const BTN_H: f64 = 34.0;       // 按钮基准高
const FAN_ANGLE_MIN: f64 = 40.0;     // 扇形最小张角（再小就挤成一条线）
const FAN_ANGLE_MAX: f64 = 220.0;    // 扇形最大张角（超过就是绕一圈了）
const FAN_R_MAX: f64 = 660.0; // 扇形最大半径（按钮多时宁可远一点，也不让扇子绕到小人背后）
const SHIFT_MAX: f64 = 56.0;  // 扇心最多侧移多少（贴边时补回被挤掉的横向空间）
const PAD_EDGE: f64 = 14.0;    // 窗口四周留白
const BUBBLE_H: f64 = 92.0;     // 气泡带高度：收起态冒泡时窗口临时往上长这么多
const INFO_W: f64 = 138.0;     // 字栏宽
const INFO_H: f64 = 168.0;     // 字栏高
const SET_W: f64 = 372.0;      // 设置卡片宽
const SET_H: f64 = 780.0;      // 设置卡片高（屏幕矮时自动压）
const SET_GAP: f64 = 10.0;     // 卡片与小人的间距
/* 分组面板（menu_style = panel）：贴着小人的一张窄卡片，12 项按组排成行。
   比扇面窄一半、不挡正文，符合 Raycast/Spotlight 一类的紧凑面板思路。 */
const PANEL_W: f64 = 300.0;      // 面板宽
const PANEL_H: f64 = 524.0;      // 面板高（12 行 + 4 组标题 + 内边距）
const PANEL_GAP: f64 = 12.0;     // 面板与小人的间距

/* ---------- 用户配置：~/.toutiao-ops/ui.json ----------
   设置面板读写的就是这个文件；每次展开都重新读，改完立即生效、不用重编译。
   前端和后端读同一份，所以按钮顺序/个数两边永远一致。 */
const MENU_IDS: [&str; 12] = [
    "msg", "task", "home", "login", "activity", "brain", "drafts", "video", "browser", "sync",
    "restart", "settings",
];

fn d_fan_angle() -> f64 { 150.0 }
fn d_menu_style() -> String { "panel".to_string() }
fn d_near_gap() -> f64 { 8.0 }
fn d_btn_gap() -> f64 { 10.0 }
fn d_btn_scale() -> f64 { 1.0 }
fn d_refresh() -> u64 { 6 }
fn d_menus() -> Vec<String> { MENU_IDS.iter().map(|s| s.to_string()).collect() }

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct UiConfig {
    #[serde(default = "d_menu_style")]
    menu_style: String, // 菜单形态：panel（紧凑分组面板，默认）/ fan（原扇形）
    fan_angle: f64,     // 扇形张角（度）：越大扇子开得越宽
    near_gap: f64,      // 按钮内缘离小人外框的距离
    btn_gap: f64,       // 相邻按钮纵向空隙
    btn_scale: f64,     // 按钮整体缩放（含字号）
    labels: bool,       // 按钮上是否显示文字
    hover_expand: bool, // 鼠标悬停即展开
    refresh_sec: u64,   // 摘要刷新间隔（秒）
    menus: Vec<String>, // 显示哪些菜单、按什么顺序
    sprite_scale: f64,  // 小人缩放（基准 128×172）
    sprite_idle: bool,  // 小人浮动动画
    sprite_image: String, // 形象：内置文件名，或自定义图片的绝对路径
    sprite_aspect: f64,   // 自定义形象的宽高比（0 = 用默认 128:172）；有值就按图片比例开窗，不裁不压
    side: String,       // 弓挂哪边：auto / left / right
    default_topics: String, // 默认话题（逗号分隔）：发布图文时自动以 #话题# 追加到正文末尾
    #[serde(default = "d_bubble_task")]
    bubble_task: bool,      // 任务/发布开始前，小精灵冒泡说一声在做什么
    #[serde(default = "d_bubble_sec")]
    bubble_sec: u64,        // 气泡停留秒数
}

fn d_bubble_task() -> bool { true }
fn d_bubble_sec() -> u64 { 8 }

impl Default for UiConfig {
    fn default() -> Self {
        Self {
            menu_style: d_menu_style(),
            fan_angle: d_fan_angle(),
            near_gap: d_near_gap(),
            btn_gap: d_btn_gap(),
            btn_scale: d_btn_scale(),
            labels: true,
            hover_expand: false,
            refresh_sec: d_refresh(),
            menus: d_menus(),
            sprite_scale: 1.0,
            sprite_idle: true,
            sprite_image: "wukong.png".to_string(),
            sprite_aspect: 0.0,
            side: "auto".to_string(),
            default_topics: String::new(),
            bubble_task: d_bubble_task(),
            bubble_sec: d_bubble_sec(),
        }
    }
}

impl UiConfig {
    /// 越界的值不报错，夹回合法区间；未知菜单 id 直接丢掉，全丢光就回到默认
    fn sanitize(mut self) -> Self {
        if !["panel", "fan"].contains(&self.menu_style.as_str()) {
            self.menu_style = "panel".to_string();
        }
        self.fan_angle = self.fan_angle.clamp(FAN_ANGLE_MIN, FAN_ANGLE_MAX);
        self.near_gap = self.near_gap.clamp(0.0, 80.0);
        self.btn_gap = self.btn_gap.clamp(0.0, 40.0);
        self.btn_scale = self.btn_scale.clamp(0.75, 1.45);
        self.refresh_sec = self.refresh_sec.clamp(2, 120);
        let mut out: Vec<String> = Vec::new();
        for m in &self.menus {
            if MENU_IDS.contains(&m.as_str()) && !out.iter().any(|x| x == m) {
                out.push(m.clone());
            }
        }
        if out.is_empty() { out = d_menus(); }
        // 新增菜单项自动补齐：老配置里没有 video，补到「草稿」后面，避免新入口永远不显示
        if !out.iter().any(|x| x == "video") {
            let at = out.iter().position(|x| x == "drafts").map(|i| i + 1).unwrap_or(out.len());
            out.insert(at, "video".to_string());
        }
        self.menus = out;
        self.sprite_scale = self.sprite_scale.clamp(0.6, 1.6);
        if self.sprite_image.trim().is_empty() {
            self.sprite_image = "wukong.png".to_string();
        }
        self.sprite_aspect = if self.sprite_aspect > 0.2 { self.sprite_aspect.clamp(0.2, 3.0) } else { 0.0 };
        if !["auto", "left", "right", "up", "down"].contains(&self.side.as_str()) {
            self.side = "auto".to_string();
        }
        // 气泡停留时间：太短看不清，太长挡脸
        self.bubble_sec = self.bubble_sec.clamp(3, 30);
        // 默认话题：压成一行、去多余空白、最多 80 字（防止整段正文被误填进来）
        self.default_topics = self.default_topics
            .split_whitespace().collect::<Vec<_>>().join(" ")
            .chars().take(80).collect();
        self
    }
}

fn ui_path(home: &std::path::Path) -> PathBuf { home.join(".toutiao-ops/ui.json") }

/// 当前配置（拿不到状态就返回默认值，任何路径都不会因此崩）
fn ui_cfg(app: &AppHandle) -> UiConfig {
    app.try_state::<AppState>().map(|st| load_ui(&st.home)).unwrap_or_default()
}

/// 小人本体的实际尺寸：基准 128×172 乘配置里的缩放。
/// 换了自定义形象就按图片自己的宽高比开窗（高度不变、宽度跟着比例走），
/// 这样 object-fit:contain 正好填满，既不会裁掉一块，也不会两边留黑边。
fn sprite_box(cfg: &UiConfig) -> (f64, f64) {
    let h = SPRITE_H * cfg.sprite_scale;
    if cfg.sprite_aspect > 0.2 {
        (h * cfg.sprite_aspect, h)
    } else {
        (SPRITE_W * cfg.sprite_scale, h)
    }
}

/// 弓挂哪边：auto 看桌面空间，left/right 是用户强制
fn bow_side(cfg: &UiConfig, space_l: f64, space_r: f64) -> bool {
    match cfg.side.as_str() {
        "left" => true,
        "right" => false,
        _ => space_l >= space_r,
    }
}

fn load_ui(home: &std::path::Path) -> UiConfig {
    if let Ok(txt) = std::fs::read_to_string(ui_path(home)) {
        if let Ok(c) = serde_json::from_str::<UiConfig>(&txt) { return c.sanitize(); }
    }
    // 兼容上一版只有 {"maxFlare":30} 的 bow.json，升级不丢用户已调好的弧度
    if let Ok(txt) = std::fs::read_to_string(home.join(".toutiao-ops/bow.json")) {
        if let Ok(c) = serde_json::from_str::<UiConfig>(&txt) { return c.sanitize(); }
    }
    UiConfig::default()
}

fn save_ui(home: &std::path::Path, cfg: &UiConfig) -> Result<(), String> {
    let p = ui_path(home);
    if let Some(d) = p.parent() { let _ = std::fs::create_dir_all(d); }
    let txt = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    std::fs::write(&p, txt).map_err(|e| e.to_string())
}

/// 取当前配置（前端启动时拉一次，设置面板也用它回填）
#[tauri::command]
fn get_ui_config(st: State<'_, AppState>) -> UiConfig {
    load_ui(&st.home)
}

/// 标准 base64（不引第三方库，就为把自定义形象塞成 data URL 给 <img>）
fn b64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for c in data.chunks(3) {
        let n = ((c[0] as u32) << 16)
            | ((*c.get(1).unwrap_or(&0) as u32) << 8)
            | (*c.get(2).unwrap_or(&0) as u32);
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

fn mime_of(path: &str) -> &'static str {
    let p = path.to_lowercase();
    if p.ends_with(".jpg") || p.ends_with(".jpeg") { "image/jpeg" }
    else if p.ends_with(".webp") { "image/webp" }
    else if p.ends_with(".gif") { "image/gif" }
    else { "image/png" }
}

fn avatar_data_url(path: &std::path::Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    if bytes.is_empty() || bytes.len() > 8 * 1024 * 1024 { return None; }
    Some(format!("data:{};base64,{}", mime_of(&path.to_string_lossy()), b64(&bytes)))
}

/// 自定义形象：配置里存的是绝对路径，读成 data URL 给前端（webview 不能直接读本地文件）
#[tauri::command]
fn sprite_avatar(st: State<'_, AppState>) -> Option<String> {
    let cfg = load_ui(&st.home);
    if !cfg.sprite_image.starts_with('/') { return None; }
    avatar_data_url(std::path::Path::new(&cfg.sprite_image))
}

/// 前端选好一张图（canvas 缩过）传字节过来：落到 ~/.toutiao-ops/avatar.<ext> 并写进配置
#[tauri::command]
fn save_avatar(st: State<'_, AppState>, bytes: Vec<u8>, ext: Option<String>) -> Option<serde_json::Value> {
    let ext = ext.unwrap_or_else(|| "png".to_string());
    let ext = ext.trim_start_matches('.').to_lowercase();
    if !["png", "jpg", "jpeg", "webp", "gif"].contains(&ext.as_str()) { return None; }
    if bytes.is_empty() || bytes.len() > 8 * 1024 * 1024 { return None; }
    let dir = st.home.join(".toutiao-ops");
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join(format!("avatar.{}", ext));
    std::fs::write(&path, &bytes).ok()?;
    let mut cfg = load_ui(&st.home);
    cfg.sprite_image = path.to_string_lossy().to_string();
    let _ = save_ui(&st.home, &cfg);
    st.log(&format!("ui: avatar -> {} ({} KB)", path.display(), bytes.len() / 1024));
    let url = avatar_data_url(&path);
    Some(serde_json::json!({
        "path": cfg.sprite_image, "dataUrl": url, "ok": url.is_some()
    }))
}

/// 前端调试日志：把 JS 里的报错/关键节点写进同一个 sprite-app.log，
/// 透明无边框窗口没有 devtools，只能靠这条通道看问题。
#[tauri::command]
fn dbg_log(st: State<'_, AppState>, msg: String) {
    st.log(&format!("js: {}", msg));
}

/// 保存配置：先 sanitize 再落盘，返回真正生效的值（前端拿它回显）
#[tauri::command]
fn save_ui_config(st: State<'_, AppState>, cfg: UiConfig) -> serde_json::Value {
    let c = cfg.sanitize();
    let ok = save_ui(&st.home, &c).is_ok();
    st.log(&format!(
        "ui: saved fan={:.0} near={:.0} gap={:.0} scale={:.2} labels={} hover={} refresh={}s menus={}",
        c.fan_angle, c.near_gap, c.btn_gap, c.btn_scale, c.labels, c.hover_expand,
        c.refresh_sec, c.menus.join(",")));
    serde_json::json!({ "ok": ok, "config": c })
}

struct PanelLayout {
    ox: f64,       // 小人中心在展开窗口内的 x
    oy: f64,       // 小人中心在展开窗口内的 y
    w: f64,        // 展开窗口宽
    h: f64,        // 展开窗口高
    left: bool,    // 字栏贴在左边（否则右边）
    theta: f64,    // 本次实际的扇形张角（度）
    radius: f64,   // 本次的扇形半径（按钮中心到小人中心）
    btn_w: f64,    // 本次按钮宽（受「显示文字 / 缩放」影响）
    btn_h: f64,    // 本次按钮高
    btn_scale: f64,// 按钮缩放（前端据此缩放字号）
    labels: bool,  // 是否显示文字
    total: usize,      // 菜单总项数
    visible: usize,    // 这一次实际摆出来的项数（放不下就少摆几个，靠滚动查看）
    phi: f64,          // 扇形朝向（度）：0=右 90=下 180=左 270=上
    pts: Vec<[f64; 2]>, // 每个按钮中心在窗口内的坐标
    rots: Vec<f64>,    // 每个按钮的旋转角（度）：跟着扇骨微微张开
    style: String,     // "fan" 扇形 / "panel" 分组面板
    panel: [f64; 4],   // 分组面板矩形 [x,y,w,h]（窗口内坐标），fan 模式为 [0,0,0,0]
}
static PANEL_LAYOUT: Mutex<Option<PanelLayout>> = Mutex::new(None);
/// 收起态是否正为气泡把窗口撑高（撑高/收回必须成对，否则小人会漂移）
static BUBBLE_UP: AtomicBool = AtomicBool::new(false);

/// 取精灵默认位置（逻辑坐标，右侧偏上，上下都留出张扇的地方）
fn primary_monitor_origin(app: &AppHandle) -> (f64, f64) {
    let (wx, wy, ww, wh) = screen_rect(app);
    let (sw, _sh) = sprite_box(&ui_cfg(app));
    // 右边缘留 24 边距；纵向放在可用区 20% 处，保证扇面向上/向下都伸得开
    (wx + ww - sw - 24.0, wy + wh * 0.20)
}

fn show_sprite(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("panel") {
        let _ = w.show();
        return;
    }
    // 加时间戳参数绕过 WebView 缓存
    let url = format!("index.html?v={}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs());
    // 定位到屏幕右上角（菜单栏下方），避免遮挡工作区
    let (px, py) = primary_monitor_origin(app);
    let (sw, sh) = sprite_box(&ui_cfg(app));
    let _ = WebviewWindowBuilder::new(app, "panel", tauri::WebviewUrl::App(url.into()))
        .title("头条小精灵")
        .inner_size(sw, sh)
        .min_inner_size(sw, sh)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        // 关闭窗口投影：透明窗口默认仍会在窗口矩形外画一圈阴影，
        // 深色壁纸看不出，浅色壁纸就是"小人背后有块暗底"。必须关掉。
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        // 窗口未获焦点时，第一次按下也直接传给内容（否则首次点击只激活窗口，拖不动）
        .accept_first_mouse(true)
        .position(px, py)
        .build();
}

/// 主屏可用区域（逻辑坐标，已扣掉菜单栏）
fn screen_rect(app: &AppHandle) -> (f64, f64, f64, f64) {
    app.primary_monitor().ok().flatten().map(|m| {
        let s = m.scale_factor();
        let a = m.work_area();
        (a.position.x as f64 / s, a.position.y as f64 / s,
         a.size.width as f64 / s, a.size.height as f64 / s)
    }).unwrap_or((0.0, 40.0, 1440.0, 860.0))
}

/// 算出「小人在 scx,scy」时这张弓长什么样、窗口该多大。
/// 小人的屏幕坐标是输入，永远不会被这里改动。
///
/// 几何（三条都不再靠试角度凑）：
///   1. **等距**：相邻按钮中心纵向间隔固定 = BTN_H + BTN_GAP，首尾不再被三角函数挤扁
///      （以前按圆心角均分，纵向投影在两端只有中间的 cos(θ/2)≈0.59 倍，所以头尾贴着）。
///   2. **顶点贴人**：离小人最近的那个按钮（弓的顶点）落在小人的纵坐标上，
///      内缘只留 NEAR_GAP；不再是「中点最远、要留 100px」。
///   3. **弓背朝外**：小人所在的纵坐标处离小人最远（弓背），两端收紧贴人（弦）。
///      小人在下 → 弓背朝上；小人在上 → 弓背朝下；居中 → 左右对称。
///      用圆弧实现：flare(d) = R - √(R²-d²)，d 是到「小人纵坐标」的纵向距离，
///      R 由「最远端正好收进 MAX_FLARE」反解，所以不管小人在列里的哪一端，弓的弧度都一样。
/* ---------- 菜单几何：一把打开的扇子 ----------
   小人就是扇子的转轴。按钮沿一段「椭圆弧」等弧长排开，弧心落在小人身上：
   用椭圆而不是正圆，是因为屏幕经常是"一边空一边窄"——
   贴右边缘时横向只有几十像素、纵向却有几百，正圆扇形必然挤爆或飞出屏幕，
   椭圆可以按两个方向各自还剩多少空间压扁，永远排得下且不重叠。
   方向不写死左右：整圈枚举，小人在底部自然朝上、在顶部自然朝下，
   只有上下都放不开时才退到左右或斜向。 */

/// 沿 ang 方向、从小人中心出发还能走多远（已扣按钮半尺寸 + 贴边留白）
fn dist_edge(ang: f64, scx: f64, scy: f64, mx: f64, my: f64, mw: f64, mh: f64,
             hw: f64, hh: f64) -> f64 {
    let pad = 6.0;
    let (c, s) = (ang.cos(), ang.sin());
    let ex = if c > 1e-6 { (mx + mw - pad - hw - scx) / c }
             else if c < -1e-6 { (mx + pad + hw - scx) / c }
             else { f64::INFINITY };
    let ey = if s > 1e-6 { (my + mh - pad - hh - scy) / s }
             else if s < -1e-6 { (my + pad + hh - scy) / s }
             else { f64::INFINITY };
    ex.min(ey).max(0.0)
}

/// 椭圆弧从 0 到 θ 的弧长（辛普森式数值积分，够用且稳定）
fn ellipse_arc(a: f64, b: f64, theta: f64) -> f64 {
    if theta <= 1e-6 { return 0.0; }
    let steps = 48;
    let dt = theta / steps as f64;
    let sp = |t: f64| {
        let (c, s) = (t.cos(), t.sin());
        (a * a * s * s + b * b * c * c).sqrt()
    };
    let mut acc = 0.0;
    for i in 0..steps {
        let t0 = dt * (i as f64);
        let t1 = dt * ((i + 1) as f64);
        acc += dt / 6.0 * (sp(t0) + 4.0 * sp(0.5 * (t0 + t1)) + sp(t1));
    }
    acc
}

/// 求张角：先试着用配置的理想角度，放不下就张得更大，最多到半圈（π）
fn solve_theta(a: f64, b: f64, need: f64, ideal: f64) -> f64 {
    if need <= 1.0 { return 0.0; }
    if ellipse_arc(a, b, ideal) >= need { return ideal; }
    if ellipse_arc(a, b, std::f64::consts::PI) <= need { return std::f64::consts::PI; }
    let (mut lo, mut hi) = (ideal, std::f64::consts::PI);
    for _ in 0..28 {
        let mid = 0.5 * (lo + hi);
        if ellipse_arc(a, b, mid) >= need { hi = mid } else { lo = mid }
    }
    hi
}

/// 椭圆弧上按「等弧长」取 n 个点：按钮之间间距才真正均匀，不会两端挤中间松
fn ellipse_pts(scx: f64, scy: f64, phi: f64, theta: f64, a: f64, b: f64, n: usize)
    -> Vec<[f64; 2]> {
    let mut out = Vec::with_capacity(n);
    if n == 0 { return out; }
    let (ux, uy) = (phi.cos(), phi.sin());      // 主向单位向量
    let (vx, vy) = (-phi.sin(), phi.cos());     // 法向单位向量
    let pt = |t: f64| -> [f64; 2] {
        let (c, s) = (t.cos(), t.sin());
        [scx + a * c * ux + b * s * vx, scy + a * c * uy + b * s * vy]
    };
    if n == 1 { out.push(pt(0.0)); return out; }
    if theta <= 1e-6 { for _ in 0..n { out.push(pt(0.0)); } return out; }

    // 累计弧长表 → 等分反查（比按参数角均分准得多）
    let h = theta / 2.0;
    let steps = 240usize;
    let dt = theta / steps as f64;
    let sp = |t: f64| {
        let (c, s) = (t.cos(), t.sin());
        (a * a * s * s + b * b * c * c).sqrt()
    };
    let mut acc = vec![0.0f64; steps + 1];
    for i in 1..=steps {
        let t0 = -h + dt * ((i - 1) as f64);
        let t1 = -h + dt * (i as f64);
        acc[i] = acc[i - 1] + 0.5 * (sp(t0) + sp(t1)) * dt;
    }
    let total = acc[steps].max(1e-9);
    for k in 0..n {
        let target = total * (k as f64) / ((n - 1) as f64);
        let (mut lo, mut hi) = (0usize, steps);
        while lo < hi {
            let mid = (lo + hi) / 2;
            if acc[mid] < target { lo = mid + 1 } else { hi = mid }
        }
        let i = lo.max(1);
        let seg = (acc[i] - acc[i - 1]).max(1e-9);
        let t0 = -h + dt * ((i - 1) as f64);
        out.push(pt(t0 + dt * ((target - acc[i - 1]) / seg)));
    }
    out
}

/// 把扇形硬收进屏幕：① 太宽就缩半轴 ② 太偏就平移扇心，直到所有按钮都进屏。
/// 返回收敛后的（扇心, 半轴, 按钮点）。cnt 是"这次摆几个"。
#[allow(clippy::too_many_arguments)]
fn converge_to_screen(
    scx: f64, scy: f64, sw: f64, sh: f64,
    ix0: f64, ix1: f64,
    mx: f64, my: f64, mw: f64, mh: f64,
    phi: f64, theta: f64,
    mut ccx: f64, mut ccy: f64, mut a: f64, mut b: f64,
    cnt: usize, btn_w: f64, btn_h: f64,
) -> (f64, f64, f64, f64, Vec<[f64; 2]>) {
    let margin = PAD_EDGE;
    let mut pts = ellipse_pts(ccx, ccy, phi, theta, a, b, cnt);
    for _ in 0..64 {
        pts = ellipse_pts(ccx, ccy, phi, theta, a, b, cnt);
        let (mut px0, mut px1, mut py0, mut py1) =
            (f64::INFINITY, f64::NEG_INFINITY, f64::INFINITY, f64::NEG_INFINITY);
        for q in &pts {
            px0 = px0.min(q[0] - btn_w / 2.0); px1 = px1.max(q[0] + btn_w / 2.0);
            py0 = py0.min(q[1] - btn_h / 2.0); py1 = py1.max(q[1] + btn_h / 2.0);
        }
        // 尺寸：连小人、字栏一起算，超过可用区就整体缩（否则窗口本身放不下）
        let x0 = px0.min(scx - sw / 2.0).min(scx + ix0);
        let x1 = px1.max(scx + sw / 2.0).max(scx + ix1);
        let y0 = py0.min(scy - sh / 2.0).min(scy - INFO_H / 2.0);
        let y1 = py1.max(scy + sh / 2.0).max(scy + INFO_H / 2.0);
        if x1 - x0 > mw - 2.0 * margin || y1 - y0 > mh - 2.0 * margin {
            a *= 0.94; b *= 0.94;
            ccx = scx + (ccx - scx) * 0.94;
            ccy = scy + (ccy - scy) * 0.94;
            continue;
        }
        // 位置：按钮包围盒压到哪条边，就把扇心朝里推多少（小人不动）
        let dx = if px0 < mx + margin { (mx + margin) - px0 }
                 else if px1 > mx + mw - margin { (mx + mw - margin) - px1 }
                 else { 0.0 };
        let dy = if py0 < my + margin { (my + margin) - py0 }
                 else if py1 > my + mh - margin { (my + mh - margin) - py1 }
                 else { 0.0 };
        if dx.abs() < 0.5 && dy.abs() < 0.5 { break; }
        ccx += dx;
        ccy += dy;
    }
    pts = ellipse_pts(ccx, ccy, phi, theta, a, b, cnt);
    (ccx, ccy, a, b, pts)
}

/// 这一段弧上最多能「不挤」地摆几个：相邻按钮的直线距离不小于 min_d。
/// 用二分查最大的那个数。放不下就少摆几个，剩下的交给滚动，而不是硬挤成一团。
fn max_spaced(ccx: f64, ccy: f64, phi: f64, theta: f64,
              a: f64, b: f64, n: usize, min_d: f64) -> usize {
    if n <= 1 { return n; }
    let ok = |k: usize| -> bool {
        if k <= 1 { return true; }
        let q = ellipse_pts(ccx, ccy, phi, theta, a, b, k);
        q.windows(2).all(|w| {
            let dx = w[1][0] - w[0][0];
            let dy = w[1][1] - w[0][1];
            (dx * dx + dy * dy).sqrt() >= min_d
        })
    };
    if ok(n) { return n; }
    let (mut lo, mut hi) = (1usize, n);
    while lo < hi {
        let mid = (lo + hi + 1) / 2;
        if ok(mid) { lo = mid } else { hi = mid - 1 }
    }
    lo.max(1)
}

fn bow_layout(app: &AppHandle, scx: f64, scy: f64) -> PanelLayout {
    let cfg = ui_cfg(app);
    let (sw, sh) = sprite_box(&cfg);
    let n = cfg.menus.len().max(1);
    let btn_scale = cfg.btn_scale;
    // 只显示图标时按钮收成方块（宽度跟高度走），显示文字时才用 76 的宽
    let btn_w = (if cfg.labels { BTN_W } else { BTN_H }) * btn_scale;
    let btn_h = BTN_H * btn_scale;
    let (mx, my, mw, mh) = screen_rect(app);

    // 相邻按钮中心要走的最小弧长（按钮横着放，切向吃的是它自己的宽）
    let step_need = btn_w + cfg.btn_gap.max(2.0);
    let need = if n > 1 { step_need * (n - 1) as f64 } else { 0.0 };
    let theta_ideal = cfg.fan_angle.to_radians();
    // 半径下限：按钮内缘离小人 near_gap
    let r0 = (sw.max(sh) / 2.0 + cfg.near_gap + btn_h / 2.0).max(40.0);
    // 理想半径：正圆时让张角正好等于配置值
    let r_ideal = if n > 1 { (need / theta_ideal).max(r0) } else { r0 };
    // 真放不下时可以拉长到「半圈刚好装下」为止，再长就离人太远了

    let p = std::f64::consts::PI;
    let forced = match cfg.side.as_str() {
        "down"  => Some(p * 0.5),
        "up"    => Some(p * 1.5),
        "left"  => Some(p),
        "right" => Some(0.0),
        _ => None,
    };

    // 候选方向：整圈每 10°
    let mut cands: Vec<f64> = Vec::new();
    match forced {
        Some(a) => cands.push(a),
        None => {
            let mut a = 0.0f64;
            while a < 2.0 * p - 1e-6 { cands.push(a); a += p / 18.0; }
        }
    }

    // 每个方向求一个「能装下的最大椭圆」，再挑最好的。
    // 评分 = 椭圆越圆越舒展越好（几何平均半轴），上下方向额外加权：
    // 小人在底部就往上长、在顶部就往下长，不必再靠左右兜着。
    // 法向半轴 b 有下限：太扁会让按钮挤成并排的两列、看着像叠在一起。
    let b_min = btn_w / 2.0 + 10.0;
    let mut best: Option<(f64, f64, f64, f64, f64, f64, f64)> = None;   // phi,cx,cy,a,b,theta,score
    let mut fallback: Option<(f64, f64, f64, f64, f64, f64, f64)> = None;
    for &phi in &cands {
        let a_lim = dist_edge(phi, scx, scy, mx, my, mw, mh, btn_w / 2.0, btn_h / 2.0);
        let b_pos = dist_edge(phi + p * 0.5, scx, scy, mx, my, mw, mh, btn_w / 2.0, btn_h / 2.0);
        let b_neg = dist_edge(phi - p * 0.5, scx, scy, mx, my, mw, mh, btn_w / 2.0, btn_h / 2.0);
        let mut a = r_ideal.min(a_lim).max(4.0);
        let mut lb = b_pos.min(b_neg);
        // 法向被一边挤窄时（典型：小人贴屏幕右边缘、扇形想往上/下长），
        // 把扇心朝宽的那边挪一点，让扇面有地方铺开——小人本身不动。
        let mut shift = 0.0f64;
        if lb < b_min {
            let s0 = ((b_pos - b_neg) / 2.0).clamp(-SHIFT_MAX, SHIFT_MAX);
            lb = (b_pos - s0).min(b_neg + s0);
            shift = s0;
        }
        let b = r_ideal.min(lb).max(4.0);

        /* 张角优先保持配置值（这才是扇子），靠**放大半径**把按钮摊开：
           先把半轴 a 撑大到「弧长刚好够」，撑不下才扩张角。
           反过来（先扩角）会让扇子绕到小人背后，既难看又容易被屏幕裁掉。 */
        let mut theta = theta_ideal;
        if n > 1 && ellipse_arc(a, b, theta_ideal) < need - 0.5 {
            let a_cap = a_lim.min(FAN_R_MAX).max(a);
            if ellipse_arc(a_cap, b, theta_ideal) >= need - 0.5 {
                let (mut lo, mut hi) = (a, a_cap);
                for _ in 0..26 {
                    let mid = 0.5 * (lo + hi);
                    if ellipse_arc(mid, b, theta_ideal) >= need { hi = mid } else { lo = mid }
                }
                a = hi;
            } else {
                a = a_cap;
                theta = solve_theta(a, b, need, theta_ideal);
            }
        }
        // 扇心（按钮围着的那个点）相对小人的位置
        let (ux2, uy2) = (phi.cos(), phi.sin());
        let (ccx, ccy) = (scx + shift * (-uy2), scy + shift * ux2);

        let ok = n <= 1 || ellipse_arc(a, b, theta) >= need - 0.5;
        let score_extra = shift.abs();   // 扇心偏得越少越好
        // 圆度用「较短的半轴」衡量：拉长主轴把椭圆摊扁不该算加分
        let round = a.min(b);
        // 越接近「正上 / 正下」越优先：权重连续，避免几个方向同分时选到偏斜的那个
        let dv = (phi - p * 0.5).abs().min((phi - p * 1.5).abs()).min((phi + p * 1.5).abs());
        let vert = 1.0 + 0.35 * (1.0 - (dv / (p * 0.5)).min(1.0));
        let score = round * vert + if ok { 30.0 } else { 0.0 };
        let cand = (phi, ccx, ccy, a, b, theta, score - score_extra * 0.35);
        if b >= b_min && a >= r0 * 0.6 {
            if best.map_or(true, |c| cand.6 > c.6) { best = Some(cand); }
        } else if fallback.map_or(true, |c| cand.6 > c.6) {
            fallback = Some(cand);
        }
    }
    let (phi, ccx, ccy, mut a, mut b, theta, _) =
        best.or(fallback).unwrap_or((cands[0], scx, scy, r0, r0, 0.0, 0.0));

    // 字栏贴在小人身上：挂上下时放侧面（左右空间大的那侧），挂左右时放另一侧
    let space_l = scx - mx;
    let space_r = mx + mw - scx;
    let left = bow_side(&cfg, space_l, space_r);
    let (ix0, ix1) = if left {
        (-sw / 2.0 - 10.0 - INFO_W, -sw / 2.0 - 10.0)
    } else {
        (sw / 2.0 + 10.0, sw / 2.0 + 10.0 + INFO_W)
    };

    /* 最后一道硬约束（四个角落都靠它）：把扇形硬收进屏幕。
       然后算「这一屏能摆几个」——放不下就不硬挤，少摆几个、其余滚动查看。 */
    let (mut ccx, mut ccy, mut a, mut b, mut pts) = converge_to_screen(
        scx, scy, sw, sh, ix0, ix1, mx, my, mw, mh, phi, theta,
        ccx, ccy, a, b, n, btn_w, btn_h,
    );
    // 不挤的底线：中心距至少一个按钮宽（再小就真的叠上了）
    let min_d = btn_w + 1.0;
    let mut cnt = n;
    for _ in 0..3 {
        let k = max_spaced(ccx, ccy, phi, theta, a, b, cnt, min_d);
        if k == cnt { break; }
        cnt = k;
        // 少了几个，扇形会更松：重新收敛一次，窗口也跟着收
        let r = converge_to_screen(scx, scy, sw, sh, ix0, ix1, mx, my, mw, mh, phi, theta,
                                   ccx, ccy, a, b, cnt, btn_w, btn_h);
        ccx = r.0; ccy = r.1; a = r.2; b = r.3; pts = r.4;
    }
    let vis = cnt;

    // 窗口 = 小人 ∪ 字栏 ∪ 所有按钮（相对小人中心）
    let mut xmin = (-sw / 2.0).min(ix0);
    let mut xmax = (sw / 2.0).max(ix1);
    let mut ymin = (-sh / 2.0).min(-INFO_H / 2.0);
    let mut ymax = (sh / 2.0).max(INFO_H / 2.0);
    for q in &pts {
        let (rx, ry) = (q[0] - scx, q[1] - scy);
        xmin = xmin.min(rx - btn_w / 2.0);
        xmax = xmax.max(rx + btn_w / 2.0);
        ymin = ymin.min(ry - btn_h / 2.0);
        ymax = ymax.max(ry + btn_h / 2.0);
    }
    // 窗口本身也别超出屏幕：万一（小人被拖到屏幕外）窗口比屏幕大，就把尺寸夹回来
    let w_out = (xmax - xmin + 2.0 * PAD_EDGE).min(mw).round();
    let h_out = (ymax - ymin + 2.0 * PAD_EDGE).min(mh).round();
    let ox = -xmin + PAD_EDGE;
    let oy = -ymin + PAD_EDGE;

    // 按钮跟着扇骨轻轻转一点（端点最斜，正中间不转），看着像打开的扇骨
    let rots: Vec<f64> = pts.iter().map(|q| {
        let ang = (q[1] - ccy).atan2(q[0] - ccx) - phi;
        let ang = (ang + p).rem_euclid(2.0 * p) - p;   // 归一到 [-π, π]
        (ang.to_degrees() * 0.28 * 100.0).round() / 100.0
    }).collect();

    PanelLayout {
        ox,
        oy,
        w: w_out,
        h: h_out,
        left,
        theta: theta.to_degrees(),
        radius: (a + b) / 2.0,
        btn_w,
        btn_h,
        btn_scale,
        labels: cfg.labels,
        total: n,
        visible: vis,
        phi: phi.to_degrees(),
        pts: pts.iter().map(|q| [(q[0] - scx + ox).round(), (q[1] - scy + oy).round()]).collect(),
        rots,
        style: "fan".to_string(),
        panel: [0.0, 0.0, 0.0, 0.0],
    }
}

/// 分组面板布局：一张贴着小人的窄卡片，12 项按 4 组排成行。
/// 屏幕装不下就收窄高度、内部滚动（前端负责），窗口始终不越屏；小人在窗口里的锚点照旧返回。
fn panel_layout(app: &AppHandle, scx: f64, scy: f64) -> PanelLayout {
    let cfg = ui_cfg(app);
    let (sw, sh) = sprite_box(&cfg);
    let (mx, my, mw, mh) = screen_rect(app);
    let n = cfg.menus.len().max(1);

    // 挂在空间大的一侧（沿用扇形的选边规则，用户也可强制）
    let left = bow_side(&cfg, scx - mx, mx + mw - scx);
    let pw = PANEL_W.min(mw - 2.0 * PAD_EDGE);
    // 高度：每项 32 + 4 组标题 22 + 底栏 40 + 上下留白；屏幕矮就夹到屏幕内，剩余前端滚动
    let need_h = (n as f64) * 32.0 + 4.0 * 22.0 + 40.0 + 24.0;
    let ph = need_h.min(mh - 2.0 * PAD_EDGE).max(160.0);

    // 面板中心相对小人中心：横向贴着小人外沿留 PANEL_GAP，纵向尽量居中于小人
    let side_off = sw / 2.0 + PANEL_GAP + pw / 2.0;
    let pcx = if left { scx - side_off } else { scx + side_off };
    let mut pcy = scy;
    // 夹进屏幕（上下都留 PAD_EDGE）
    pcy = pcy.max(my + PAD_EDGE + ph / 2.0).min(my + mh - PAD_EDGE - ph / 2.0);

    // 窗口 = 小人 ∪ 面板
    let p_l = pcx - pw / 2.0;
    let p_r = pcx + pw / 2.0;
    let p_t = pcy - ph / 2.0;
    let p_b = pcy + ph / 2.0;
    let xmin = (-sw / 2.0).min(p_l - scx);
    let xmax = (sw / 2.0).max(p_r - scx);
    let ymin = (-sh / 2.0).min(p_t - scy);
    let ymax = (sh / 2.0).max(p_b - scy);
    let w = (xmax - xmin + 2.0 * PAD_EDGE).round();
    let h = (ymax - ymin + 2.0 * PAD_EDGE).round().min(mh);
    let ox = (-xmin + PAD_EDGE).round();
    let oy = (-ymin + PAD_EDGE).round();
    // 面板矩形换成窗口内坐标
    let panel = [
        (p_l - scx + ox).round(),
        (p_t - scy + oy).round(),
        pw.round(),
        ph.round(),
    ];

    PanelLayout {
        ox, oy, w, h, left,
        theta: 0.0, radius: 0.0,
        btn_w: pw.round(), btn_h: 32.0, btn_scale: 1.0,
        labels: cfg.labels,
        total: n, visible: n, phi: 0.0,
        pts: Vec::new(), rots: Vec::new(),
        style: "panel".to_string(),
        panel,
    }
}

/// 展开/收起：窗口围绕小人原地"长胖/收回"，小人一个像素都不动。
/// 返回前端摆图所需的一切：小人中心在窗口里的点 + 每个按钮的中心坐标。
#[tauri::command]
fn toggle_panel(app: AppHandle, expanded: bool) -> Option<serde_json::Value> {
    let w = app.get_webview_window("panel")?;
    let cfg = ui_cfg(&app);
    let (sw, sh) = sprite_box(&cfg);
    let scale = w.scale_factor().unwrap_or(1.0);
    let pos = w.outer_position().ok()?;
    let pos_l = (pos.x as f64 / scale, pos.y as f64 / scale);

    if expanded {
        // 此刻是收起态：窗口正好是小人本体大小，小人中心 = 窗口中心
        let scx = pos_l.0 + sw / 2.0;
        let scy = pos_l.1 + sh / 2.0;
        let lay = if cfg.menu_style == "fan" { bow_layout(&app, scx, scy) } else { panel_layout(&app, scx, scy) };
        let _ = w.set_size(tauri::Size::Logical(tauri::LogicalSize { width: lay.w, height: lay.h }));
        let _ = w.set_position(tauri::Position::Logical(tauri::LogicalPosition {
            x: (scx - lay.ox).round(), y: (scy - lay.oy).round(),
        }));
        let pts = lay.pts.clone();
        let rots = lay.rots.clone();
        let left = lay.left;
        let (fan_deg, fan_r) = (lay.theta, lay.radius);
        let (bw, bh, bs, labels) = (lay.btn_w, lay.btn_h, lay.btn_scale, lay.labels);
        let (total, vis, phi_deg) = (lay.total, lay.visible, lay.phi);
        let (ox, oy, ww, hh) = (lay.ox, lay.oy, lay.w, lay.h);
        let (style, panel) = (lay.style.clone(), lay.panel);
        *PANEL_LAYOUT.lock().unwrap() = Some(lay);
        if let Some(st) = app.try_state::<AppState>() {
            st.log(&format!(
                "menu[{}]: sprite=({:.0},{:.0}) win={:.0}x{:.0} anchor=({:.0},{:.0}) left={} n={}/{} panel={:?} angle={:.0} r={:.0} pts={}",
                style, scx, scy, ww, hh, ox, oy, left, vis, total, panel, fan_deg, fan_r,
                serde_json::to_string(&pts).unwrap_or_default()));
        }
        Some(serde_json::json!({
            "style": style, "panel": panel,
            "ox": ox, "oy": oy, "w": ww, "h": hh, "left": left,
            "pts": pts, "rots": rots, "btnW": bw, "btnH": bh, "btnScale": bs, "labels": labels,
            "fanAngle": fan_deg, "fanRadius": fan_r, "phi": phi_deg,
            "total": total, "visible": vis,
            "infoW": INFO_W, "infoH": INFO_H,
            "spriteW": sw, "spriteH": sh, "spriteScale": cfg.sprite_scale,
            "spriteIdle": cfg.sprite_idle, "spriteImage": cfg.sprite_image,
            "spriteAspect": cfg.sprite_aspect,
        }))
    } else {
        let lay = PANEL_LAYOUT.lock().unwrap().take();
        let (scx, scy) = match lay {
            Some(l) => (pos_l.0 + l.ox, pos_l.1 + l.oy),
            // 没记录（比如中途重启）：以当前窗口中心当小人，仅找回尺寸
            None => (pos_l.0 + sw / 2.0, pos_l.1 + sh / 2.0),
        };
        let _ = w.set_size(tauri::Size::Logical(tauri::LogicalSize { width: sw, height: sh }));
        let _ = w.set_position(tauri::Position::Logical(tauri::LogicalPosition {
            x: (scx - sw / 2.0).round(), y: (scy - sh / 2.0).round(),
        }));
        Some(serde_json::json!({
            "style": cfg.menu_style, "panel": [0.0, 0.0, 0.0, 0.0],
            "ox": sw / 2.0, "oy": sh / 2.0, "w": sw, "h": sh,
            "left": true, "pts": [], "rots": [], "btnW": BTN_W, "btnH": BTN_H,
            "total": cfg.menus.len(), "visible": 0, "phi": 0.0,
            "infoW": INFO_W, "infoH": INFO_H,
            "spriteW": sw, "spriteH": sh, "spriteScale": cfg.sprite_scale,
            "spriteIdle": cfg.sprite_idle, "spriteImage": cfg.sprite_image,
            "spriteAspect": cfg.sprite_aspect,
        }))
    }
}

/// 冒泡时把窗口往上临时撑高一条，让气泡有地方显示，小人保持在屏幕原位不动。
/// 只处理收起态：展开态/设置态窗口本来就够大，前端直接把气泡画在小人上方。
/// 撑高与收回成对执行（BUBBLE_UP 保证幂等），否则小人会一点点往上漂。
#[tauri::command]
fn bubble_show(app: AppHandle, show: bool) -> Option<serde_json::Value> {
    let w = app.get_webview_window("panel")?;
    let cfg = ui_cfg(&app);
    let (sw, sh) = sprite_box(&cfg);
    let expanded = PANEL_LAYOUT.lock().unwrap().is_some();
    if expanded {
        // 展开态：窗口足够大，不动尺寸，只告诉前端气泡画多高
        return Some(serde_json::json!({
            "expanded": true, "bubbleH": BUBBLE_H,
            "spriteW": sw, "spriteH": sh,
        }));
    }

    let scale = w.scale_factor().unwrap_or(1.0);
    let pos = w.outer_position().ok()?;
    let (px, py) = (pos.x as f64 / scale, pos.y as f64 / scale);

    let already = BUBBLE_UP.swap(show, Ordering::SeqCst);
    if already == show {
        return Some(serde_json::json!({ "expanded": false, "already": true }));
    }

    let h = if show { sh + BUBBLE_H } else { sh };
    let wy = if show { py - BUBBLE_H } else { py + BUBBLE_H };
    let _ = w.set_size(tauri::Size::Logical(tauri::LogicalSize { width: sw, height: h }));
    let _ = w.set_position(tauri::Position::Logical(tauri::LogicalPosition {
        x: px.round(), y: wy.round(),
    }));

    let oy = if show { BUBBLE_H + sh / 2.0 } else { sh / 2.0 };
    Some(serde_json::json!({
        "expanded": false,
        "ox": sw / 2.0, "oy": oy, "w": sw, "h": h,
        "bubbleH": if show { BUBBLE_H } else { 0.0 },
        "left": true, "pts": [], "rots": [],
        "btnW": BTN_W, "btnH": BTN_H,
        "total": cfg.menus.len(), "visible": 0, "phi": 0.0,
        "infoW": INFO_W, "infoH": INFO_H,
        "spriteW": sw, "spriteH": sh, "spriteScale": cfg.sprite_scale,
        "spriteIdle": cfg.sprite_idle, "spriteImage": cfg.sprite_image,
        "spriteAspect": cfg.sprite_aspect,
    }))
}

/// 服务地址给前端：精灵要直接轮询任务表/气泡，端口可能不是默认值，别写死
#[tauri::command]
fn server_base(st: State<'_, AppState>) -> String {
    st.base()
}

/// 打开设置：窗口围绕小人「长胖」到能放下一张设置卡片，小人仍然一个像素不动。
/// 卡片放在小人外侧（哪边空放哪边），纵向以小人居中并夹在屏幕内。
/// 返回卡片在窗口内的位置尺寸，前端据此把 .settings 摆上去。
#[tauri::command]
fn open_settings(app: AppHandle) -> Option<serde_json::Value> {
    let w = app.get_webview_window("panel")?;
    let scale = w.scale_factor().unwrap_or(1.0);
    let pos = w.outer_position().ok()?;
    let pos_l = (pos.x as f64 / scale, pos.y as f64 / scale);
    let cfg = ui_cfg(&app);
    let (sw, sh) = sprite_box(&cfg);
    // 小人屏幕坐标：已展开/已在设置里就用记录的锚点，收起态就是窗口中心
    let (scx, scy) = match PANEL_LAYOUT.lock().unwrap().as_ref() {
        Some(l) => (pos_l.0 + l.ox, pos_l.1 + l.oy),
        None => (pos_l.0 + sw / 2.0, pos_l.1 + sh / 2.0),
    };
    let (mx, my, mw, mh) = screen_rect(&app);
    let space_l = scx - mx;
    let space_r = mx + mw - scx;
    let left = bow_side(&cfg, space_l, space_r);

    let card_w = SET_W.min(mw - 40.0).max(300.0);
    let card_h = SET_H.min(mh - 32.0).max(320.0);
    let card_x = if left {
        (scx - sw / 2.0 - SET_GAP - card_w).max(mx + 8.0)
    } else {
        (scx + sw / 2.0 + SET_GAP).min(mx + mw - card_w - 8.0)
    };
    let card_y = (scy - card_h / 2.0).clamp(my + 8.0, my + mh - card_h - 8.0);

    // 窗口 = 卡片 ∪ 小人（卡片和人都得在窗内，否则被裁掉）
    let xmin = card_x.min(scx - sw / 2.0);
    let xmax = (card_x + card_w).max(scx + sw / 2.0);
    let ymin = card_y.min(scy - sh / 2.0);
    let ymax = (card_y + card_h).max(scy + sh / 2.0);
    let (ww, hh) = (xmax - xmin + 2.0 * PAD_EDGE, ymax - ymin + 2.0 * PAD_EDGE);
    let (ox, oy) = (scx - xmin + PAD_EDGE, scy - ymin + PAD_EDGE);

    let _ = w.set_size(tauri::Size::Logical(tauri::LogicalSize { width: ww, height: hh }));
    // 系统会把窗口挡回菜单栏下面：位置被夹过之后必须用**实际**落点反算锚点，
    // 否则小人会跟着窗口漂几像素（之前就漂了 6px）。
    let wx = (scx - ox).round().clamp(mx, (mx + mw - ww).max(mx));
    let wy = (scy - oy).round().clamp(my, (my + mh - hh).max(my));
    let _ = w.set_position(tauri::Position::Logical(tauri::LogicalPosition { x: wx, y: wy }));
    let (ox, oy) = (scx - wx, scy - wy);
    // 记下锚点：收起来时 toggle_panel(false) 靠它把小人放回原处
    *PANEL_LAYOUT.lock().unwrap() = Some(PanelLayout {
        ox, oy, w: ww, h: hh, left, theta: cfg.fan_angle, radius: 0.0,
        btn_w: BTN_W * cfg.btn_scale, btn_h: BTN_H * cfg.btn_scale,
        btn_scale: cfg.btn_scale, labels: cfg.labels,
        total: cfg.menus.len(), visible: 0, phi: 0.0,
        pts: Vec::new(), rots: Vec::new(),
        style: cfg.menu_style.clone(), panel: [0.0, 0.0, 0.0, 0.0],
    });
    if let Some(st) = app.try_state::<AppState>() {
        st.log(&format!(
            "settings: sprite=({:.0},{:.0}) win={:.0}x{:.0} card=({:.0},{:.0}) {:.0}x{:.0} left={}",
            scx, scy, ww, hh, card_x, card_y, card_w, card_h, left));
    }
    Some(serde_json::json!({
        "ox": ox, "oy": oy, "w": ww, "h": hh, "left": left,
        "cardX": card_x - xmin + PAD_EDGE, "cardY": card_y - ymin + PAD_EDGE,
        "cardW": card_w, "cardH": card_h,
        "btnW": BTN_W, "btnH": BTN_H, "rots": [], "total": cfg.menus.len(), "visible": 0, "phi": 0.0,
        "infoW": INFO_W, "infoH": INFO_H,
        "spriteW": sw, "spriteH": sh, "spriteScale": cfg.sprite_scale,
        "spriteIdle": cfg.sprite_idle, "spriteImage": cfg.sprite_image,
        "spriteAspect": cfg.sprite_aspect,
    }))
}

/// 计算信息框应弹出到窗口内的哪个角（依据精灵在屏幕的象限）。
/// 精灵在屏幕左侧→信息框放右下，右侧→左下；在上→偏下，在下→偏上。
/// 返回窗口内信息框中心的 left/top 及方位标记，供前端做「从扇柄滑出」动画。
#[tauri::command]
fn info_anchor(app: AppHandle) -> serde_json::Value {
    let monitor = app.primary_monitor().ok().flatten();
    let (mx, my, mw, mh, scale) = monitor.map(|m| {
        let s = m.scale_factor();
        (m.position().x as f64 / s, m.position().y as f64 / s,
         m.size().width as f64 / s, m.size().height as f64 / s, s)
    }).unwrap_or((0.0, 0.0, 1440.0, 900.0, 1.0));
    // 精灵中心（展开窗口中心，逻辑坐标）
    let (cx, cy) = app.get_webview_window("panel")
        .and_then(|w| {
            let p = w.outer_position().ok()?;
            let s = w.outer_size().ok()?;
            Some((p.x as f64 / scale + s.width as f64 / 2.0 / scale,
                  p.y as f64 / scale + s.height as f64 / 2.0 / scale))
        })
        .unwrap_or((mx + mw / 2.0, my + mh / 2.0));
    let h_right = cx > mx + mw / 2.0;   // 精灵在屏幕右半
    let v_bottom = cy > my + mh / 2.0;  // 精灵在屏幕下半
    // 窗口内信息框中心（420×420，中心悟空 210,210）
    let left = if h_right { 120.0 } else { 300.0 };
    let top  = if v_bottom { 120.0 } else { 300.0 };
    let h = if h_right { "left" } else { "right" };
    let v = if v_bottom { "up" } else { "down" };
    serde_json::json!({ "left": left, "top": top, "h": h, "v": v,
                        "cx": cx, "cy": cy })
}

/// 通用窗口拖动：整个精灵区域按住即可拖动（window 原生拖动）
#[tauri::command]
fn drag_window(app: AppHandle) {
    if let Some(w) = app.get_webview_window("panel") {
        let _ = w.start_dragging();
    }
}

/// 窗口当前位置（逻辑坐标）。前端按住小人时先取一次，之后按鼠标位移自己搬窗口——
/// 不依赖系统 drag-region/start_dragging，按多久、拖多远都跟手。
#[tauri::command]
fn window_pos(app: AppHandle) -> Option<serde_json::Value> {
    let w = app.get_webview_window("panel")?;
    let s = w.scale_factor().unwrap_or(1.0);
    let p = w.outer_position().ok()?;
    Some(serde_json::json!([p.x as f64 / s, p.y as f64 / s]))
}

/// 把窗口搬到逻辑坐标 (x,y)
#[tauri::command]
fn move_window(app: AppHandle, x: f64, y: f64) {
    if let Some(w) = app.get_webview_window("panel") {
        let _ = w.set_position(tauri::Position::Logical(tauri::LogicalPosition { x, y }));
    }
}

/* ---------- 内嵌浏览器小窗口（替代外部 Chromium） ---------- */

// 小窗口尺寸：够看清页面，但不遮挡其它窗口工作；不置顶、有标题栏、可缩放可关闭
const BROWSER_W: f64 = 480.0;
const BROWSER_H: f64 = 680.0;
const LOGIN_KEYS: &[&str] = &["sessionid", "sessionid_ss", "sid_tt", "sid_ucp_v1", "sid_guard", "uid_tt"];

static BROWSER_WATCHING: AtomicBool = AtomicBool::new(false);
// 每个账号各自记住上次同步的 sessionid，多账号互不干扰
static LAST_SESSION_ID: std::sync::LazyLock<Mutex<HashMap<String, String>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));
static BROWSER_ACCOUNT: Mutex<String> = Mutex::new(String::new());
// 已处理的窗口请求 id，避免重复打开
static LAST_WINDOW_REQ: Mutex<String> = Mutex::new(String::new());

/// 账号名规范化：空/非法字符统一收敛，避免窗口 label 与 profile 漂移。
fn norm_account(account: &str) -> String {
    let s = account.trim();
    if s.is_empty() { return "default".into(); }
    s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect()
}

/// 每个账号独立的 WebView 窗口 label。不同 label ⇒ 不同 WKWebView ⇒ 不共享页面状态。
fn browser_label(account: &str) -> String { format!("browser_{}", norm_account(account)) }

/// 从窗口 label 反推账号，供 cookie watcher 把登录态写回正确的 state.json。
fn account_of_label(label: &str) -> Option<String> {
    label.strip_prefix("browser_").map(|s| s.to_string())
}

/// 由账号名稳定派生 16 字节 UUID，用作 WKWebsiteDataStore(forIdentifier:) 的标识。
/// 同一账号每次启动得到同一个 profile ⇒ Cookie/localStorage 由系统持久化、跨重启不丢；
/// 不同账号得到不同 profile ⇒ 登录态彻底隔离，不会串号。
fn profile_id(account: &str) -> [u8; 16] {
    // FNV-1a 64 位双种子，展开成 16 字节；无外部依赖且完全确定
    let a = norm_account(account);
    let mut id = [0u8; 16];
    for (seed, slot) in [(0xcbf29ce484222325u64, 0usize), (0x84222325cbf29ce4u64, 8usize)] {
        let mut h = seed;
        for b in a.as_bytes() { h ^= *b as u64; h = h.wrapping_mul(0x100000001b3); }
        id[slot..slot + 8].copy_from_slice(&h.to_le_bytes());
    }
    id
}

/// 在指定账号的小窗执行 JS 并同步取回结果（走 WKWebView evaluateJavaScript，同源、带登录态）。
/// 用 channel 把 eval_with_callback 的异步结果转成同步返回，失败/超时返回 None。
/// account 决定操作哪个窗口，杜绝多账号串到别的窗口上。
fn eval_js(app: &AppHandle, account: &str, js: &str, timeout_ms: u64) -> Option<String> {
    let w = app.get_webview_window(&browser_label(account))?;
    let (tx, rx) = std::sync::mpsc::channel();
    let tx = std::sync::Mutex::new(tx);
    w.eval_with_callback(js, move |res| {
        if let Ok(t) = tx.lock() { let _ = t.send(res); }
    }).ok()?;
    rx.recv_timeout(Duration::from_millis(timeout_ms)).ok()
}

/// JSON 字符串转义：把 Rust &str 变成可安全内嵌进 JS 的字符串字面量（含引号/换行/反斜杠）。
/// 把话题串拆成 `#话题#` 片段。调用方可能传 `话题A,话题B`、`#话题A# #话题B#`、
/// 或带中文逗号/顿号/空格混写；这里统一去 # 去空白，最多保留 5 个（再多像堆砌关键词）。
fn topics_tag(topic: &str) -> Vec<String> {
    topic
        .split(|c: char| c == ',' || c == '，' || c == '、' || c == ';' || c == '；' || c.is_whitespace())
        .map(|s| s.trim().trim_matches('#').trim())
        .filter(|s| !s.is_empty())
        .take(5)
        .map(|s| format!("#{}#", s))
        .collect()
}

fn js_str(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

/// 把账号 state.json 里的登录 cookie 注入该账号专属的 WKWebView profile。
/// 每个账号走自己的 browser_<account> 窗口 + 独立 WKWebsiteDataStore，登录态互不干扰。
/// 注意：wry 写入 NSHTTPCookie 时用 cookie.domain()（会自动剥前导点），因此这里直接用
/// Cookie::build 保留 domain/path/httpOnly/secure，不再手工拼字符串丢标志。
fn inject_login_cookies(app: &AppHandle, account: &str) -> usize {
    let w = match app.get_webview_window(&browser_label(account)) { Some(w) => w, None => return 0 };
    let home = app.try_state::<AppState>().map(|s| s.home.clone())
        .unwrap_or_else(|| PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| "/Users/lixiaohong".into())));
    let path = home.join(".toutiao-ops/accounts").join(norm_account(account)).join("state.json");
    let txt = match std::fs::read_to_string(&path) { Ok(t) => t, Err(_) => return 0 };
    let state: serde_json::Value = match serde_json::from_str(&txt) { Ok(v) => v, Err(_) => return 0 };
    let cookies = match state.get("cookies").and_then(|v| v.as_array()) { Some(c) => c, None => return 0 };
    let mut n = 0;
    for c in cookies {
        let name = c.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let value = c.get("value").and_then(|v| v.as_str()).unwrap_or("");
        if name.is_empty() || value.is_empty() { continue; }
        let domain = c.get("domain").and_then(|v| v.as_str()).unwrap_or(".toutiao.com");
        if !domain.contains("toutiao") && !domain.contains("snssdk") { continue; }
        let path_c = c.get("path").and_then(|v| v.as_str()).unwrap_or("/");
        // 关键补偿：cookie crate 的 domain() 会剥掉一个前导点，而 wry 正是用 domain()
        // 构造 NSHTTPCookieDomain；NSHTTPCookie 对不带点的 domain 视为 host-only，
        // 登录 cookie 就只对 toutiao.com 生效，mp.toutiao.com 收不到 → 仍跳登录页。
        // 域 cookie 传双点，让 wry 最终拿到 ".toutiao.com"；主机专属 cookie 原样保留。
        let domain_for_wry = if domain.starts_with('.') { format!(".{}", domain) } else { domain.to_string() };
        // 保留原始标志：HttpOnly/Secure 不影响服务端认证，但对 WKWebView 的 cookie 归属至关重要。
        let mut b = Cookie::build((name.to_string(), value.to_string()))
            .domain(domain_for_wry)
            .path(path_c.to_string());
        if c.get("httpOnly").and_then(|v| v.as_bool()).unwrap_or(false) { b = b.http_only(true); }
        if c.get("secure").and_then(|v| v.as_bool()).unwrap_or(false) { b = b.secure(true); }
        if w.set_cookie(b.build()).is_ok() { n += 1; }
    }
    n
}

/// 处理 AI 写稿请求（type=compose）：打开发布页 → 注入登录态 → 等编辑器就绪 → 注入标题/正文 →
/// 按 action 存草稿或发布 → 回写 status（filled / draft / published / failed）。
/// 全程在 WKWebView 真实页面里用页面自身 JS 填表，等同真人操作，风控友好。
fn compose_in_browser(app: &AppHandle, req: &serde_json::Value, req_path: &std::path::Path) {
    let kind = req.get("kind").and_then(|v| v.as_str()).unwrap_or("article");
    let title = req.get("title").and_then(|v| v.as_str()).unwrap_or("");
    let content_raw = req.get("content").and_then(|v| v.as_str()).unwrap_or("");
    let action = req.get("action").and_then(|v| v.as_str()).unwrap_or("draft");
    let account = req.get("account").and_then(|v| v.as_str()).unwrap_or("default").to_string();
    let url = req.get("url").and_then(|v| v.as_str()).map(|s| s.to_string());
    // 发布参数：作品声明（引用AI/取材网络…）、头条首发、话题。页面上有点的就点，没有的跳过。
    // 话题：调用方显式传入优先；没传就回落到设置面板里的「默认话题」，
    // 这样不指定话题时图文也会自动带上（设置里留空 = 不加话题）。
    let mut topic = req.get("topic").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if topic.trim().is_empty() {
        topic = ui_cfg(app).default_topics;
    }
    let declaration = req.get("declaration").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let first_publish = req.get("first_publish").and_then(|v| v.as_bool()).unwrap_or(false);
    // 发送完成（发布/存草稿）后自动收起小窗，不留一个空页面在桌面上
    let hide_after = req.get("hideAfter").and_then(|v| v.as_bool()).unwrap_or(true);
    let account_for_open = Some(account.clone());

    let mark = |status: &str, detail: &str| {
        if let Ok(txt) = std::fs::read_to_string(req_path) {
            if let Ok(mut d) = serde_json::from_str::<serde_json::Value>(&txt) {
                d["status"] = serde_json::json!(status);
                d["detail"] = serde_json::json!(detail);
                d["account"] = serde_json::json!(account); // 账号核对：状态里明确记录，多账号不混
                d["composedAt"] = serde_json::json!(
                    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs()
                );
                let _ = std::fs::write(req_path, serde_json::to_string_pretty(&d).unwrap_or_default());
            }
        }
    };

    if content_raw.is_empty() { mark("failed", "正文为空"); return; }
    // 视频页没有正文编辑器（只有「视频简介」），而且必须先在页面上传本地视频文件；
    // WKWebView 的 eval 改不了 input[type=file]（浏览器安全限制），小窗通道发不了视频。
    // 视频走草稿队列：draft-queue 用 xigua/upload-video?pgc_id=&from=draft 发草稿箱里已上传好的视频。
    if kind == "video" {
        mark("failed", "视频不能在小窗直接发：需先上传视频文件。请用草稿队列（草稿箱里的视频稿）或手动上传后发。");
        return;
    }
    // 话题：图文发布页没有话题控件（实测过，只有「头条首发」「作品声明」），
    // 所以图文的话题只能落到正文末尾的 #话题#，这是页面上唯一能带上话题的位置。
    // 微头条有话题输入框，走后面的输入通道，不拼正文（否则正文和话题框会出现两份）。
    let mut content = content_raw.to_string();
    let mut topic_note = String::from("topic:none");
    if !topic.is_empty() && kind == "article" {
        let tags = topics_tag(&topic);
        if !tags.is_empty() {
            // 正文里已经手写了这个话题就跳过，避免同一话题出现两次
            let missing: Vec<String> = tags.iter().filter(|t| !content.contains(t.as_str())).cloned().collect();
            if missing.is_empty() {
                topic_note = format!("topic:already({})", tags.join(" "));
            } else {
                // 只补一个换行：ProseMirror 里 execCommand('insertText') 的每个 \n 会变成
                // 一个空段落（实测 "\n\n" 渲染出 4 个空行），一个换行刚好是一段间隔。
                content = format!("{}\n{}", content.trim_end(), missing.join(" "));
                topic_note = format!("topic:appended({})", missing.join(" "));
            }
        }
    }

    // 第一步：打开头条首页（而非发布页），让 webview 完全初始化并拿到 cookie 上下文
    if !open_browser(app.clone(), Some("https://mp.toutiao.com/".into()), account_for_open.clone()) {
        mark("failed", "打开头条首页失败"); return;
    }
    std::thread::sleep(Duration::from_millis(2500));

    // 第二步：把该账号 state.json 的登录态注入它自己的 profile（窗口已在 open_browser 里建好）
    let injected = inject_login_cookies(app, &account);
    std::thread::sleep(Duration::from_millis(800));
    // 读回验证必须用 cookies() 读全部：wry 的 cookies_for_url 做的是
    // cookie.domain() == url.domain() 精确匹配，mp.toutiao.com 永远匹配不上 .toutiao.com 域 cookie，
    // 会把所有登录 cookie 过滤掉，造成"注入失败"的假象。
    let verify = (|| -> String {
        let w = match app.get_webview_window(&browser_label(&account)) { Some(w) => w, None => return "no_window".into() };
        match w.cookies() {
            Ok(cs) => {
                let keys: Vec<&str> = cs.iter().map(|c| c.name())
                    .filter(|n| LOGIN_KEYS.contains(n)).collect();
                format!("total={} login_keys={:?}", cs.len(), keys)
            }
            Err(e) => format!("read_err={}", e),
        }
    })();
    if let Some(st) = app.try_state::<AppState>() {
        st.log(&format!("compose cookie injected: {} account={} | verify={}", injected, account, verify));
    }

    // 第三步：确认有登录 cookie 后再导航到发布页；否则注入一次后仍尝试（让用户看到登录页可手动补登）
    let target = url.unwrap_or_else(|| "https://mp.toutiao.com/profile_v4/weitoutiao/publish".into());
    let nav_js = format!("location.href={}", js_str(&target));
    let _ = eval_js(app, &account, &nav_js, 2000);
    std::thread::sleep(Duration::from_millis(2000));

    // 等编辑器就绪（最多 ~36s）。图文必须等到 .ProseMirror 且「作品声明」区渲染出来
    // （span.byte-checkbox-inner-text 出现）—— 之前只认 textarea，标题框一到就往下填，
    // 结果正文 no_body、勾选全 miss：编辑器比标题框晚挂载。
    let probe = if kind == "article" {
        "(function(){var e=document.querySelector('.ProseMirror');var c=document.querySelectorAll('span.byte-checkbox-inner-text').length;return ((e&&c>0)?'ready':'wait')+':'+c+'@'+location.href.slice(0,80);})()"
    } else {
        "(function(){var e=document.querySelector('[contenteditable=\"true\"]');return (e?'ready':'wait')+':'+location.href.slice(0,80);})()"
    };
    let mut ready = false;
    let mut last_probe = String::from("no_eval_response");
    for _ in 0..72 {
        std::thread::sleep(Duration::from_millis(500));
        if let Some(r) = eval_js(app, &account, probe, 2000) {
            last_probe = r.clone();
            if r.contains("ready") { ready = true; break; }
        }
    }
    if !ready {
        // 诊断：抓页面 URL 判断是登录页 / 验证页 / 单纯加载失败
        let diag_js = "(function(){var u=location.href;var t=document.title||'';var b=(document.body&&document.body.innerText||'').replace(/\\s+/g,' ').slice(0,120);return JSON.stringify({url:u.slice(0,140),title:t,body:b});})()";
        let diag = eval_js(app, &account, diag_js, 3000).unwrap_or_else(|| "diag_fail".into());
        // eval_with_callback 返回的是 JSON 转义字符串，URL 的 / 变成 \/，两种形式都要匹配。
        // 正常情况 state.json 的登录态已注入该账号专属 profile，不会走到这里；
        // 仅当 Cookie 过期/失效时才需真人在对应小窗里扫码补登。
        let is_login = last_probe.contains("auth/page/login") || last_probe.contains("auth\\/page\\/login")
            || diag.contains("auth/page/login") || diag.contains("auth\\/page\\/login");
        if is_login {
            mark("need_login", &format!("账号 {} 登录态已失效，请在该账号的小窗里扫码登录一次后重试（cookie读回:{}）", account, verify));
        } else {
            mark("failed", &format!("账号 {} 编辑器未就绪 | cookie读回:{} | probe={} | page={}", account, verify, last_probe, diag));
        }
        return;
    }

    // 填正文：execCommand('insertText') 在头条 ProseMirror 上实测有效（paste/beforeinput 都无效）。
    // 先 selectAll+delete 覆盖旧内容；返回实际字数，填少了就重试（编辑器刚挂载时首次聚焦可能落在空处）。
    let want_len = content.chars().count() as i64;
    let fill_body = format!(
        "(function(){{var e=document.querySelector('.ProseMirror,[contenteditable=\"true\"]');if(!e)return 'no_body';e.focus();document.execCommand('selectAll',false,null);document.execCommand('delete',false,null);var ok=document.execCommand('insertText',false,{});return 'body:'+((e.innerText||'').trim().length)+' ok='+ok;}})()",
        js_str(&content)
    );
    let mut body_res = String::from("body:?");
    for _ in 0..3 {
        body_res = eval_js(app, &account, &fill_body, 6000).unwrap_or_else(|| "body:?".into());
        let got: i64 = body_res
            .split_whitespace()
            .find_map(|p| p.strip_prefix("body:").and_then(|n| n.parse().ok()))
            .unwrap_or(0);
        if got >= (want_len / 2).max(10) { break; }
        std::thread::sleep(Duration::from_millis(1200));
    }

    // 图文另填标题（textarea）
    let mut title_res = String::new();
    if kind == "article" && !title.is_empty() {
        let fill_title = format!(
            "(function(){{var ts=document.querySelectorAll('textarea');var t=null;for(var i=0;i<ts.length;i++){{if((ts[i].getAttribute('placeholder')||'').indexOf('标题')>=0){{t=ts[i];break;}}}}if(!t)t=ts[0];if(!t)return 'no_title';var s=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;s.call(t,{});t.dispatchEvent(new Event('input',{{bubbles:true}}));return 'title:'+t.value.length;}})()",
            js_str(title)
        );
        title_res = eval_js(app, &account, &fill_title, 5000).unwrap_or_else(|| "title:?".into());
    }

    let detail = format!("{} {} {}", body_res, title_res, topic_note);

    // 发布参数：头条首发 / 作品声明 / 话题。
    // 图文页实测只有「头条首发」「作品声明」，没有「原创」「话题」控件 —— 这两项不存在，
    // 所以 declaration 里写「原创」不会被当成静默失败，下面会把 miss 项记进 detail。
    let mut opt_res = String::from("opt:none");
    {
        let mut want: Vec<String> = Vec::new();
        if first_publish { want.push("头条首发".to_string()); }
        for d in declaration.split(',') {
            let d = d.trim();
            if d.is_empty() { continue; }
            let full = match d {
                "个人观点" => "个人观点，仅供参考",
                "虚构演绎" => "虚构演绎，故事经历",
                "投资观点" => "投资观点，仅供参考",
                "健康医疗" => "健康医疗分享，仅供参考",
                other => other,
            };
            want.push(full.to_string());
        }
        if !want.is_empty() {
            let js = format!(
                "(function(){{var want={};var ok=[],miss=[];var es=document.querySelectorAll('span.byte-checkbox-inner-text,label span,span,label');for(var i=0;i<want.length;i++){{var w=want[i],hit=null;for(var j=0;j<es.length;j++){{var e=es[j];if(e.children.length===0&&(e.textContent||'').trim()===w){{hit=e;break;}}}}if(hit){{(hit.closest('label')||hit.parentElement||hit).click();ok.push(w);}}else{{miss.push(w);}}}}return 'opt:ok='+ok.join('/')+' miss='+miss.join('/');}})()",
                serde_json::to_string(&want).unwrap_or_else(|_| "[]".to_string())
            );
            if let Some(r) = eval_js(app, &account, &js, 5000) { opt_res = r; }
        }
    }
    // 话题：微头条页有「话题」入口；图文页没有话题控件，图文的话题已在上面前置拼进正文末尾。
    // 微头条话题框一次只能选一个，传多个时只取第一个，避免把 "a,b" 整串塞进搜索框。
    if !topic.is_empty() && kind == "weitoutiao" {
        let all = topics_tag(&topic);
        let one = all.first().map(|s| s.trim_matches('#').to_string()).unwrap_or_default();
        if one.is_empty() {
            opt_res = format!("{} topic:empty", opt_res);
        } else {
            let js = format!(
                "(function(){{var ts=document.querySelectorAll('input');var t=null;for(var i=0;i<ts.length;i++){{var p=ts[i].getAttribute('placeholder')||'';if(p.indexOf('话题')>=0||p.indexOf('搜索')>=0){{t=ts[i];break;}}}}if(!t)return ' topic:no_input';t.focus();var s=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;s.call(t,{});t.dispatchEvent(new Event('input',{{bubbles:true}}));return ' topic:filled';}})()",
                js_str(&one)
            );
            if let Some(r) = eval_js(app, &account, &js, 4000) {
                opt_res = format!("{}{}{}", opt_res, r, if all.len() > 1 { format!("(只填首个,共{}个)", all.len()) } else { String::new() });
            }
        }
    }
    let detail = format!("{} {}", detail, opt_res);
    // 图文页没有「存草稿」按钮：内容自己存草稿（页脚「草稿保存中」→「草稿已保存」）。
    // 所以 article+draft 只需等自动保存落盘，再去点按钮反而是 no_btn。
    if kind == "article" && action == "draft" {
        let foot_js = "(function(){var s='';var es=document.querySelectorAll('[class*=\"footer-tip-save\"]');for(var i=0;i<es.length;i++)s+=(es[i].innerText||'');return s;})()";
        let mut saved = false;
        for _ in 0..20 {
            std::thread::sleep(Duration::from_millis(1000));
            if let Some(r) = eval_js(app, &account, foot_js, 3000) {
                if r.contains("已保存") && !r.contains("保存中") && !r.contains("将自动保存") { saved = true; break; }
            }
        }
        let body_ok = !body_res.contains("no_body") && !body_res.contains("body:0");
        if !body_ok {
            mark("failed", &format!("{} 正文没填进去", detail));
            return;
        }
        mark(if saved { "draft" } else { "failed" }, &format!("{} auto_save={}", detail, saved));
        if hide_after && saved {
            if let Some(w) = app.get_webview_window(&browser_label(&account)) { let _ = w.hide(); }
            if let Some(st) = app.try_state::<AppState>() {
                st.log(&format!("compose done, window hidden account={} action=draft(auto-save)", account));
            }
        }
        return;
    }

    // 图文走「预览并发布」（没有裸「发布」按钮）；微头条是「发布」；微头条草稿是「存草稿」
    let btn_text = if action == "publish" {
        if kind == "article" { "预览并发布" } else { "发布" }
    } else { "存草稿" };
    // 找并点击目标按钮（文本精确匹配优先，取最后一个——页面常有隐藏的重复按钮）
    let click_js = format!(
        "(function(){{var bs=document.querySelectorAll('button');var hit=null;for(var i=0;i<bs.length;i++){{var t=(bs[i].innerText||'').trim();if(t==={}){{hit=bs[i];}}}}if(!hit)return 'no_btn';hit.click();return 'clicked';}})()",
        js_str(btn_text)
    );
    std::thread::sleep(Duration::from_millis(800));
    let click_res = eval_js(app, &account, &click_js, 5000).unwrap_or_else(|| "click:?".into());

    // 发布有二次确认弹层（图文还要先过预览页），重试几次再判断；存草稿一般没有
    let clicked = click_res.contains("clicked");
    if action == "publish" {
        std::thread::sleep(Duration::from_millis(2500));
        let confirm_js = "(function(){var bs=document.querySelectorAll('button,div[role=button]');for(var i=0;i<bs.length;i++){var t=(bs[i].innerText||'').trim();if(t==='确认发布'||t==='发布'){bs[i].click();return 'confirmed';}}return 'no_confirm';})()";
        let mut confirmed = false;
        for _ in 0..6 {
            if let Some(r) = eval_js(app, &account, confirm_js, 5000) {
                if r.contains("confirmed") { confirmed = true; break; }
            }
            std::thread::sleep(Duration::from_millis(1500));
        }
        std::thread::sleep(Duration::from_millis(4000));
        mark(if clicked { "published" } else { "failed" }, &format!("{} confirm={}", detail, confirmed));
    } else {
        std::thread::sleep(Duration::from_millis(2500));
        mark(if clicked { "draft" } else { "failed" }, &detail);
    }

    // 发送完成（发布/存草稿点成功）后自动收起小窗，桌面不留一个空发布页；
    // 失败或需要登录时不隐藏，用户还得靠这个窗口看原因/扫码。
    if hide_after && clicked {
        std::thread::sleep(Duration::from_millis(1200));
        if let Some(w) = app.get_webview_window(&browser_label(&account)) {
            let _ = w.hide();
        }
        if let Some(st) = app.try_state::<AppState>() {
            st.log(&format!("compose done, window hidden account={} action={}", account, action));
        }
    }
}

/// 轮询 ~/.toutiao-ops/window-request.json：
/// MCP/脚本/自动化遇到必须真人交互的操作（写操作 a_bogus 风控、扫码、验证）时写此文件，
/// 小精灵读取后在内嵌小窗打开对应页面，不弹独立浏览器打扰用户。
/// 请求格式：{ "id": "唯一ID", "url": "https://...", "account": "default", "reason": "说明" }
fn start_window_request_watcher(app: &AppHandle) {
    let h = app.clone();
    std::thread::spawn(move || {
        let req_path = h.try_state::<AppState>()
            .map(|s| s.home.join(".toutiao-ops/window-request.json"))
            .unwrap_or_else(|| PathBuf::from("/Users/lixiaohong/.toutiao-ops/window-request.json"));
        loop {
            std::thread::sleep(Duration::from_secs(2));
            let Ok(txt) = std::fs::read_to_string(&req_path) else { continue };
            let Ok(req) = serde_json::from_str::<serde_json::Value>(&txt) else { continue };
            let id = req.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if id.is_empty() { continue; }
            // 陈旧请求跳过（重启后 LAST_WINDOW_REQ 内存态丢失，避免重复处理上次的写稿）
            let created = req.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(0);
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs() as i64;
            if created > 0 && now - created > 180 { continue; }
            {
                let mut last = LAST_WINDOW_REQ.lock().unwrap();
                if *last == id { continue; } // 已处理
                *last = id.clone();
            }
            let kind = req.get("type").and_then(|v| v.as_str()).unwrap_or("browser");
            let url = req.get("url").and_then(|v| v.as_str()).map(|s| s.to_string());
            let account = req.get("account").and_then(|v| v.as_str()).map(|s| s.to_string());
            let reason = req.get("reason").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(st) = h.try_state::<AppState>() {
                st.log(&format!("window request {} [{}] ({}): {}", id, kind, reason, url.as_deref().unwrap_or("default")));
            }
            if kind == "compose" {
                // AI 写稿：填表 + 存草稿/发布，状态由 compose_in_browser 自己回写
                if let Some(st) = h.try_state::<AppState>() {
                    st.log(&format!("compose start kind={} action={}",
                        req.get("kind").and_then(|v| v.as_str()).unwrap_or("?"),
                        req.get("action").and_then(|v| v.as_str()).unwrap_or("?")));
                }
                compose_in_browser(&h, &req, &req_path);
                continue; // 跳过下面的 opened 回写，避免覆盖 compose 的最终状态
            }
            match kind {
                "toast" => {
                    let msg = req.get("message").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let k = req.get("kind").and_then(|v| v.as_str()).map(|s| s.to_string());
                    let route = req.get("route").and_then(|v| v.as_str()).map(|s| s.to_string());
                    let _ = show_toast(h.clone(), msg, k, route);
                }
                "menu" => { let _ = show_float_menu(h.clone()); }
                "addacct" => { let _ = show_add_account(h.clone()); }
                _ => { let _ = open_browser(h.clone(), url, account); }
            }
            // 标记已处理，供调用方查询
            let mut done = req.clone();
            done["status"] = serde_json::json!("opened");
            done["openedAt"] = serde_json::json!(
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs()
            );
            let _ = std::fs::write(&req_path, serde_json::to_string_pretty(&done).unwrap_or_default());
        }
    });
}

/// 把该账号内嵌 webview 的 cookie（含 HttpOnly）同步回它自己的 state.json，
/// 让 Node 直连层立即复用登录态；同时通知服务端清缓存。
/// 读全部 cookie 再按 domain 自行过滤：cookies_for_url 的精确 domain 匹配会漏掉 .toutiao.com 域 cookie。
fn sync_cookies_from_browser(app: &AppHandle, account: &str) -> Result<usize, String> {
    let acct = norm_account(account);
    let w = app.get_webview_window(&browser_label(&acct)).ok_or("browser window not open")?;
    let cookies: Vec<_> = w.cookies().map_err(|e| e.to_string())?
        .into_iter()
        .filter(|c| {
            let d = c.domain().unwrap_or("");
            d.contains("toutiao") || d.contains("snssdk") || d.contains("bytedance")
        })
        .collect();
    if cookies.is_empty() { return Ok(0); }
    // 必须检测到登录关键 cookie 才写，避免未登录时冲掉已有有效登录态
    if !cookies.iter().any(|c| LOGIN_KEYS.contains(&c.name())) { return Ok(0); }

    // sessionid 未变化则跳过，避免每轮重复写盘；按账号分别记录，多账号不互相抑制
    let sid = cookies.iter().find(|c| c.name() == "sessionid")
        .map(|c| c.value().to_string()).unwrap_or_default();
    {
        let mut last = LAST_SESSION_ID.lock().unwrap();
        if sid.is_empty() || last.get(&acct).map(|s| s.as_str()) == Some(sid.as_str()) { return Ok(0); }
        last.insert(acct.clone(), sid);
    }

    let home = app.try_state::<AppState>().map(|s| s.home.clone())
        .unwrap_or_else(|| PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| "/Users/lixiaohong".into())));
    let path = home.join(".toutiao-ops/accounts").join(&acct).join("state.json");
    let mut state: serde_json::Value = std::fs::read_to_string(&path).ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| serde_json::json!({ "cookies": [], "origins": [] }));
    let mut list = state.get("cookies").and_then(|v| v.as_array()).cloned().unwrap_or_default();

    for c in &cookies {
        let mut domain = c.domain().unwrap_or(".mp.toutiao.com").to_string();
        if !domain.contains("toutiao") && !domain.contains("snssdk") { continue; }
        // wry 读回时 cookie crate 会剥掉前导点，补回 .xxx.com 形式，
        // 保证与 state.json 原有条目的 domain 一致，否则同名 cookie 会出现新旧两条。
        if !domain.starts_with('.') && domain.split('.').count() <= 2 {
            domain = format!(".{}", domain);
        }
        let expires = c.expires_datetime().map(|d| d.unix_timestamp()).unwrap_or(-1);
        let entry = serde_json::json!({
            "name": c.name(),
            "value": c.value(),
            "domain": domain,
            "path": c.path().unwrap_or("/"),
            "expires": expires,
            "httpOnly": c.http_only().unwrap_or(false),
            "secure": c.secure().unwrap_or(false),
            "sameSite": "Lax",
        });
        list.retain(|v| {
            !(v.get("name").and_then(|x| x.as_str()) == Some(c.name())
                && v.get("domain").and_then(|x| x.as_str()) == Some(domain.as_str()))
        });
        list.push(entry);
    }
    state["cookies"] = serde_json::Value::Array(list);
    state["savedAt"] = serde_json::json!(
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs()
    );
    if let Some(parent) = path.parent() { let _ = std::fs::create_dir_all(parent); }
    std::fs::write(&path, serde_json::to_string_pretty(&state).unwrap_or_default())
        .map_err(|e| e.to_string())?;
    let _ = http_get("http://127.0.0.1:18765/api/data/refresh", 2);
    if let Some(st) = app.try_state::<AppState>() {
        st.log(&format!("webview cookies synced -> {} ({} cookies)", acct, cookies.len()));
    }
    Ok(cookies.len())
}

/// 每 4 秒遍历所有账号小窗，各自把自己 profile 的登录 cookie 写回对应 state.json。
/// 支持多窗口并存：不再依赖单一全局 BROWSER_ACCOUNT，避免 A 窗口的 cookie 写进 B 的 state.json。
fn start_cookie_watcher(app: &AppHandle) {
    if BROWSER_WATCHING.swap(true, Ordering::SeqCst) { return; }
    let h = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(4));
        let labels: Vec<String> = h.webview_windows().keys()
            .filter(|k| k.starts_with("browser_"))
            .cloned().collect();
        if labels.is_empty() {
            BROWSER_WATCHING.store(false, Ordering::SeqCst);
            break;
        }
        for label in labels {
            if let Some(acct) = account_of_label(&label) {
                let _ = sync_cookies_from_browser(&h, &acct);
            }
        }
    });
}

/// 取精灵窗口在屏幕上的位置与尺寸（逻辑坐标）
fn sprite_frame(app: &AppHandle) -> Option<(f64, f64, f64, f64)> {
    let w = app.get_webview_window("panel")?;
    let scale = w.scale_factor().ok()?;
    let p = w.outer_position().ok()?;
    let s = w.inner_size().ok()?;
    Some((p.x as f64 / scale, p.y as f64 / scale,
          s.width as f64 / scale, s.height as f64 / scale))
}

/// 计算操作小窗落点：放在精灵的左上/左下/右上/右下中屏幕空间最充裕的一个角。
/// 返回逻辑坐标 (x, y)；找不到完全放得下的角时返回 None（调用方居中兜底）。
fn corner_position(app: &AppHandle, ww: f64, wh: f64) -> Option<(f64, f64)> {
    let monitor = app.primary_monitor().ok().flatten()?;
    let scale = monitor.scale_factor();
    let mx = monitor.position().x as f64 / scale;
    let my = monitor.position().y as f64 / scale;
    let mw = monitor.size().width as f64 / scale;
    let mh = monitor.size().height as f64 / scale;
    let (sx, sy, sw, sh) = sprite_frame(app).unwrap_or((mx + mw - 152.0, my + 40.0, 128.0, 172.0));
    let gap = 14.0;
    // 四个候选角：精灵右下 / 精灵左下 / 精灵右上 / 精灵左上（按优先级）
    let candidates = [
        (sx + sw + gap, sy + sh + gap), // 右下
        (sx - ww - gap, sy + sh + gap), // 左下
        (sx + sw + gap, sy - wh - gap), // 右上
        (sx - ww - gap, sy - wh - gap), // 左上
    ];
    for (x, y) in candidates {
        if x >= mx + 4.0 && y >= my + 4.0 && x + ww <= mx + mw - 4.0 && y + wh <= my + mh - 4.0 {
            return Some((x, y));
        }
    }
    None
}

/// 打开（或复用）内嵌浏览器小窗口。
/// 圆角卡片 + 原生可拖拽标题栏（decorations=true 保证标题栏可拖、带红黄绿按钮）；
/// 落点放在精灵四角之一，不遮挡屏幕中央。
#[tauri::command]
fn open_browser(app: AppHandle, url: Option<String>, account: Option<String>) -> bool {
    ensure_server(&app);
    let acct = norm_account(account.as_deref().unwrap_or("default"));
    let label = browser_label(&acct);
    let target = url.unwrap_or_else(|| "https://mp.toutiao.com/".to_string());
    let parsed = tauri::Url::parse(&target)
        .unwrap_or_else(|_| tauri::Url::parse("https://mp.toutiao.com/").unwrap());
    *BROWSER_ACCOUNT.lock().unwrap() = acct.clone();

    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.navigate(parsed);
        let _ = w.set_focus();
    } else {
        // profile_identifier ⇒ WKWebsiteDataStore(forIdentifier:)：每个账号一套独立
        // Cookie/localStorage/IndexedDB/缓存，系统级持久化，跨重启不丢，账号间彻底隔离。
        let mut builder = WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::External(parsed))
            .title(format!("头条操作小窗 · {}", acct))
            .inner_size(BROWSER_W, BROWSER_H)
            .min_inner_size(360.0, 480.0)
            .resizable(true)
            .decorations(true)   // 原生标题栏：可拖拽 + 关闭/最小化，macOS 自带圆角阴影
            .always_on_top(false)
            .accept_first_mouse(true)
            .profile_identifier(profile_id(&acct));
        if let Some((x, y)) = corner_position(&app, BROWSER_W, BROWSER_H) {
            builder = builder.position(x, y);
        } else {
            builder = builder.center();
        }
        if builder.build().is_err() { return false; }
    }
    start_cookie_watcher(&app);
    true
}

/// 供外部网页/脚本触发拖动小窗（备用；原生标题栏已可直接拖）
#[tauri::command]
fn drag_browser(app: AppHandle) {
    let acct = BROWSER_ACCOUNT.lock().unwrap().clone();
    if let Some(w) = app.get_webview_window(&browser_label(&norm_account(&acct))) { let _ = w.start_dragging(); }
}

/* ---------- 悬浮命令菜单 + 智能方位 toast ---------- */
// 196×352 只够放 6~7 项，原菜单 13 项要滚动、长标签（「做配乐视频(不花积分)」）
// 直接被截断。改成两列分组面板的宽高。
const FLOAT_MENU_W: f64 = 324.0;
const FLOAT_MENU_H: f64 = 560.0;
const TOAST_W: f64 = 300.0;
const TOAST_H: f64 = 92.0;
const ADD_ACCT_W: f64 = 320.0;
const ADD_ACCT_H: f64 = 260.0;
// 图文配乐视频合成小窗：比登记窗大，要放素材/字幕/预览
const COMPOSE_W: f64 = 460.0;
const COMPOSE_H: f64 = 700.0;

static TOAST_MSG: Mutex<String> = Mutex::new(String::new());
static TOAST_KIND: Mutex<String> = Mutex::new(String::new());
static TOAST_ROUTE: Mutex<String> = Mutex::new(String::new());
static TOAST_SEQ: Mutex<u64> = Mutex::new(0);

fn ts_tag() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs()
}

/// 根据精灵位置，在屏幕「上/下/左/右」四方向中选空间最充裕的一侧放浮层。
/// 返回 (x, y, 方向)。精灵默认在右上角，通常选下方或左侧。
fn side_position(app: &AppHandle, ww: f64, wh: f64) -> (f64, f64, &'static str) {
    let monitor = app.primary_monitor().ok().flatten();
    let (mx, my, mw, mh, scale) = monitor.map(|m| {
        let s = m.scale_factor();
        (m.position().x as f64 / s, m.position().y as f64 / s,
         m.size().width as f64 / s, m.size().height as f64 / s, s)
    }).unwrap_or((0.0, 0.0, 1440.0, 900.0, 1.0));
    let (sx, sy, sw, sh) = sprite_frame(app)
        .unwrap_or((mx + mw - 152.0, my + 40.0, 128.0, 172.0));
    let cx = sx + sw / 2.0;
    let cy = sy + sh / 2.0;
    let gap = 12.0;
    // (方向, 该方向可用空间, 该方向所需空间)
    let opts = [
        ("down", mh - (cy + sh / 2.0), wh),
        ("left", cx - sw / 2.0 - mx, ww),
        ("right", mx + mw - (cx + sw / 2.0), ww),
        ("up", cy - sh / 2.0 - my, wh),
    ];
    let mut best = ("down", -1.0);
    for (dir, space, need) in opts {
        if space >= need + gap && space > best.1 { best = (dir, space); }
    }
    let (x, y) = match best.0 {
        "left"  => (cx - sw / 2.0 - gap - ww, cy - wh / 2.0),
        "right" => (cx + sw / 2.0 + gap, cy - wh / 2.0),
        "up"    => (cx - ww / 2.0, cy - sh / 2.0 - gap - wh),
        _       => (cx - ww / 2.0, cy + sh / 2.0 + gap), // down
    };
    let _ = scale;
    let x = x.max(mx + 4.0).min(mx + mw - ww - 4.0);
    let y = y.max(my + 4.0).min(my + mh - wh - 4.0);
    (x, y, best.0)
}

/// 右键精灵：在精灵旁弹出悬浮命令菜单
#[tauri::command]
fn show_float_menu(app: AppHandle) -> bool {
    let (x, y, _) = side_position(&app, FLOAT_MENU_W, FLOAT_MENU_H);
    if let Some(w) = app.get_webview_window("floatmenu") {
        let _ = w.set_position(tauri::Position::Logical(tauri::LogicalPosition { x, y }));
        let _ = w.show();
        let _ = w.set_focus();
    } else {
        let url = format!("menu.html?v={}", ts_tag());
        let built = WebviewWindowBuilder::new(&app, "floatmenu", tauri::WebviewUrl::App(url.into()))
            .title("快捷命令")
            .inner_size(FLOAT_MENU_W, FLOAT_MENU_H)
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .accept_first_mouse(true)
            .position(x, y)
            .build();
        if built.is_err() { return false; }
    }
    true
}

#[tauri::command]
fn hide_float_menu(app: AppHandle) {
    if let Some(w) = app.get_webview_window("floatmenu") { let _ = w.hide(); }
}

/* ---------- 添加账号小窗（登记 → 扫码登录） ---------- */
/// 右键菜单「添加账号」：弹出圆角卡片小窗
#[tauri::command]
fn show_add_account(app: AppHandle) -> bool {
    let (x, y, _) = side_position(&app, ADD_ACCT_W, ADD_ACCT_H);
    if let Some(w) = app.get_webview_window("addacct") {
        let _ = w.set_position(tauri::Position::Logical(tauri::LogicalPosition { x, y }));
        let _ = w.show();
        let _ = w.set_focus();
    } else {
        let url = format!("addacct.html?v={}", ts_tag());
        let built = WebviewWindowBuilder::new(&app, "addacct", tauri::WebviewUrl::App(url.into()))
            .title("添加账号")
            .inner_size(ADD_ACCT_W, ADD_ACCT_H)
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .accept_first_mouse(true)
            .position(x, y)
            .build();
        if built.is_err() { return false; }
    }
    true
}

#[tauri::command]
fn hide_add_account(app: AppHandle) {
    if let Some(w) = app.get_webview_window("addacct") { let _ = w.hide(); }
}

/// 登记账号 → 关闭小窗 → 弹出该账号的扫码登录内嵌小窗
#[tauri::command]
fn show_compose(app: AppHandle) -> bool {
    let (x, y, _) = side_position(&app, COMPOSE_W, COMPOSE_H);
    if let Some(w) = app.get_webview_window("compose") {
        let _ = w.set_position(tauri::Position::Logical(tauri::LogicalPosition { x, y }));
        let _ = w.show();
        let _ = w.set_focus();
    } else {
        let url = format!("compose.html?v={}", ts_tag());
        let built = WebviewWindowBuilder::new(&app, "compose", tauri::WebviewUrl::App(url.into()))
            .title("做一条配乐视频")
            .inner_size(COMPOSE_W, COMPOSE_H)
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .accept_first_mouse(true)
            .position(x, y)
            .build();
        if built.is_err() { return false; }
    }
    true
}

#[tauri::command]
fn hide_compose(app: AppHandle) {
    if let Some(w) = app.get_webview_window("compose") { let _ = w.hide(); }
}

#[tauri::command]
fn submit_add_account(app: AppHandle, st: State<'_, AppState>, name: String, label: Option<String>) -> serde_json::Value {
    if name.trim().is_empty() {
        return serde_json::json!({ "ok": false, "error": "账号名不能为空" });
    }
    ensure_server(&app);
    let mut params = serde_json::json!({ "name": name.trim() });
    if let Some(l) = label {
        let l = l.trim();
        if !l.is_empty() { params["label"] = serde_json::json!(l); }
    }
    let payload = serde_json::json!({ "name": "toutiao_account_upsert", "params": params }).to_string();
    let url = format!("{}/api/invoke", st.base());
    let result = http_post_json(&url, &payload, 20).and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
    let ok = result.as_ref().map(|v| v.get("ok") == Some(&serde_json::json!(true))).unwrap_or(false);
    if !ok {
        let err = result.as_ref().and_then(|v| v.get("error").and_then(|e| e.as_str())).unwrap_or("服务未响应");
        return serde_json::json!({ "ok": false, "error": err });
    }
    // 关闭登记小窗，弹扫码登录窗（带账号名，扫码后 cookie 自动同步到该账号）
    if let Some(w) = app.get_webview_window("addacct") { let _ = w.hide(); }
    let login_url = "https://mp.toutiao.com/auth/page/login".to_string();
    let _ = open_browser(app.clone(), Some(login_url), Some(name.trim().to_string()));
    if let Some(s) = app.try_state::<AppState>() {
        s.log(&format!("add_account {} -> qr login window", name.trim()));
    }
    serde_json::json!({ "ok": true })
}

/* ---------- 图文配乐视频：由 app 进程直接调 ffmpeg ----------
   关键点：不能在 server.mjs 里调 ffmpeg —— 那个进程可能是 WorkBuddy 工具启动的，
   带执行沙箱，ffmpeg 会被系统 SIGKILL。app 是用户双击启动的，进程树干净，
   这里 spawn 的 python3 → ffmpeg 能正常跑。素材/存草稿仍走 server 的 HTTP 接口。 */
fn app_log(home: &std::path::Path, msg: &str) {
    let p = home.join(".toutiao-ops/sprite-app.log");
    let _ = std::fs::create_dir_all(p.parent().unwrap());
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(p) {
        let _ = writeln!(f, "[{}] {}", chrono_now(), msg);
    }
}

/// 合成放到后台线程，避免 30 秒合成把界面冻住
#[tauri::command]
async fn compose_video(
    app: AppHandle,
    images: String,        // 逗号分隔的绝对路径
    lines: String,         // 竖线分隔的字幕
    title: Option<String>,
    music: Option<String>,
    duration: Option<u32>,
    narrate: Option<bool>,
    voice: Option<String>,
    mood: Option<String>,
) -> serde_json::Value {
    let (root, home) = {
        let st = app.state::<AppState>();
        (st.root.clone(), st.home.clone())
    };
    let r = tauri::async_runtime::spawn_blocking(move || {
        compose_blocking(root, home, images, lines, title, music, duration, narrate, voice, mood)
    })
    .await;
    match r {
        Ok(v) => v,
        Err(e) => serde_json::json!({ "ok": false, "error": format!("合成线程异常：{}", e) }),
    }
}

fn compose_blocking(
    root: PathBuf,
    home: PathBuf,
    images: String,
    lines: String,
    title: Option<String>,
    music: Option<String>,
    duration: Option<u32>,
    narrate: Option<bool>,
    voice: Option<String>,
    mood: Option<String>,
) -> serde_json::Value {
    let images = images.trim().to_string();
    let lines = lines.trim().to_string();
    if images.is_empty() || lines.is_empty() {
        return serde_json::json!({ "ok": false, "error": "缺画面或字幕" });
    }
    let py = root.join("video-compose.py");
    if !py.exists() {
        return serde_json::json!({ "ok": false, "error": "找不到 video-compose.py" });
    }
    let dir = home.join(".toutiao-ops/generated-videos");
    let _ = std::fs::create_dir_all(&dir);
    let out = dir.join(format!("配乐视频-{}.mp4", ts_tag()));
    let out_str = out.to_string_lossy().to_string();

    // 自检 ffmpeg：每个候选的结果都写日志，失败到底是「找不到」还是「被系统杀」一眼可辨
    let mut ff: Option<PathBuf> = None;
    let cands = [
        root.join("bin/ffmpeg"),
        PathBuf::from("/opt/homebrew/bin/ffmpeg"),
        PathBuf::from("/usr/local/bin/ffmpeg"),
        PathBuf::from("/usr/bin/ffmpeg"),
    ];
    for c in cands.iter() {
        if !c.exists() {
            continue;
        }
        match Command::new(c).arg("-version").output() {
            Ok(o) if o.status.success() => {
                let v = String::from_utf8_lossy(&o.stdout).lines().next().unwrap_or("").to_string();
                app_log(&home, &format!("compose: ffmpeg 可用 {} | {}", c.display(), v));
                ff = Some(c.clone());
                break;
            }
            Ok(o) => app_log(&home, &format!(
                "compose: ffmpeg 启动后失败 {} exit={:?} {}",
                c.display(),
                o.status.code(),
                String::from_utf8_lossy(&o.stderr).chars().take(200).collect::<String>()
            )),
            Err(e) => app_log(&home, &format!("compose: ffmpeg 无法执行 {} {}", c.display(), e)),
        }
    }
    // ffmpeg 自检只是记录，不作为中止条件：拿不到就交给 python 走 AVFoundation 兜底
    let ff_bin = match ff {
        Some(p) => p,
        None => {
            app_log(&home, "compose: 没有可用的 ffmpeg，改用系统 AVFoundation 合成");
            PathBuf::from("__none__")
        }
    };

    // 找 python3：GUI app 的 PATH 不含 WorkBuddy 的 python，显式列绝对路径
    let py_bin = [
        PathBuf::from("/usr/bin/python3"),
        PathBuf::from("/opt/homebrew/bin/python3"),
        PathBuf::from("/usr/local/bin/python3"),
    ].into_iter().find(|p| p.exists()).unwrap_or_else(|| PathBuf::from("python3"));

    app_log(&home, &format!(
        "compose start: {} 图 {} 行字幕 -> {}",
        images.split(',').count(),
        lines.split('|').count(),
        out_str
    ));
    // 声音和配乐默认都开：系统语音朗读字幕 + 五声音阶程序化配乐，不用用户找素材。
    let mut vargs: Vec<String> = vec![
        "--images".into(), images, "--lines".into(), lines,
        "--title".into(), title.unwrap_or_default(),
        "--music".into(), music.unwrap_or_default(),
        "--out".into(), out_str.clone(),
        "--duration".into(), duration.unwrap_or(30).to_string(),
    ];
    if narrate.unwrap_or(true) {
        vargs.push("--narrate".into());
        vargs.push("--auto-music".into());
    }
    vargs.push("--voice".into());
    vargs.push(voice.unwrap_or_else(|| "Tingting".into()));
    vargs.push("--mood".into());
    vargs.push(mood.unwrap_or_else(|| "folk".into()));
    let result = Command::new(&py_bin)
        .arg(&py)
        .args(&vargs)
        .current_dir(&root)
        .env("HOME", &home)
        .env("FFMPEG_BIN", ff_bin.to_string_lossy().to_string())
        .output();

    match result {
        Ok(o) => {
            let stdout = String::from_utf8_lossy(&o.stdout).trim().to_string();
            let stderr = String::from_utf8_lossy(&o.stderr).trim().to_string();
            if let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&stdout) {
                if v.get("ok") == Some(&serde_json::json!(true)) {
                    v["file"] = serde_json::json!(out_str);
                    app_log(&home, &format!("compose ok: {}", out_str));
                    return v;
                }
                app_log(&home, &format!("compose 失败: {}", stdout.chars().take(300).collect::<String>()));
                return v;
            }
            app_log(&home, &format!(
                "compose 无有效输出: {} | {}",
                stdout.chars().take(200).collect::<String>(),
                stderr.chars().take(300).collect::<String>()
            ));
            serde_json::json!({ "ok": false,
                "error": if stdout.is_empty() { stderr.chars().take(400).collect::<String>() } else { stdout.chars().take(400).collect::<String>() } })
        }
        Err(e) => {
            app_log(&home, &format!("compose spawn 失败: {}", e));
            serde_json::json!({ "ok": false, "error": format!("启动合成失败：{}", e) })
        }
    }
}

/// 让 toast 浮层读取当前消息（页面加载/轮询用）
#[tauri::command]
fn toast_payload() -> serde_json::Value {
    serde_json::json!({
        "seq": *TOAST_SEQ.lock().unwrap(),
        "message": TOAST_MSG.lock().unwrap().clone(),
        "kind": TOAST_KIND.lock().unwrap().clone(),
        "route": TOAST_ROUTE.lock().unwrap().clone(),
    })
}

/// 弹出智能方位 toast：route 为点击后进入的全局页面（如 home/drafts/comments）
#[tauri::command]
fn show_toast(app: AppHandle, message: String, kind: Option<String>, route: Option<String>) -> bool {
    *TOAST_MSG.lock().unwrap() = message;
    *TOAST_KIND.lock().unwrap() = kind.unwrap_or_default();
    *TOAST_ROUTE.lock().unwrap() = route.unwrap_or_else(|| "home".to_string());
    *TOAST_SEQ.lock().unwrap() += 1;
    let (x, y, _) = side_position(&app, TOAST_W, TOAST_H);
    if let Some(w) = app.get_webview_window("toastwin") {
        let _ = w.set_position(tauri::Position::Logical(tauri::LogicalPosition { x, y }));
        let _ = w.show();
    } else {
        let url = format!("toast.html?v={}", ts_tag());
        let built = WebviewWindowBuilder::new(&app, "toastwin", tauri::WebviewUrl::App(url.into()))
            .title("提示")
            .inner_size(TOAST_W, TOAST_H)
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .accept_first_mouse(true)
            .position(x, y)
            .build();
        if built.is_err() { return false; }
    }
    true
}

#[tauri::command]
fn hide_toast(app: AppHandle) {
    if let Some(w) = app.get_webview_window("toastwin") { let _ = w.hide(); }
}

/// 手动触发一次登录态同步（菜单按钮备用）
#[tauri::command]
fn sync_login_cookies(app: AppHandle, account: Option<String>) -> serde_json::Value {
    let acct = norm_account(account.as_deref().unwrap_or("default"));
    LAST_SESSION_ID.lock().unwrap().remove(&acct); // 只强制该账号重扫，不影响其它账号
    match sync_cookies_from_browser(&app, &acct) {
        Ok(n) => serde_json::json!({ "ok": true, "cookies": n }),
        Err(e) => serde_json::json!({ "ok": false, "error": e }),
    }
}

/// 退出应用
#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

/// 定位运行期根目录（server.mjs 所在层）。三种场景：
///   1. 打包后的 app：server.mjs 随资源放进 Contents/Resources/，可执行文件在 Contents/MacOS/
///   2. 开发模式：可执行文件在 src-tauri/target/{debug,release}/，向上找源码根
///   3. 外部安装后 resources 结构异常：给出可诊断的错误，绝不回退到某个开发者的家目录
fn locate_root(exe: &std::path::Path) -> Option<PathBuf> {
    // 1) 打包布局：exe 的兄弟目录 Resources（macOS .app）/ _up_（Windows 资源目录）
    let parent = exe.parent()?;
    for rel in ["../Resources", "Resources", "../resources"] {
        let p = parent.join(rel);
        if p.join("server.mjs").exists() { return Some(p); }
    }
    // 2) 开发布局：只在 cargo 的 target 目录里向上找。
    //    曾经是无条件向上找 10 层，结果 .app 放在项目目录里时会误认项目根为运行目录，
    //    把「按需安装」整条路绕过去，测试和真实分发行为不一致。
    if exe.to_string_lossy().contains("/target/") {
        let mut cur = parent.to_path_buf();
        for _ in 0..10 {
            if cur.join("server.mjs").exists() { return Some(cur); }
            if let Some(p) = cur.parent() { cur = p.to_path_buf(); } else { break; }
        }
    }
    None
}

/* ---------- 运行时按需补装 ----------
 *
 * 安装包里只留外壳（Rust 主程序 + sprite-web 界面），node/ffmpeg/pyworker/脚本
 * 这些后端组件打成「运行时包」放在分发源上，首次启动按需下载解压到
 *   ~/Library/Application Support/com.toutiao.sprite/runtime/
 * 之后每次启动直接用本地那份，不再联网。
 *
 * 下载源优先级：环境变量 TT_RUNTIME_SOURCE > 支持目录里的 runtime-source.txt > 默认值。
 * 这样内测走局域网素材源，正式分发改成对象存储只改一个文件。
 */

/// 编译期默认源。正式分发走 Gitee Release 附件（国内可直连、无需登录）。
/// 注意：这里写的是 **release 根**，runtime.json 与 runtime.tar.gz 都放在同一层，
/// 这样素材包（assets-baked.tar.gz / images.tar.gz）也能用同一个地址。
const DEFAULT_RUNTIME_SOURCE: &str = "https://gitee.com/tt-sprite/tt-sprite-release/releases/download/v1";

fn split_sources(raw: &str) -> Vec<String> {
    raw.split(|c| c == ',' || c == '\n' || c == ';')
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

#[derive(Clone, Default)]
struct ProvisionState {
    phase: String,   // manifest|download|verify|extract|done|error
    got: u64,
    total: u64,
    message: String,
    error: String,
}

static PROV: Mutex<Option<ProvisionState>> = Mutex::new(None);

fn support_dir(home: &std::path::Path) -> PathBuf {
    home.join("Library/Application Support/com.toutiao.sprite")
}

fn runtime_root(home: &std::path::Path) -> PathBuf {
    support_dir(home).join("runtime")
}

/// 按优先级收集全部可用下载源（可多个，逗号或换行分隔）：
///   环境变量 TT_RUNTIME_SOURCE > 支持目录 runtime-source.txt > 包内 runtime-source.txt > 编译期默认
/// 返回列表，逐个回退——Gitee 抽风时能退到局域网镜像，内测机也能退到 Gitee。
fn runtime_sources(home: &std::path::Path) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();

    if let Ok(v) = std::env::var("TT_RUNTIME_SOURCE") {
        out.extend(split_sources(&v));
    }
    let from_file = |p: PathBuf| -> Vec<String> {
        std::fs::read_to_string(&p).map(|s| split_sources(&s)).unwrap_or_default()
    };
    out.extend(from_file(support_dir(home).join("runtime-source.txt")));
    if let Ok(exe) = std::env::current_exe() {
        if let Some(p) = exe.parent() {
            out.extend(from_file(p.join("../Resources/runtime-source.txt")));
        }
    }
    out.extend(split_sources(DEFAULT_RUNTIME_SOURCE));

    let mut seen = std::collections::HashSet::new();
    out.retain(|s| seen.insert(s.clone()));
    out
}

fn set_prov(f: impl FnOnce(&mut ProvisionState)) {
    let mut g = PROV.lock().unwrap();
    let s = g.get_or_insert_with(ProvisionState::default);
    f(s);
}

fn curl_text(url: &str) -> Result<String, String> {
    let out = Command::new("curl")
        .args(["-fsSL", "--max-time", "25", "-A", "ToutiaoSprite/1.0", url])
        .output()
        .map_err(|e| format!("调不起 curl：{e}"))?;
    if !out.status.success() {
        return Err(format!("取清单失败（{}）", out.status));
    }
    String::from_utf8(out.stdout).map_err(|e| e.to_string())
}

/// 下载并回报进度（curl 自己不打进度，改为轮询文件大小）
fn curl_download(url: &str, dst: &std::path::Path, total: u64) -> Result<(), String> {
    let _ = std::fs::remove_file(dst);
    let mut child = Command::new("curl")
        .args(["-fL", "--retry", "2", "--connect-timeout", "15",
               "-A", "ToutiaoSprite/1.0", "-o"])
        .arg(dst)
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("启动下载失败：{e}"))?;

    loop {
        std::thread::sleep(Duration::from_millis(400));
        let got = std::fs::metadata(dst).map(|m| m.len()).unwrap_or(0);
        set_prov(|s| { s.got = got; s.total = total; });
        match child.try_wait() {
            Ok(Some(st)) => {
                if !st.success() {
                    return Err(format!("下载中断（exit {}）", st.code().unwrap_or(-1)));
                }
                let got = std::fs::metadata(dst).map(|m| m.len()).unwrap_or(0);
                if total > 0 && got != total {
                    return Err(format!("下载不完整：{got}/{total} 字节"));
                }
                return Ok(());
            }
            Ok(None) => continue,
            Err(e) => return Err(format!("下载等待出错：{e}")),
        }
    }
}

fn sha256_of(path: &std::path::Path) -> Result<String, String> {
    let out = Command::new("shasum")
        .args(["-a", "256"])
        .arg(path)
        .output()
        .map_err(|e| format!("调不起 shasum：{e}"))?;
    if !out.status.success() { return Err("校验失败：shasum 出错".into()); }
    let s = String::from_utf8_lossy(&out.stdout);
    Ok(s.split_whitespace().next().unwrap_or("").to_lowercase())
}

/// 从单个源完整走一遍：取清单 → 下载 → 校验 → 解压落位。
fn provision_from(home: &std::path::Path, dest: &std::path::Path, base: &str) -> Result<(), String> {
    /* 1. 清单 */
    set_prov(|s| {
        s.phase = "manifest".into();
        s.message = format!("正在读取组件清单（{base}）");
        s.error.clear(); s.got = 0; s.total = 0;
    });
    // 清单按 CPU 架构区分：Intel 机器取 runtime-x64.json（里面指向 x64 组件包），
    // Apple Silicon 继续取 runtime.json（老外壳与老用户路径不变）。
    // 通用二进制里两个 slice 各自编译期固化，OS 选中哪个 slice 就走对应清单。
    let manifest_name = if cfg!(target_arch = "x86_64") { "runtime-x64.json" } else { "runtime.json" };
    let txt = curl_text(&format!("{base}/{manifest_name}"))?;
    let mf: serde_json::Value = serde_json::from_str(&txt)
        .map_err(|e| format!("清单格式不对：{e}"))?;
    let file = mf["file"].as_str().unwrap_or("").to_string();
    let size = mf["size"].as_u64().unwrap_or(0);
    let sha = mf["sha256"].as_str().unwrap_or("").to_lowercase();
    let version = mf["version"].as_str().unwrap_or("").to_string();
    if file.is_empty() { return Err("清单里没有文件名字段".into()); }

    /* 2. 下载 */
    let dl_dir = support_dir(home).join("downloads");
    std::fs::create_dir_all(&dl_dir).map_err(|e| e.to_string())?;
    let pack = dl_dir.join(&file);
    set_prov(|s| {
        s.phase = "download".into();
        s.total = size;
        s.message = format!("正在下载后端组件 {:.1}MB", size as f64 / 1048576.0);
    });
    curl_download(&format!("{base}/{file}"), &pack, size)?;

    /* 3. 校验 */
    set_prov(|s| { s.phase = "verify".into(); s.message = "正在校验完整性".into(); });
    if !sha.is_empty() {
        let got = sha256_of(&pack)?;
        if got != sha {
            let _ = std::fs::remove_file(&pack);
            return Err(format!("文件校验不一致（期望 {sha}，实际 {got}）"));
        }
    }

    /* 4. 解压到临时目录，成功后再整体替换 */
    set_prov(|s| { s.phase = "extract".into(); s.message = "正在解压组件".into(); });
    let staging = support_dir(home).join("runtime.new");
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let st = Command::new("tar")
        .arg("xzf").arg(&pack).arg("-C").arg(&staging)
        .status().map_err(|e| format!("解压失败：{e}"))?;
    if !st.success() {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(format!("解压出错（exit {}）", st.code().unwrap_or(-1)));
    }
    if !staging.join("server.mjs").exists() {
        let _ = std::fs::remove_dir_all(&staging);
        return Err("解压后没有找到 server.mjs，包可能不完整".into());
    }

    if dest.exists() { let _ = std::fs::remove_dir_all(dest); }
    std::fs::create_dir_all(dest.parent().unwrap_or(dest)).map_err(|e| e.to_string())?;
    std::fs::rename(&staging, dest).map_err(|e| format!("落位失败：{e}"))?;
    let _ = std::fs::write(support_dir(home).join("runtime-version.txt"), &version);
    let _ = std::fs::remove_file(&pack);
    Ok(())
}

fn provision_runtime(app: AppHandle, home: PathBuf, dest: PathBuf) {
    std::thread::spawn(move || {
        let bases = runtime_sources(&home);
        if let Some(st) = app.try_state::<AppState>() {
            st.log(&format!("下载源 {} 个：{}", bases.len(), bases.join(" | ")));
        }

        let mut last = String::new();
        let mut ok = false;
        for (i, base) in bases.iter().enumerate() {
            match provision_from(&home, &dest, base) {
                Ok(()) => { ok = true; break; }
                Err(e) => {
                    last = format!("{base}：{e}");
                    if let Some(st) = app.try_state::<AppState>() {
                        st.log(&format!("源 {}/{} 失败：{last}", i + 1, bases.len()));
                    }
                    // 记录失败原因，让首启界面能看到「为什么这个源不行」
                    set_prov(|s| {
                        s.phase = "manifest".into();
                        s.error = last.clone();
                        s.message = format!("源 {}/{} 不可用，换下一个", i + 1, bases.len());
                    });
                }
            }
        }

        if ok {
            set_prov(|s| {
                s.phase = "done".into();
                s.message = "组件已就绪，正在启动".into();
                s.error.clear();
            });
            if let Some(st) = app.try_state::<AppState>() {
                st.log("运行时安装完成，启动后端");
                // 静默升级时旧后端还在跑（跑的是已被替换掉的 inode），必须换掉，
                // 否则 start_server 看到进程活着会直接返回，界面还是旧逻辑。
                {
                    let mut g = st.server.lock().unwrap();
                    if let Some(c) = g.as_mut() { let _ = c.kill(); }
                    *g = None;
                }
                std::thread::sleep(Duration::from_millis(400));
                start_server(st.inner());
                // 首启装完后必须自己把精灵拉起来：以前只关了准备窗口的进度，
                // 精灵要等用户下次重开应用才出现（实测就是这么卡住的）。
                std::thread::sleep(Duration::from_millis(900));
                // 首启装完后必须自己把精灵拉起来：以前只更新了准备窗口的进度，
                // 精灵要等用户下次重开应用才出现（实测就是这么卡住的）。
                // 注意：这里在后台线程，WebView 必须在主线程建，否则进程直接退出。
                let ah = app.clone();
                let _ = app.run_on_main_thread(move || {
                    if let Some(w) = ah.get_webview_window("firstrun") { let _ = w.close(); }
                    if let Some(st) = ah.try_state::<AppState>() { st.log("首启完成，显示精灵"); }
                    show_sprite(&ah);
                });
            }
        } else {
            let msg = format!("所有下载源都没成功。最后一处：{last}");
            set_prov(|s| {
                s.phase = "error".into();
                s.error = msg.clone();
                s.message = "准备失败".into();
            });
            if let Some(st) = app.try_state::<AppState>() {
                st.log(&format!("运行时安装失败：{msg}"));
            }
        }
    });
}

#[tauri::command]
fn runtime_status() -> serde_json::Value {
    let g = PROV.lock().unwrap();
    let s = g.clone().unwrap_or_default();
    serde_json::json!({
        "phase": s.phase,
        "got": s.got,
        "total": s.total,
        "message": s.message,
        "error": s.error,
    })
}

#[tauri::command]
fn runtime_retry(app: AppHandle) {
    if let Some(st) = app.try_state::<AppState>() {
        let home = st.home.clone();
        let dest = st.root.clone();
        provision_runtime(app.clone(), home, dest);
    }
}

fn show_firstrun(app: &AppHandle) {
    if app.get_webview_window("firstrun").is_some() { return; }
    let _ = WebviewWindowBuilder::new(app, "firstrun", tauri::WebviewUrl::App("firstrun.html".into()))
        .title("头条小精灵 · 首次准备")
        .inner_size(560.0, 420.0)
        .resizable(false)
        .center()
        .build();
}

/// 外壳包里 Contents/Resources 的实际路径（两种布局都试）。
fn shell_resources(exe: &std::path::Path) -> Option<std::path::PathBuf> {
    let parent = exe.parent()?;
    for rel in ["../Resources", "Resources", "../resources"] {
        let p = parent.join(rel);
        if p.is_dir() { return Some(p); }
    }
    None
}

/// 读外壳包里的素材源（Contents/Resources/assets/media-source.txt）。
/// 只取第一段（多源用逗号分隔时，素材同步只用第一个）。
fn shell_media_source(exe: &std::path::Path) -> Option<String> {
    let p = shell_resources(exe)?.join("assets/media-source.txt");
    let t = std::fs::read_to_string(&p).ok()?;
    let first = t.split(|c| c == ',' || c == '\n' || c == ';').next().unwrap_or("").trim();
    if first.is_empty() { None } else { Some(first.trim_end_matches('/').to_string()) }
}

/// 外壳要求的最低组件版本。组件包里带 `.runtime-level` 文件，老包没有这个文件
/// 按 1 算。外壳比它高就静默重装一次——否则用户永远停在旧后端上：
/// 以前只能让用户手动删 runtime 目录，这一步没人会做。
/// 只增后端依赖时才需要往上加，纯界面改动不用动。
/// 3 = 补齐 activity-auto/activity-tools/strategy-engine/strategy-review/account-* 顶层脚本。
/// 4 = 修矩阵批量校验误报失败、daysLeft 会话 cookie 误判、fs-extra 浏览器链。
/// 5 = 桌面端新增 /mcp（Streamable HTTP，45 个工具）并把 MCP SDK 与 toutiao-ops CLI 打回运行时。
/// 6 = 浏览器组件下载同时装无头内核与完整 Chromium（CLI 发视频必需）。
const REQUIRED_RUNTIME_LEVEL: u32 = 6;

fn runtime_level(root: &std::path::Path) -> u32 {
    std::fs::read_to_string(root.join(".runtime-level"))
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .unwrap_or(1)
}

fn main() {
    let home = PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| "/Users".into()));
    let exe = std::env::current_exe().unwrap_or_default();
    // 两种布局都支持：
    //  · 随包（旧的全量包）：Resources 里就有 server.mjs，直接用
    //  · 外壳包（新）：Resources 只有界面，后端组件在支持目录里按需补装
    let root = match locate_root(&exe) {
        Some(p) => p,
        None => {
            let r = runtime_root(&home);
            let _ = std::fs::create_dir_all(&r);
            eprintln!("后端组件不在包内，将按需安装到：{}", r.display());
            r
        }
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .manage(AppState {
            server: Mutex::new(None),
            root,
            home,
            // 端口可用 TT_PORT 覆盖：多开、测试、或系统里已有实例占着 18765 时用得上
            port: std::env::var("TT_PORT").ok().and_then(|v| v.parse().ok()).unwrap_or(18765),
            media_src: shell_media_source(&exe),
            ui_root: shell_resources(&exe).map(|p| p.to_string_lossy().to_string()),
        })
        .invoke_handler(tauri::generate_handler![snapshot, open_view, restart_server, toggle_panel, info_anchor,
            drag_window, window_pos, move_window, open_browser, drag_browser, sync_login_cookies, quit_app,
            show_float_menu, hide_float_menu, show_toast, hide_toast, toast_payload,
            show_add_account, hide_add_account, submit_add_account,
            get_ui_config, save_ui_config, open_settings, dbg_log, sprite_avatar, save_avatar,
            bubble_show, server_base,
            show_compose, hide_compose, compose_video,
            runtime_status, runtime_retry])
        .setup(|app| {
            let st = app.state::<AppState>();
            st.log("app ready (tauri)");

            let has_rt = st.root.join("server.mjs").exists();
            let level = runtime_level(&st.root);
            let stale = has_rt && level < REQUIRED_RUNTIME_LEVEL
                && std::env::var("TT_NO_AUTO_UPDATE").is_err();

            if !has_rt {
                // 首次启动：后端组件还没装，先给个进度窗口，装完再起服务
                st.log("后端组件未安装，进入首次准备流程");
                show_firstrun(app.handle());
                provision_runtime(app.handle().clone(), st.home.clone(), st.root.clone());
            } else {
                // 先用现有组件把界面拉起来，别让用户等着
                ensure_server(app.handle());
                st.log("showing sprite on launch");
                show_sprite(app.handle());
                if stale {
                    // 组件比外壳旧：后台静默换新。下载+校验都成功才会替换目录，
                    // 失败时旧组件原样可用，不弹窗、不打扰。
                    st.log(&format!("组件 level {level} < {REQUIRED_RUNTIME_LEVEL}，后台静默升级"));
                    provision_runtime(app.handle().clone(), st.home.clone(), st.root.clone());
                }
            }

            // 托盘菜单
            let item = |id: &str, text: &str| {
                MenuItem::with_id(app, id, text, true, None::<&str>)
            };
            let menu = Menu::with_items(app, &[
                &item("home", "🖥️ 打开工作台")?,
                &item("panel", "🐣 任务面板")?,
                &PredefinedMenuItem::separator(app)?,
                &item("login", "🔐 扫码登录")?,
                &item("browser", "🌐 头条浏览器（内嵌小窗）")?,
                &item("activity", "🏆 活动任务")?,
                &item("brain", "🧠 AI 决策台")?,
                &item("drafts", "📝 草稿队列")?,
                &PredefinedMenuItem::separator(app)?,
                &item("restart", "🔄 重启后台服务")?,
                &PredefinedMenuItem::separator(app)?,
                &item("quit", "退出小精灵")?,
            ])?;

            let icon = app.default_window_icon().cloned()
                .expect("default icon must exist");
            TrayIconBuilder::new()
                .icon(icon)
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    match event.id().as_ref() {
                        "quit" => { app.exit(0); }
                        "panel" => show_sprite(app),
                        "browser" => { let _ = open_browser(app.clone(), None, None); }
                        "restart" => { let _ = restart_server(app.clone()); }
                        other => {
                            if let Some(st) = app.try_state::<AppState>() {
                                ensure_server(app);
                                let url = if other == "home" { st.base() } else { format!("{}/#{}", st.base(), other) };
                                let _ = Command::new("open").arg(&url).spawn();
                            }
                        }
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event {
                        show_sprite(tray.app_handle());
                    }
                })
                .build(app)?;

            // 定时守护服务器
            let h = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_secs(30));
                ensure_server(&h);
            });

            // 轮询窗口请求：让 MCP/自动化能把需要真人操作的页面开进内嵌小窗
            start_window_request_watcher(app.handle());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
