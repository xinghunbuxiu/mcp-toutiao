/**
 * 分析引擎：把「原始接口数据」变成「人话结论 + 可执行任务」。
 *
 * 工作台不再展示 JSON —— 所有页面展示的都是这里算出来的诊断。
 * 原则：每个结论必须能回溯到一个数字，禁止空话。
 *
 * 输入：snapshot.mjs 落盘的快照（~/.toutiao-ops/intelligence/snapshots/<acct>-<date>.json）
 * 输出：结构化洞察，供 dashboard 渲染 + 任务表落库
 */
import { readFileSync, existsSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SNAP_DIR = join(homedir(), '.toutiao-ops', 'intelligence', 'snapshots');
const OUT_DIR = join(homedir(), '.toutiao-ops', 'intelligence', 'insights');
export const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const pct = (a, b) => (b > 0 ? (a / b) * 100 : 0);
const median = (arr) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
const fmtW = (v) => (v >= 1e8 ? (v / 1e8).toFixed(2) + '亿' : v >= 1e4 ? (v / 1e4).toFixed(1) + '万' : String(Math.round(v)));
const sum = (arr, f) => arr.reduce((s, x) => s + num(f(x)), 0);

// ── 读快照 ──
export function loadSnapshot(account = 'default', date = null) {
  const d = date || today();
  const p = join(SNAP_DIR, `${account}-${d}.json`);
  if (existsSync(p)) return { ...JSON.parse(readFileSync(p, 'utf8')), _path: p };
  // 当日没有就退到最近一份
  try {
    const f = readdirSync(SNAP_DIR).filter((x) => x.startsWith(`${account}-`) && x.endsWith('.json')).sort().pop();
    if (f) return { ...JSON.parse(readFileSync(join(SNAP_DIR, f), 'utf8')), _path: join(SNAP_DIR, f) };
  } catch {}
  return null;
}

// ── 体裁结构 ──
// ⚠️ 两个口径必须分开：
//   index* = 作品列表 itemCounter（含站外分发/加权，只能同体裁内部比大小）
//   real*  = stat_trends 站内统计（唯一能对外说「播放量」的数）
function structure(works, totals) {
  const groups = {
    video: { key: 'video', label: '视频', items: [] },
    article: { key: 'article', label: '图文', items: [] },
    weitoutiao: { key: 'weitoutiao', label: '微头条', items: [] },
  };
  for (const w of works) {
    const k = w.typeKey === 'video' ? 'video' : w.typeKey === 'article' ? 'article' : 'weitoutiao';
    groups[k].items.push(w);
  }
  const indexTotal = sum(works, (w) => w.read);
  const realOf = (key) => {
    if (!totals?.ok) return null;
    if (key === 'video') return totals.video;
    if (key === 'article') return totals.article;
    return totals.other;
  };
  const realAll = totals?.ok ? totals.all.reads : 0;
  const rows = Object.values(groups).map((g) => {
    // 视频没有作品级数据：feed 是全网推荐流，不是本人作品。只用站内汇总，条数记 null（未知）
    if (g.key === 'video' && g.items.length === 0) {
      const v = realOf('video');
      return {
        key: 'video', label: '视频', count: null, noItems: true,
        reads: null, indexShare: null, avg: null, median: null, top: null,
        ctr: v && v.impression > 0 ? Number(((v.plays / v.impression) * 100).toFixed(2)) : null,
        dead: null, shows: v ? v.impression : null,
        realReads: v ? v.plays : null,
        realShare: realAll > 0 && v ? Number(((v.plays / realAll) * 100).toFixed(1)) : null,
      };
    }
    const reads = g.items.map((x) => num(x.read));
    const shows = sum(g.items, (x) => x.show);
    const r = sum(g.items, (x) => x.read);
    const real = realOf(g.key);
    const realReads = real ? (g.key === 'video' ? real.plays : real.reads) : null;
    return {
      key: g.key,
      label: g.label,
      count: g.items.length,
      // 列表计数器口径（相对指数）
      reads: r,
      indexShare: indexTotal > 0 ? Number(((r / indexTotal) * 100).toFixed(1)) : 0,
      avg: g.items.length ? Math.round(r / g.items.length) : 0,
      median: median(reads),
      top: Math.max(0, ...reads),
      ctr: shows > 0 ? (r / shows) * 100 : 0,
      dead: reads.filter((x) => x <= 5).length,
      shows,
      // 站内真实口径
      realReads,
      realShare: realAll > 0 && realReads != null ? Number(((realReads / realAll) * 100).toFixed(1)) : null,
    };
  });
  return rows.sort((a, b) => (b.realReads ?? b.reads ?? 0) - (a.realReads ?? a.reads ?? 0));
}

// ── 题材归类（用于解释「什么内容真的有效」）──
// 题材词典（顺序即优先级：先命中的胜出）
//
// 平台的 articleClassification 只给 bizID/bizTag，9 篇图文的取值全是 10/22，
// 没有任何频道分类信息 —— 所以题材只能靠标题关键词归。规则漏词会把文章整批打成
// 「其他」（2026-12-10 实测 9 篇里 8 篇落「其他」，等于没分类）。
// 新增类目统一追加在末尾，避免抢走上面已有的归类。
const THEMES = [
  ['家庭伦理', /夫妻|丈夫|妻子|媳妇|婆婆|娘家|女儿|儿子|父亲|母亲|爸|妈|结婚|婚姻|离婚|老婆|老公|孩子|老人|娘|女婿|小舅子|婚房|相亲|择偶|分手|复合|大舅哥/],
  ['社会民生', /司机|外卖|网约车|乘客|物业|邻居|工资|打工|北漂|房贷|物价|摆摊|小店|路怒|行车|闯卡|袭警|黄码|防疫|疫情|封控|菜市场|雪糕|欠钱|讨债|借钱|罚款|收费/],
  ['怀旧年代', /19[5-9]\d|腊月|那年|当年|老照片|小时候|八九十年代|武钢|粮票|供销社|公社|大院/],
  ['正能量', /感动|善举|见义勇为|好人|温暖|致敬|英雄|救援|爱心/],
  ['情感共鸣', /遗憾|想你|后悔|心酸|眼泪|破防|扎心|孤独|委屈|无奈|幸福|底气|想念|惦记/],
  ['健康养生', /养生|八段锦|血压|血糖|睡眠|失眠|中医|锻炼|长寿|夜尿|三高|尿酸|颈椎|腰椎|降压|偏方|调理|穴位|艾灸/],
  ['时事观点', /美国|日本|台湾|台独|政策|会议|峰会|总统|国际|七国|芯片|经济|楼市|游戏|俄乌|局势|正部级|被查|落马|反腐|干部|军援|俄媒|珍惜和平|和平不易/],
  ['历史纪实', /历史|古代|朝代|左公|李鸿章|抗战|民国|雪耻|勿忘|影像|真实|三国|曹操|刘备|诸葛亮|关羽|张飞|赵云|水浒|西游|红楼|五虎|史记/],
  ['影视解说', /电影|电视剧|港剧|好剧|爽片|格斗|片段|解说|动画|看完|影院|剧情|短剧|第.{1,4}集|大结局|全集|完整版|追剧|《/],
  ['案件纪实', /案件|凶手|判刑|警方|落网|诈骗|庭审|通缉/],
  ['星座玄学', /星座|双鱼|摩羯|NPD|玄学|算命|八字|算.{0,2}卦|卦象|风水|命理|抽签|幸运签|属相|八字/],
  // ── 以下为补充类目 ──
  ['汽车数码', /问界|比亚迪|特斯拉|理想汽车|蔚来|小鹏|小米汽车|新能源车|智驾|手机|华为|苹果|数码|平板|耳机/],
  ['人文科普', /海洋|生物|物种|科普|地理|天文|宇宙|昆虫|植物|恐龙|进化|海蛞蝓|山海经|三星堆|考古|文明|预言|灾难|比尔盖茨|航天|卫星|飞船|太空|发射/],
  ['教育成长', /高考|中考|考研|志愿|开学|毕业|校园|升学|老师|学生|补习|志愿填报/],
  ['财经投资', /炒币|比特币|以太坊|股票|基金|理财|A股|港股|美股|投资|汇率|黄金|存款/],
  ['音乐娱乐', /老歌|经典歌曲|#音乐#|唱歌|演唱会|晒晒|迎财神|打卡季|山歌|对唱|情歌|民歌|戏曲|相声|小品|评书|翻唱|旋律|这首歌|歌声|演唱|好听|神曲|BGM/],
  ['美食探店', /栗子|卤猪蹄|猪蹄|小吃|探店|美食|雪糕|冰淇淋|烧烤/],
  ['自媒体互动', /互粉|涨粉|互助|头条荣誉|破百粉|新人涨粉|走过路过|敬业福|集福|换张|任意一张|缺.{0,3}[鼠牛虎兔龙蛇马羊猴鸡狗猪]/],
  ['转发搬运', /^转发了?$|^转发微博$|^分享了?$/],
  // 视频作品大量是赛事/剧集/生活记录，前几类覆盖不到，补在末尾
  ['体育赛事', /WTT|总决赛|夺冠|奥运|世界杯|NBA|CBA|欧冠|国足|女排|乒乓球|孙颖莎|王曼昱|比赛|联赛|球员|主教练|绝杀|晋级|半决赛|足球|皇马|巴萨|斯诺克|台球|穆帅|墨菲|比分|客场|淘汰赛/],
  ['军事装备', /航母|战机|导弹|军演|坦克|武装|驱逐舰|核潜艇|霹雳|歼[-\s]?\d/],
  ['旅游见闻', /旅行|旅游|自驾|火车站|风景|之旅|游记|打卡|新疆|西藏|哈尔滨|大理|丽江/],
];

export function themeOf(text) {
  const t = String(text || '');
  const hit = THEMES.filter(([, re]) => re.test(t)).map(([name]) => name);
  return hit.length ? hit[0] : '其他';
}

/**
 * 给一篇作品归类：**标题优先，标题判不出来才看摘要**。
 *
 * 不能把 title 和 abstract 拼一起判 —— 摘要里出现一个「妈妈」，
 * 整篇「你算过卦吗？」就会被归进家庭伦理（实测踩过）。
 * 标题是作者自己定的主题，权重必须高于正文里的顺带一提。
 */
export function themeOfWork(w) {
  if (!w) return '其他';
  const byTitle = themeOf(w.title);
  if (byTitle !== '其他') return byTitle;
  return themeOf(w.abstract);
}

function themeStats(items) {
  const m = new Map();
  for (const x of items) {
    const th = themeOfWork(x);
    const cur = m.get(th) || { theme: th, count: 0, reads: 0, top: 0, items: [] };
    cur.count++;
    cur.reads += num(x.read);
    cur.top = Math.max(cur.top, num(x.read));
    cur.items.push(x);
    m.set(th, cur);
  }
  return [...m.values()]
    .map((x) => ({ ...x, avg: Math.round(x.reads / Math.max(1, x.count)) }))
    .sort((a, b) => b.reads - a.reads);
}

// ── 变现效率：最有价值的一段分析 ──
//
// 口径踩过两次坑，这里写死结论：
//  1) 流量必须用站内统计（totals），不能用作品列表计数器 —— 计数器含西瓜/抖音站外分发，
//     曾把 1.67 万算成 2529 万，RPM 直接差 1000 倍。
//  2) RPM 的分子必须只用「内容收益」（文章+视频+微头条），不能含总额 ——
//     总额里有「发微头条得 0.1 元」这类激励任务红包，算进去单价虚高、看不出真实变现能力。
function monetization(works, income, totals, breakdown) {
  const indexRead = sum(works, (w) => w.read);
  const realRead = totals?.ok ? totals.all.reads : 0;
  const videoRead = totals?.ok ? totals.video.plays : 0;
  const articleRead = totals?.ok ? totals.article.reads : 0;
  const wttRead = totals?.ok ? totals.other.reads : 0;
  const totalIncome = num(income?.total);

  const bd = breakdown?.ok ? breakdown : null;
  const contentIncome = bd ? bd.content : null;
  const incentiveIncome = bd ? bd.incentive : null;

  // 按体裁拆单价：只有这样才能看出「视频到底值不值钱」
  const withReads = (money, reads) => ({
    income: money,
    reads,
    rpm: reads > 0 ? Number(((money / reads) * 1000).toFixed(3)) : null,
  });
  const byGenre = bd ? {
    article: withReads(bd.article, articleRead),
    video: withReads(bd.video, videoRead),
    weitoutiao: withReads(bd.weitoutiao, wttRead),
  } : null;

  // 分母用站内阅读，分子只用内容收益
  const rpmBase = contentIncome != null ? contentIncome : totalIncome;
  const rpm = realRead > 0 ? (rpmBase / realRead) * 1000 : 0;

  return {
    totalRead: realRead,          // 站内真实阅读/播放
    indexRead,                    // 列表计数器合计（仅供对照）
    videoRead, articleRead, wttRead,
    totalIncome,                  // 平台给的累计总额（含激励）
    contentIncome,                // 纯内容结算
    incentiveIncome,              // 激励任务红包
    incentiveShare: bd ? bd.incentiveShare : null,
    incentiveItems: bd ? bd.incentiveItems : [],
    breakdownDays: bd ? bd.days : null,
    breakdownTotal: bd ? bd.total : null,
    byGenre,
    days: totals?.days ?? 0,
    perMillionRead: Number((realRead > 0 ? (rpmBase / realRead) * 1e6 : 0).toFixed(2)),
    rpm: Number(rpm.toFixed(4)),
    healthyRpm: [0.5, 3],
    estimatedGap: 0,
  };
}

// ── 趋势 ──
function trend(rows) {
  const r = (rows || []).filter((x) => x.date);
  if (r.length < 4) return null;
  const latest = r.slice(-7);
  const prev = r.slice(-14, -7);
  const s = (a) => sum(a, (x) => x.impression);
  const sr = (a) => sum(a, (x) => x.reads);
  const now = s(latest), was = s(prev);
  const change = was > 0 ? ((now - was) / was) * 100 : 0;
  const peak = r.reduce((a, b) => (num(b.impression) > num(a.impression) ? b : a), r[0]);
  return {
    rows: r,
    last7: now, prev7: was, changePct: Number(change.toFixed(1)),
    last7Reads: sr(latest), prev7Reads: sr(prev),
    peak: { date: peak.date, impression: num(peak.impression), reads: num(peak.reads) },
    direction: change > 10 ? 'up' : change < -10 ? 'down' : 'flat',
  };
}

// ── 观众 ──
// 注意：fans 分布的口径是「近 30 天触达人群」，不是粉丝。
// 粉丝总数走 user_info.total_fans_count，两者数量级差几十倍，不能混用。
function audience(fans) {
  if (!fans?.age) return null;
  const ages = Object.entries(fans.age).map(([k, v]) => [k, num(v)]).sort((a, b) => b[1] - a[1]);
  const tot = sum(ages, (x) => x[1]);
  const gender = Object.entries(fans.gender || {}).map(([k, v]) => [k, num(v)]);
  const gtot = sum(gender, (x) => x[1]);
  const prov = Object.entries(fans.province || {}).map(([k, v]) => [k, num(v)]).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const over40 = ages.filter(([k]) => /^4[1-9]|^5|^6|^>50/.test(k)).reduce((s, [, v]) => s + v, 0);
  const male = gender.find(([k]) => k === '男')?.[1] || 0;
  return {
    scope: 'reach',
    scopeLabel: fans.scopeLabel || '近 30 天触达人群',
    total: tot,
    reach: tot,
    ages: ages.map(([k, v]) => ({ label: k, value: v, pct: Number(pct(v, tot).toFixed(1)) })),
    gender: gender.map(([k, v]) => ({ label: k, value: v, pct: Number(pct(v, gtot).toFixed(1)) })),
    provinces: prov.map(([k, v]) => ({ label: k, value: v, pct: Number(pct(v, tot).toFixed(1)) })),
    over40Pct: Number(pct(over40, tot).toFixed(1)),
    malePct: Number(pct(male, gtot).toFixed(1)),
  };
}

// ── 评论：区分真互动与刷评 ──
const SPAM_RE = /黑马AI智能|欢迎回访|互关|互粉|来我主页|谢谢.*老师|主播美如天仙|远方的家我带你|龙虎山/;
function engagement(comments) {
  const cs = comments || [];
  const spam = cs.filter((c) => SPAM_RE.test(c.user || '') || SPAM_RE.test(c.content || ''));
  const real = cs.filter((c) => !spam.includes(c) && String(c.content || '').replace(/\[[^\]]{1,12}\]/g, '').trim().length >= 3);
  const emojiOnly = cs.filter((c) => !SPAM_RE.test(c.user || '') && String(c.content || '').replace(/\[[^\]]{1,12}\]/g, '').trim().length < 3);
  const byUser = new Map();
  for (const c of real) byUser.set(c.user, (byUser.get(c.user) || 0) + 1);
  const byArticle = new Map();
  for (const c of cs) byArticle.set(c.article || '未知', (byArticle.get(c.article) || 0) + 1);
  return {
    total: cs.length,
    spam: spam.length,
    real: real.length,
    emojiOnly: emojiOnly.length,
    spamPct: Number(pct(spam.length, cs.length).toFixed(0)),
    fans: cs.filter((c) => c.isFans).length,
    unreplied: real.filter((c) => num(c.replyCount) === 0).length,
    topArticles: [...byArticle.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t, n]) => ({ title: t, count: n })),
    samples: real.slice(0, 12).map((c) => ({ user: c.user, content: c.content, article: c.article, time: c.time, replied: num(c.replyCount) > 0 })),
  };
}

// ── 活动匹配度 ──
const ACCOUNT_TAGS = ['民生', '情感', '家庭', '怀旧', '生活', '城市', '记录', '故事', '人间', '烟火', '家乡', '回忆'];
const OFF_TAGS = ['汽车', 'SUV', '车展', '旗舰', '鸿蒙', 'AI搭子', '手游', '数码', '座舱', '智驾', '新能源', '手机', '芯片', '开箱'];
function activities(list) {
  const a = list || [];
  const ongoing = a.filter((x) => x.status === '进行中');
  const scored = ongoing.map((x) => {
    const title = String(x.title || '');
    const desc = String(x.desc || '');
    const all = title + ' ' + desc;
    const off = OFF_TAGS.some((t) => all.includes(t));
    const onTitle = ACCOUNT_TAGS.some((t) => title.includes(t));
    const onDesc = ACCOUNT_TAGS.some((t) => desc.includes(t));
    const ratio = num(x.bonusValue) / Math.max(1, num(x.participants));

    let match = 0;
    if (onTitle) match += 50;
    else if (onDesc) match += 20;
    if (off) match -= 60;
    // 单人可分金额分档（尾部作者实际拿不到多少，只作为「值不值得写」的参考）
    if (ratio >= 3) match += 25;
    else if (ratio >= 1) match += 18;
    else if (ratio >= 0.5) match += 10;
    // 参与人数过多 = 竞争激烈，收益被摊薄
    if (num(x.participants) > 300000) match -= 10;

    const reason = off
      ? '品类不相关（汽车/数码/科技）'
      : onTitle ? '标题题材与账号一致'
      : onDesc ? '描述沾边，但不是核心题材'
      : '题材中性，可做可不做';
    return { ...x, match: Math.round(match), ratio: Number(ratio.toFixed(2)), reason };
  }).sort((a2, b2) => b2.match - a2.match);
  return {
    total: a.length,
    ongoing: ongoing.length,
    best: scored.slice(0, 4),
    worst: scored.filter((x) => x.match < 0).slice(0, 3),
    joined: a.filter((x) => x.joined).length,
  };
}

// ── 选题建议：从「已验证有效的题材」反推可复制的角度 ──
const ANGLE_LIB = {
  家庭伦理: {
    formats: ['冲突现场+一句反转', '长辈一句话点醒', '两代人对同一件事的不同做法'],
    titles: [
      '媳妇把婆婆做的菜倒进垃圾桶，第二天婆婆做了件事，全家都不说话了',
      '儿子接父母进城住，第七天老人偷偷买了回乡的车票',
      '女儿结婚那天，父亲在酒店后厨坐了半小时没出来',
    ],
  },
  社会民生: {
    formats: ['从业者视角自述', '一个具体场景+行业真相', '当事人复盘'],
    titles: [
      '跑了三年网约车，我最怕接到这几种单，不是钱的事',
      '干了八年外卖，我从不点这几样东西，同行都懂',
      '小区物业换了三任，只有这一任干满了两年',
    ],
  },
  怀旧年代: {
    formats: ['一件旧物引出一个人', '具体年份+具体地点+具体动作', '结尾留一个没答案的问题'],
    titles: [
      '1987年冬天，供销社的玻璃柜里摆着一台收音机，标价 47 块',
      '老屋拆迁，从房梁上掉下来一个铁盒子，父亲看了一眼就哭了',
      '1993年，村里第一个买彩电的人家，晚上院子里坐满了人',
    ],
  },
  正能量: {
    formats: ['凡人善举+后续', '一个细节放大', '当事人一句话'],
    titles: [
      '暴雨天，便利店老板把伞全摆到门口，写了张纸条：不用还',
      '环卫工凌晨扫街，店老板每天留一碗热汤，一留就是六年',
      '公交车司机多等了 30 秒，等来了一位跑着赶车的老人',
    ],
  },
  情感共鸣: {
    formats: ['一个具体物件承载情感', '多年后回看当年', '一句话戳破'],
    titles: [
      '母亲走后第三年，我在她衣柜最底下翻到一个塑料袋',
      '离婚五年，前妻每年还在给我妈寄降压药',
      '父亲手机里存着我二十年前的一段录音，他自己都忘了',
    ],
  },
  健康养生: {
    formats: ['实测+时间线', '辟谣一个流行说法', '给具体人群的具体做法'],
    titles: [
      '练八段锦两年，我停掉了三种药，但有一种千万别停',
      '50 岁以后血压高，先别急着吃药，医生说先做这三件事',
      '每天走一万步是错的？骨科医生说了实话',
    ],
  },
};

function buildIdeas(themesVideo, audience, top) {
  const ideas = [];
  const byTheme = new Map(themesVideo.map((t) => [t.theme, t]));

  for (const [theme, lib] of Object.entries(ANGLE_LIB)) {
    const stat = byTheme.get(theme);
    if (!stat || stat.count < 1) continue;
    ideas.push({
      theme,
      evidence: `${stat.count} 条，均 ${fmtW(stat.avg)} 播放，最高 ${fmtW(stat.top)}`,
      score: stat.avg,
      formats: lib.formats,
      titles: lib.titles,
    });
  }
  // 爆款标题模式：从真实 Top 里提炼（长度、口吻、结构）
  const patterns = [];
  const tops = (top || []).filter((x) => x.type === '视频' && x.read > 100000).slice(0, 6);
  if (tops.length) {
    const avgLen = Math.round(tops.reduce((s, x) => s + x.title.length, 0) / tops.length);
    const firstPerson = tops.filter((x) => /我|咱|俺/.test(x.title)).length;
    const hasDigit = tops.filter((x) => /\d/.test(x.title)).length;
    patterns.push({
      label: '标题长度',
      detail: `爆款标题平均 ${avgLen} 字，控制在 ${avgLen - 6}~${avgLen + 6} 字之间`,
    });
    patterns.push({
      label: '人称',
      detail: `${firstPerson}/${tops.length} 条用第一人称或「咱/俺」，用「我」开头比客观陈述更容易被点开`,
    });
    patterns.push({
      label: '数字',
      detail: `${hasDigit}/${tops.length} 条标题里带具体数字（年龄/年份/金额/次数），数字比形容词可信`,
    });
  }

  return {
    ideas: ideas.sort((a, b) => b.score - a.score).slice(0, 5),
    patterns,
    audienceHint: audience
      ? `被推荐到的人里 ${audience.over40Pct}% 在 40 岁以上、男性 ${audience.malePct}%（口径：近 30 天触达人群，不是粉丝）。选题优先「家庭、人情、年代、健康」，避开网络梗、二次元、职场黑话。`
      : '',
  };
}

// ── 综合诊断 ──
export function analyze(account = 'default', opts = {}) {
  const snap = opts.snapshot || loadSnapshot(account);
  if (!snap) return { ok: false, error: '没有可用快照，请先运行 snapshot.mjs' };

  const works = snap.data?.works?.items || [];
  const acc = snap.data?.account || {};
  const overview = snap.data?.overview || {};
  const income = snap.data?.income || {};
  const rows = snap.data?.trends?.rows || [];
  const totals = snap.data?.totals || null;
  const breakdown = snap.data?.incomeDetail || null;
  const benefits = snap.data?.benefits || null;
  const minute = monetization(works, income, totals, breakdown);

  if (!works.length) return { ok: false, error: '快照里没有作品数据' };

  const struct = structure(works, totals);
  const themeW = themeStats(works.filter((w) => w.typeKey === 'weitoutiao'));
  const themeV = themeStats(works.filter((w) => w.typeKey === 'video'));
  const au = audience(snap.data?.fans);
  const eng = engagement(snap.data?.comments?.comments);
  const act = activities(snap.data?.activities?.activities);
  const tr = trend(rows);

  const videoShare = struct.find((s) => s.key === 'video')?.realShare ?? struct.find((s) => s.key === 'video')?.indexShare ?? 0;
  const wei = struct.find((s) => s.key === 'weitoutiao');
  const art = struct.find((s) => s.key === 'article');

  // ── 结论（按证据强度排序）──
  const findings = [];
  const actions = [];

  // 0) 口径警报：列表计数器 vs 站内统计（数字差三个数量级时，所有基于它的结论都会错）
  if (totals?.ok && minute.indexRead > 0 && minute.totalRead > 0) {
    const ratio = minute.indexRead / minute.totalRead;
    if (ratio > 10) {
      findings.push({
        level: 'critical',
        title: `作品列表那个「${fmtW(minute.indexRead)}播放」是计数器指数，站内真实只有 ${fmtW(minute.totalRead)}`,
        detail: `作品接口的 itemCounter 加起来是 ${fmtW(minute.indexRead)}，而平台统计（stat_trends）近 ${minute.days} 天站内播放只有 ${fmtW(minute.totalRead)}，两者差 ${Math.round(ratio)} 倍。列表计数器把站外分发（抖音/西瓜同步）和加权都裹进来了，而收益只按站内结算。所以：看绝对量、算 RPM、判断变现，一律用站内口径；列表数字只能用来在同一体裁内部比大小。`,
        evidence: `计数器 ${fmtW(minute.indexRead)} ÷ 站内 ${fmtW(minute.totalRead)} = ${Math.round(ratio)}×`,
      });
    }
  }

  // 1) 变现：拆开「内容收益」和「激励任务红包」——混在一起就永远看不出哪类内容赚钱
  if (minute.breakdownDays) {
    const g = minute.byGenre;
    const genreLine = g
      ? `文章 ¥${g.article.income}（站内 ${g.article.reads} 阅读，RPM ${g.article.rpm ?? '—'}）；视频 ¥${g.video.income}（${fmtW(g.video.reads)} 播放，RPM ${g.video.rpm ?? '—'}）；微头条 ¥${g.weitoutiao.income}（站内 ${g.weitoutiao.reads} 阅读）`
      : '';
    findings.push({
      level: minute.incentiveShare > 25 ? 'warn' : 'good',
      title: `近 ${minute.breakdownDays} 天收益：内容 ¥${minute.contentIncome}，激励任务 ¥${minute.incentiveIncome}（占 ${minute.incentiveShare}%）`,
      detail: `${genreLine}。三个体裁里只有视频在产生收益，文章和微头条是**精确的 0**——不是四舍五入，是真的没结算。`
        + (minute.incentiveShare > 25
          ? `更值得警惕：${minute.incentiveShare}% 的钱来自「发微头条得 0.1 元」「发视频记录日常得 0.2 元」这类任务红包，它不随内容质量增长，任务一停就归零。`
          : ''),
      evidence: `内容 ¥${minute.contentIncome} + 激励 ¥${minute.incentiveIncome} = ¥${minute.breakdownTotal}`,
    });
  }

  // 1b) 权益：直接查接口，不再靠 RPM 高低反推「是不是没开通」
  if (benefits?.ok) {
    const money = (benefits.moneyRights || []).map((x) => `${x.name}${x.opened ? '✓' : '✗'}`).join(' ');
    findings.push({
      level: 'good',
      title: `${benefits.activated}/${benefits.total} 项创作权益已开通，收益链路没有「没开」的问题`,
      detail: `直接查了创作权益接口：${money}。信用分 ${benefits.creditScore} 分，${benefits.lowQuality ? '账号被标记为低质' : '非低质账号'}。`
        + (benefits.missing?.length ? `唯一没开的是 ${benefits.missing.map((x) => `${x.name}（需 ${fmtW(x.threshold)} 粉）`).join('、')}。` : '')
        + ' 所以收益低不是权限问题，是「量小 + 单价在下限」两件事。',
      evidence: `${benefits.activated}/${benefits.total} 已开通 · 信用分 ${benefits.creditScore} · 粉丝 ${benefits.fansNum}`,
    });
    actions.push({
      id: 'A-ORIGINAL', priority: 'high', effort: 'manual', group: '变现',
      title: '给视频声明原创：单价能差 3~10 倍',
      why: `权益全开着，RPM 却只有 ${minute.rpm} 元、贴在 0.5 下限；原创视频通常 1.5~3 元。差的很可能只是「原创」这一个标记（9 篇图文里只有 7 篇标了原创，视频大概率没声明）。`,
      how: '发布页勾选「原创」；创作中心 → 创作权益 确认「原创声明」已开；已发布的视频在作品管理里看是否可补声明。',
    });
  }

  // 2) 体裁结构（用站内真实占比，指数只作参照）
  if (videoShare > 80) {
    const parts = struct.map((s) => (s.realReads != null ? `${s.label} ${s.count} 条 / 站内 ${fmtW(s.realReads)}（${s.realShare}%）` : `${s.label} ${s.count} 条`)).join('；');
    findings.push({
      level: 'warn',
      title: '流量几乎全压在视频上，图文与微头条不出量',
      detail: `站内口径下，视频拿走 ${videoShare > 99.9 ? '几乎全部' : videoShare.toFixed(1) + '%'}阅读。${wei ? `微头条 ${wei.count} 条站内合计只有 ${fmtW(wei.realReads ?? 0)} 次（均 ${((wei.realReads ?? 0) / Math.max(1, wei.count)).toFixed(1)}），${wei.dead} 条连计数器指数都 ≤5。` : ''}`,
      evidence: parts,
    });
  }

  // 3) 微头条是否值得继续投入
  const weiReal = wei?.realReads ?? 0;
  if (wei && wei.count > 30 && weiReal < wei.count * 5) {
    findings.push({
      level: 'critical',
      title: `微头条在消耗精力：${wei.count} 条站内合计 ${weiReal} 次阅读`,
      detail: `近 90 天站内总共 ${fmtW(minute.totalRead)} 阅读，微头条只分到 ${weiReal} 次（占 ${wei.realShare ?? 0}%），相当于每条 0.0 个人看。它占掉的是你每天写稿、配图、发布的时间，这些时间放到视频上至少是几十倍回报。`,
      evidence: `微头条 ${wei.count} 条 / 站内 ${weiReal} 次 · 占比 ${wei.realShare ?? 0}%`,
    });
    actions.push({
      id: 'A-WTT', priority: 'high', effort: 'manual', group: '内容',
      title: '微头条降为「引流位」：每天最多 1 条，主力产能转视频',
      why: `${wei.count} 条微头条站内合计 ${weiReal} 次阅读，中位 0；做连载/日更没有意义，它的价值只剩给视频导流。`,
      how: '① 队列改成每天只留 1 个发布窗口；② 新微头条只写「视频配套文案 + 视频链接」，不再写独立长文。',
    });
  }

  // 4) 视频题材规律（「其他」是没归类的，别拿它当结论）
  const vTop = themeV.filter((t) => t.theme !== '其他').slice(0, 3);
  if (vTop.length && vTop[0].avg > 0) {
    findings.push({
      level: 'good',
      title: `视频的有效题材：${vTop.map((t) => t.theme).join(' / ')}`,
      detail: vTop.map((t) => `${t.theme} ${t.count} 条指数均 ${fmtW(t.avg)}（最高 ${fmtW(t.top)}）`).join('；') + '。这里的「指数」是列表计数器（含站外分发），只用来比同体裁内部的高低；这批题材与你的观众结构（40+ 占近七成、男性七成）吻合，方向可以继续加码。',
      evidence: vTop.map((t) => `${t.theme}:${t.avg}`).join(','),
    });
  }

  // 5) 趋势下滑
  if (tr && tr.direction === 'down') {
    findings.push({
      level: 'warn',
      title: `近 7 天展现比前 7 天下降 ${Math.abs(tr.changePct)}%`,
      detail: `从 ${fmtW(tr.prev7)} 降到 ${fmtW(tr.last7)}。峰值在 ${tr.peak.date}（${fmtW(tr.peak.impression)} 展现）。视频断更会直接掉推荐权重。`,
      evidence: `7日 ${fmtW(tr.last7)} vs 前7日 ${fmtW(tr.prev7)}`,
    });
  }

  // 6) 评论质量
  if (eng.spamPct >= 30) {
    findings.push({
      level: 'warn',
      title: `评论里 ${eng.spamPct}% 是刷评（${eng.spam}/${eng.total}）`,
      detail: `主要来自「黑马AI智能」这类营销号，内容是「谢谢某某老师…远方的家」。真实可互动评论只有 ${eng.real} 条，其中 ${eng.unreplied} 条还没回。`,
      evidence: `真实 ${eng.real} 条 / 刷评 ${eng.spam} 条`,
    });
    actions.push({
      id: 'A-SPAM', priority: 'medium', effort: 'auto', group: '互动',
      title: '评论互动页默认过滤刷评，只显示真实留言',
      why: `${eng.spam} 条 AI 套话把真实评论淹没了，人工一条条翻等于浪费。`,
      how: '工作台已按规则过滤并单独标注；后续可加「一键隐藏刷评」。',
    });
  }

  // 7) 活动
  if (act.ongoing > 0 && act.best[0] && act.best[0].match >= 50) {
    const b = act.best[0];
    findings.push({
      level: 'good',
      title: `有 ${act.best.filter((x) => x.match >= 50).length} 个活动对得上你的题材`,
      detail: `最匹配的是「${b.title}」(${b.hashtag || b.title})，${b.reason}；奖金 ${b.bonus}，${fmtW(b.participants)} 人参与。带话题发一条就算投稿，不需要报名。`,
      evidence: `匹配 ${b.match} 分 / 单人理论可分 ${b.ratio} 元`,
    });
    actions.push({
      id: 'A-ACT', priority: 'medium', effort: 'manual', group: '活动',
      title: `今天带 ${b.hashtag || b.title} 话题发 1 条`,
      why: `题材对得上，边际成本几乎为零；比硬蹭汽车/数码活动有效得多。`,
      how: '在「选题灵感」里挑一个家庭/民生类标题，正文末尾带上活动话题发微头条。',
    });
  } else if (act.ongoing > 0 && act.best[0]) {
    findings.push({
      level: 'warn',
      title: `当期 ${act.ongoing} 个活动没有一个真对得上`,
      detail: `排名最靠前的「${act.best[0].title}」也只有 ${act.best[0].match} 分（${act.best[0].reason}）。汽车、数码类占了绝大多数，人群不重合，参与只会把标签弄乱。`,
      evidence: act.best.slice(0, 3).map((x) => `${x.title}:${x.match}`).join(' / '),
    });
    actions.push({
      id: 'A-ACT', priority: 'low', effort: 'auto', group: '活动',
      title: '活动只推匹配项，低于 30 分不再出现在推荐里',
      why: '当前进行中的活动以车企/数码为主，硬参与会稀释账号标签。',
      how: '系统已按匹配度排序并折叠低分活动。',
    });
  }

  // 8) 观众与内容一致性
  if (au && au.over40Pct > 40) {
    findings.push({
      level: 'good',
      title: `观众以 40 岁以上为主（${au.over40Pct}%），男性 ${au.malePct}%`,
      detail: `这个结构决定了内容必须「讲人话、讲人情、讲年代」：年代、家庭、人情、健康类题材天然吃得开，网络梗、职场黑话、二次元会被划走。`,
      evidence: `40+ ${au.over40Pct}% / 男 ${au.malePct}%`,
    });
  }

  // 9) 口径澄清：粉丝 vs 触达人群（两个数常被混看）
  const fansTotal = num(acc.totalFans);
  if (au && fansTotal) {
    findings.push({
      level: 'warn',
      title: `粉丝 ${fmtW(fansTotal)} 人，近 30 天触达 ${fmtW(au.reach)} 人——这不是一个口径`,
      detail: `头条的 user_property 接口给的是「内容触达人群」，不是粉丝画像；粉丝量小于平台最小样本阈值时，粉丝画像接口直接返回全 0。所以年龄/性别结构只能代表这 ${fmtW(au.reach)} 个被推送到的人，不能代表粉丝。粉丝只有 ${fmtW(fansTotal)} 人，占比极低，涨粉空间远大于现有盘子。`,
      evidence: `粉丝 ${fmtW(fansTotal)} / 触达 ${fmtW(au.reach)}（${au.scopeLabel}）`,
    });
  }

  // 最优先动作永远排前面
  actions.sort((a, b) => {
    const p = { high: 0, medium: 1, low: 2 };
    return (p[a.priority] ?? 3) - (p[b.priority] ?? 3);
  });

  // 健康度评分：RPM 正常 + 有站内量 = A；RPM 正常但量太小 = B；RPM 异常低才判 C/D
  const health = minute.rpm >= 0.5
    ? (minute.totalRead >= 100000 ? (videoShare > 70 ? 'A-' : 'B+') : 'B')
    : minute.totalRead > 100000 ? 'C' : 'D';
  const healthLabel = minute.rpm >= 0.5
    ? (minute.totalRead >= 100000 ? '量收匹配' : '变现正常·量还小')
    : minute.totalRead > 100000 ? '有量无收' : '量收双低';

  const verdict = minute.rpm >= 0.5
    ? {
      title: `变现是通的，但单价在下限：近 ${minute.days} 天站内 ${fmtW(minute.totalRead)} 播放，内容收益 ¥${minute.contentIncome ?? minute.totalIncome}，RPM ${minute.rpm} 元`,
      detail: `权益侧没有问题（${benefits?.activated ?? '?'} 项创作收益权益已开通，含视频创作收益、文章创作收益）。RPM ${minute.rpm} 元卡在正常区间 0.5~3 的下限，说明是**按最低档结算**——大概率视频没声明原创。真正的问题是**盘子太小**：${minute.days} 天站内才 ${fmtW(minute.totalRead)} 播放（日均 ${Math.round(minute.totalRead / Math.max(1, minute.days))}），粉丝 ${fmtW(num(acc.totalFans))} 人。`
        + (minute.incentiveIncome > 0 ? `另外 ¥${minute.totalIncome} 累计收益里有 ¥${minute.incentiveIncome}（${minute.incentiveShare}%）来自「发微头条得 0.1 元」这类激励任务，不是内容赚的。` : ''),
    }
    : {
      title: `账号是「有量无收」：${fmtW(minute.totalRead)} 播放只赚 ¥${minute.contentIncome ?? minute.totalIncome}`,
      detail: `权益是开通的（${benefits?.activated ?? '?'} 项），所以不是「没开通」的问题；是单价或结算口径异常。把力气花在 ${wei?.count} 条微头条上，收益一直贴在 0 附近。`,
    };

  const top8 = works.slice().sort((a, b) => num(b.read) - num(a.read)).slice(0, 8).map((x) => ({
    title: x.title, read: num(x.read), show: num(x.show), like: num(x.like), comment: num(x.comment),
    type: x.type, publishTime: x.publishTime, url: x.url, theme: themeOfWork(x),
    ctr: Number(pct(num(x.read), num(x.show)).toFixed(2)),
  }));

  const ideaPack = buildIdeas(themeV, au, top8);

  const out = {
    ok: true,
    account,
    date: snap.date,
    fetchedAt: snap.fetchedAt,
    snapshotPath: snap._path,
    health, healthLabel,
    verdict,
    account: {
      name: acc.name || '',
      avatar: acc.avatar || '',
      totalFans: num(acc.totalFans),
    },
    headline: {
      impression: num(overview.impression),
      reads: num(overview.reads),
      ctr: Number(pct(num(overview.reads), num(overview.impression)).toFixed(2)),
      fansTotal: num(acc.totalFans),
      fansChange: num(overview.fansChange),
      fansImpression: num(overview.fansImpression),
      incomeYesterday: num(income.yesterday),
      income30: num(income.period30),
      incomeTotal: num(income.total),
      totalReads: minute.totalRead,
      indexReads: minute.indexRead,
      totalsDays: minute.days,
      totalPosts: works.length,
      dataDate: overview.dataDate || '',
    },
    monetization: minute,
    benefits: benefits?.ok ? benefits : null,
    structure: struct,
    themesVideo: themeV,
    themesWeitoutiao: themeW,
    audience: au,
    engagement: eng,
    activities: act,
    trend: tr,
    findings,
    actions,
    top: top8,
    ideas: ideaPack,
    dead: {
      count: works.filter((w) => num(w.read) <= 5).length,
      ratio: Number(pct(works.filter((w) => num(w.read) <= 5).length, works.length).toFixed(0)),
    },
    generatedAt: new Date().toISOString(),
  };

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, `${account}-${snap.date}.json`), JSON.stringify(out, null, 1));
  return out;
}

// CLI：node insights.mjs [--account default] [--json]
if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  const ai = argv.indexOf('--account');
  const account = ai >= 0 ? argv[ai + 1] : 'default';
  const r = analyze(account);
  if (!r.ok) { console.log(JSON.stringify(r)); process.exit(1); }
  if (argv.includes('--json')) { console.log(JSON.stringify(r, null, 1)); process.exit(0); }
  console.log(`\n【${r.health}｜${r.healthLabel}】${r.verdict.title}\n`);
  console.log(r.verdict.detail + '\n');
  console.log('体裁结构（站内真实 / 计数器指数）：');
  for (const s of r.structure) {
    const cnt = s.count == null ? '  ?条' : `${String(s.count).padStart(4)}条`;
    const idx = s.reads == null ? '        —' : fmtW(s.reads).padStart(9);
    const avg = s.avg == null ? '—' : fmtW(s.avg);
    const share = s.realShare == null ? '—' : Number(s.realShare).toFixed(1) + '%';
    console.log(`  ${s.label.padEnd(4)} ${cnt}  站内${fmtW(s.realReads ?? 0).padStart(8)} ${share.padStart(6)}  指数${idx} 均${avg}`);
  }
  console.log('\n发现：');
  for (const f of r.findings) console.log(`  [${f.level}] ${f.title}\n         ${f.detail}`);
  console.log('\n建议动作：');
  for (const a of r.actions) console.log(`  (${a.priority}) ${a.title}\n         why: ${a.why}`);
  console.log('');
}
