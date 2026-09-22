#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""头条（toutiao）站点适配转换器（M3+ 收尾）：URL → Content Package。

背景：头条 m/www 页面启用 `_$jsvmprt` 动态反爬壳；桌面 UA 直抓拿不到正文。
本转换器：
  1. 请求使用手机 UA 并跟随短链（m.toutiao.com/is/xxx → /article/…）→ 命中真实正文页；
  2. 壳页检测（含 `_$jsvmprt` 或无 `<title>`）→ 换备用 UA 重试一次；仍壳 → 明确失败提示；
  3. 真实页：标题（og:title/<title>）、按 DOM 顺序提取正文段落与图片（段落启发式
     容器无关；**图片只在正文范围内取**，见下）；
  4. 产出与其它转换器同构：<标题>.md + images/ + source_page.html + metadata.json。

图片处理的三道关口（2026-09 修「正文图漏采 + 占位图/装饰图误入库」）：
  * P0 取地址：`data-src` > `data-original` > `src`，**与属性书写位置无关**
    （旧写法 `(?:data-src|data-original|src)=…` 单次 search 取最左匹配，头条懒加载
    把 `src='data:…占位'` 写在前面，于是永远取到占位符，真实图从未被请求）；
  * P1 占位防线：1×1 / 极小尺寸（按真实格式解析宽高）不进 assets，走失败语义；
  * P2 正文范围：优先 `<article>` 容器，其次 `syl-page-img` 标记，最后整页剔除 UI
    装饰图（logo / app 名 / 底部 logo / 用户头像）。

用法:
    python3 convert_toutiao.py <URL> [输出包目录] [--dry]
成功标记：CONVERT_URL_OK <pkg>（与 convert_url 一致，供编排层复用）。
"""
import datetime
import html as htmlmod
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from datetime import timezone, timedelta

CST = timezone(timedelta(hours=8))
UA_MOBILE = ('Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 '
             '(KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1')
UA_DESKTOP = ('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
              '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36')
_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _HERE)
import _common  # noqa: E402

REMOVE_RE = re.compile(
    r'<\s*(script|style|header|nav|footer|aside|noscript)[^>]*>.*?</\s*\1\s*>', re.I | re.S)
P_RE = re.compile(r'<(p|h[1-6]|blockquote|li)[^>]*>(.*?)</\1>', re.I | re.S)
IMG_RE = re.compile(r'<img[^>]*>', re.I)
TAG_RE = re.compile(r'<[^>]+>')

# ── 图片地址取值（P0）：data-src > data-original > src ─────────────────────────
# 为什么不能用 `(?:data-src|data-original|src)=…` 单次 search：`re.search` 返回的是
# **最左**匹配，只有多个候选起始位置相同时，轮换顺序才起作用。头条正文图是懒加载：
#   <img src='data:image/gif;base64,…占位…' … data-src='https://…real.jpeg'>
# `src` 排在 `data-src` 之前 → 永远取到 base64 占位符，真实正文图从未被请求。
IMG_ATTR_PRIORITY = ('data-src', 'data-original', 'src')

# ── 正文范围（P2）─────────────────────────────────────────────────────────────
# 头条移动页实测：正文全在唯一一个 <article class="syl-article-base syl-page-article …">
# 容器内，正文图带 class="syl-page-img"，而 app logo / app 名 / 底部 logo / 用户头像
# 都在容器外。范围判定只用这些**结构特征**，不用域名黑名单或固定 CDN 前缀。
ARTICLE_RE = re.compile(r'<article\b[^>]*>(.*?)</article>', re.I | re.S)
CLASS_RE = re.compile(r"""\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.I)
BODY_IMG_MARK = 'syl-page-img'
UI_IMG_MARKS = ('logo', 'app-name-image', 'avatar')


def log(msg):
    print(msg, flush=True)


def fetch(url, ua, referer, timeout=30):
    req = urllib.request.Request(url, headers={
        'User-Agent': ua, 'Referer': referer,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9'})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read(), resp.geturl()


def sniff(data):
    for magic, ext in ((b'\x89PNG\r\n\x1a\n', 'png'), (b'\xff\xd8\xff', 'jpg'),
                       (b'GIF87a', 'gif'), (b'GIF89a', 'gif')):
        if data[:len(magic)] == magic:
            return ext
    if data[:4] == b'RIFF' and data[8:12] == b'WEBP':
        return 'webp'
    return 'bin'


def image_size(data):
    """从字节流解析 (宽, 高)；无法解析返回 None。

    只做 GIF / PNG / JPEG 三种（本问题必需且足够），不引入任何图像库。
    """
    if len(data) >= 10 and data[:6] in (b'GIF87a', b'GIF89a'):
        return (data[6] | (data[7] << 8), data[8] | (data[9] << 8))
    if len(data) >= 24 and data[:8] == b'\x89PNG\r\n\x1a\n' and data[12:16] == b'IHDR':
        return (int.from_bytes(data[16:20], 'big'), int.from_bytes(data[20:24], 'big'))
    if len(data) >= 4 and data[:3] == b'\xff\xd8\xff':
        i = 2
        while i + 9 <= len(data):
            if data[i] != 0xFF:
                i += 1
                continue
            marker = data[i + 1]
            if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                i += 2
                continue
            seg = int.from_bytes(data[i + 2:i + 4], 'big')
            # SOF0-3/5-7/9-11/13-15：payload = 精度(1) 高(2) 宽(2) …
            if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7,
                          0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                return (int.from_bytes(data[i + 7:i + 9], 'big'),
                        int.from_bytes(data[i + 5:i + 7], 'big'))
            i += 2 + seg
    return None


PLACEHOLDER_MAX_EDGE = 2      # 任一边 ≤ 2 px 视为占位（含 1×1）


def is_placeholder(data):
    """占位图判定（P1）：把 1×1 / 极小尺寸的图挡在资产之外。

    判定只依据**真实格式 + 实际宽高**：
      * 不用「所有 data: URI 都是占位图」这种粗暴规则 —— 正文合法内嵌图也可能是
        data: URI，那样会误杀；
      * 也不用纯字节阈值 —— 正常小图会被误伤（本仓库既有测试里 16B 的合成 PNG
        就是反例），而 42B/1×1 这个真实故障样本靠尺寸即可精确命中。
    """
    size = image_size(data)
    if size is None:
        return False
    return min(size) <= PLACEHOLDER_MAX_EDGE


class PlaceholderImage(Exception):
    """取到的是占位图（1×1 / 极小尺寸），不是真实正文图。"""


def _attr_value(tag, name):
    """取一个 HTML 属性的值（单/双引号都支持）；不存在返回空串。

    属性名前用负向后行断言挡住 `data-src` 里的 `src` 尾巴，避免误命中。
    """
    pattern = r"""(?<![\w-])%s\s*=\s*(?:"([^"]*)"|'([^']*)')""" % re.escape(name)
    m = re.search(pattern, tag, re.I)
    if not m:
        return ''
    return (m.group(1) if m.group(1) is not None else m.group(2)).strip()


def pick_img_attr(tag):
    """按固定优先级返回 (属性名, 值)；都没有返回 ('', '')。

    **与属性在标签里的书写位置无关**：逐个属性独立查找，而不是一次 search 撞运气。
    """
    for name in IMG_ATTR_PRIORITY:
        val = _attr_value(tag, name)
        if val:
            return name, val
    return '', ''


def pick_img_url(tag):
    """图片真实地址：data-src > data-original > src。"""
    return pick_img_attr(tag)[1]


def img_class(tag):
    m = CLASS_RE.search(tag)
    if not m:
        return ''
    return (m.group(1) if m.group(1) is not None else m.group(2)).strip().lower()


def is_ui_image(tag):
    """页面 UI 装饰图（头条实测：logo / app-name-image / avatar）。"""
    cls = img_class(tag)
    return any(mark in cls for mark in UI_IMG_MARKS)


def is_body_image(tag):
    """正文图标记（头条实测：class 含 syl-page-img）。"""
    return BODY_IMG_MARK in img_class(tag)


def body_image_matches(body):
    """只挑正文图片，返回 [(标签, 在 body 中的绝对位置)]（P2）。

    范围优先级（都是结构特征，不用域名黑名单）：
      1) `<article>` 容器内（两份真实头条页面实测：容器内恰好只含正文图）；
      2) 容器缺失 → 全页取带 `syl-page-img` 标记的图；
      3) 仍无 → 全页（保持旧行为），但剔除 UI 装饰图。
    """
    m = ARTICLE_RE.search(body)
    if m:
        region, off = m.group(1), m.start(1)
        found = [(x.group(0), off + x.start()) for x in IMG_RE.finditer(region)]
        if any(is_body_image(t) for t, _ in found):
            return [(t, p) for t, p in found if is_body_image(t)]
        return [(t, p) for t, p in found if not is_ui_image(t)]
    found = [(x.group(0), x.start()) for x in IMG_RE.finditer(body)]
    marked = [(t, p) for t, p in found if is_body_image(t)]
    if marked:
        return marked
    return [(t, p) for t, p in found if not is_ui_image(t)]


def get_page(url):
    """依次尝试 UA，返回 (html, final_url)；壳页返回 None。"""
    attempts = [(UA_MOBILE, 'https://m.toutiao.com/'), (UA_DESKTOP, 'https://www.toutiao.com/')]
    for ua, ref in attempts:
        try:
            raw, final = fetch(url, ua, ref)
        except Exception as e:
            log('  fetch retry %s -> %r' % (ua[:20], e))
            continue
        text = raw.decode('utf-8', 'ignore')
        shell = ('_$jsvmprt' in text) or ('<title' not in text)
        if not shell:
            return text, final, raw
        log('  命中反爬壳(%s)，换 UA 重试' % ua[:20])
    return None, None, None


def clean_body(html_text):
    """剔除 script/style/header/nav/footer/aside 区块。"""
    return REMOVE_RE.sub(' ', html_text)


_NOISE = ('去听全文', '听资讯', '关注头条新锐', '关注@', '展开全文')


def collect_events(body):
    """返回按位置排序的正文事件：[('p'|'h', text, pos) | ('img', url, pos, attr)]

    段落仍按整页提取（本次不改文本行为）；**图片只在正文范围内取**（P2），
    并带上取值命中的属性名，便于日志区分 data-src / data-original / src。
    """
    events = []
    for m in P_RE.finditer(body):
        txt = htmlmod.unescape(TAG_RE.sub('', m.group(2)))
        txt = re.sub(r'\s+', ' ', txt).strip()
        if txt and not any(n in txt for n in _NOISE):
            events.append((m.group(1).lower(), txt, m.start()))
    for tag, pos in body_image_matches(body):
        attr, url = pick_img_attr(tag)
        if url:
            events.append(('img', url, pos, attr))
    events.sort(key=lambda e: e[2])
    return events


def img_ext_for(url, data):
    path = urllib.parse.urlparse(url).path or ''
    m = re.search(r'\.([a-zA-Z0-9]{2,5})$', path)
    g = (m.group(1).lower() if m else '') or sniff(data)
    return {'jpeg': 'jpg'}.get(g, g if g in ('png', 'jpg', 'gif', 'webp') else 'jpg')


def sips_to_png(src, dst):
    return os.system('sips -s format png "%s" --out "%s" >/dev/null 2>&1' % (src, dst)) == 0


def url_kind(u):
    """日志用地址类型：http / https / data / other。"""
    for scheme in ('https://', 'http://'):
        if u.startswith(scheme):
            return scheme[:-3]
    return 'data' if u.startswith('data:') else 'other'


def safe_url(u, limit=110):
    """日志用地址：去掉查询串与片段（签名参数绝不入日志）。"""
    if u.startswith('data:'):
        head = u.split(',', 1)[0]
        payload = len(u) - len(head) - 1 if ',' in u else 0
        return '%s,…(base64 %d chars)' % (head[:48], payload)
    p = urllib.parse.urlsplit(u)
    out = '%s://%s%s' % (p.scheme, p.netloc, p.path)
    if p.query:
        out += '?…'
    return out[:limit]


def failure_ref(url, n_img):
    """本地化失败/占位时写进 Markdown 的引用。

    - http(s)：保留**原始 URL** —— verify 的「外部 http(s) 图片链接」判 FAIL（既有语义）；
    - data: 等内嵌地址：verify 不把 data: 当外链（只记 odd_ref 告警），所以改引一个
      **不写盘的本地文件名**；FORMAT 会把 `images/` 改写成 `assets/`，于是必然落进
      verify 的「本地图片引用缺失」判 FAIL。两条路都不会静默 PASS。
    """
    if url.startswith(('http://', 'https://')):
        return url
    return 'images/image_%02d.jpg' % n_img


def render_body(events, img_dir, webp2png, title):
    """把正文事件渲染成 Markdown，并下载图片。

    **失败与占位的图都不写盘**，并留下能被 `verify_note.py` 抓住的引用：
    http(s) 保留原始 URL（外链违禁）、内嵌占位符引缺盘文件名（本地引用缺失）。
    历史实现只打日志、不写引用，图没了也没人知道。

    返回值用 dict 而不是元组：调用方需要「正文行 / 图片数 / 失败清单 / 占位清单」，
    元组解包时漏接一个就会在**成功标记之后**才炸 NameError（真实踩过：
    重构后 main 仍引用已移走的 n_img/fails）。具名键让漏接无处可藏。

    @returns {{lines: list, images: int, fails: list, placeholders: list}}
    """
    os.makedirs(img_dir, exist_ok=True)
    img_map = {}
    n_img = 0
    fails = []
    placeholders = []
    lines = ['# %s' % title, '']
    for kind, val, _pos, *rest in events:
        if kind == 'img':
            attr = rest[0] if rest else ''
            n_img += 1
            if val in img_map:
                lines.append('![%s](images/%s)' % (img_map[val], img_map[val]))
                lines.append('')
                continue
            try:
                real = '-'
                data, _ = _img_fetch(val)
                real = sniff(data)
                size = image_size(data)
                if is_placeholder(data):
                    placeholders.append(val)
                    raise PlaceholderImage('占位图 %r / %dB' % (size, len(data)))
                if real == 'webp' and webp2png:
                    fname = 'image_%02d.png' % n_img
                    tmp = os.path.join(img_dir, fname[:-4] + '.webp')
                    with open(tmp, 'wb') as f:
                        f.write(data)
                    if not sips_to_png(tmp, os.path.join(img_dir, fname)):
                        fname = 'image_%02d.webp' % n_img
                        os.replace(tmp, os.path.join(img_dir, fname))
                    else:
                        os.remove(tmp)
                else:
                    fname = 'image_%02d.%s' % (n_img, img_ext_for(val, data))
                    with open(os.path.join(img_dir, fname), 'wb') as f:
                        f.write(data)
                img_map[val] = fname
                lines.append('![%s](images/%s)' % (fname, fname))
                lines.append('')
                log('  img OK sourceAttr=%s urlType=%s realType=%s bytes=%d size=%r -> %s'
                    % (attr or '-', url_kind(val), real, len(data), size, fname))
            except Exception as e:
                placeholder = isinstance(e, PlaceholderImage)
                if not placeholder:
                    fails.append(val)
                lines.append('![图片](%s)' % failure_ref(val, n_img))
                lines.append('')
                log('  img %s sourceAttr=%s urlType=%s realType=%s url=%s -> %r'
                    % ('PLACEHOLDER' if placeholder else 'FAIL', attr or '-',
                       url_kind(val), real, safe_url(val), e))
        else:
            lines.append(val)
            lines.append('')
    return {'lines': lines, 'images': n_img, 'fails': fails, 'placeholders': placeholders}


def main():
    args = [a for a in sys.argv[1:] if a != '--dry']
    dry = '--dry' in sys.argv
    if not args or not args[0].startswith(('http://', 'https://')):
        log('用法: python3 convert_toutiao.py <URL> [输出包目录] [--dry]')
        sys.exit(2)
    url = args[0]
    if len(args) > 1 and not args[1].startswith('http'):
        pkg_dir = os.path.abspath(args[1])
    else:
        ws = _common.workspace_root()
        base = os.path.join(ws, 'staging', 'converted', '网页')
        ts = datetime.datetime.now(tz=CST).strftime('%Y%m%d_%H%M%S')
        pkg_dir = os.path.join(base, '文章_%s_%d' % (ts, os.getpid()))
    webp2png = bool(_common.convert_defaults().get('webp_to_png', True))

    text, final, raw = get_page(url)
    if text is None:
        log('CONVERT_URL_FAIL 头条反爬壳页（动态 _$jsvmprt），静态获取不可行；'
            '请用浏览器打开原文或稍后重试: %s' % url)
        sys.exit(2)

    m_title = re.search(r'<meta[^>]+property=["\']og:title["\'][^>]+content=["\']([^"\']+)', text, re.I)
    if not m_title:
        m_title = re.search(r'<meta[^>]+content=["\']([^"\']+)["\'][^>]+property=["\']og:title["\']', text, re.I)
    m_t = re.search(r'<title[^>]*>([^<]+)</title>', text, re.I)
    title = htmlmod.unescape(m_title.group(1)).strip() if m_title else (
        htmlmod.unescape(m_t.group(1)).strip() if m_t else '头条文章')
    title = re.sub(r'[_-]\s*(今日头条|头条)$', '', title).strip()
    m_pub = re.search(r'<meta[^>]+property=["\']article:published_time["\'][^>]+content=["\']([^"\']+)', text, re.I)
    published = m_pub.group(1)[:10] if m_pub else ''

    if dry:
        body = clean_body(text)
        evs = collect_events(body)
        log('[dry] title=%r final=%s 正文事件=%d（p/h=%d, img=%d）published=%s'
            % (title, final, len(evs), sum(1 for e in evs if e[0] != 'img'),
               sum(1 for e in evs if e[0] == 'img'), published))
        return 0

    os.makedirs(pkg_dir, exist_ok=True)
    with open(os.path.join(pkg_dir, 'source_page.html'), 'wb') as f:
        f.write(raw)

    body = clean_body(text)
    events = collect_events(body)
    if not events:
        log('CONVERT_URL_FAIL 页面无正文事件（结构变化？）：%s' % final)
        sys.exit(2)
    rendered = render_body(events, os.path.join(pkg_dir, 'images'), webp2png, title)
    lines = rendered['lines']
    n_img = rendered['images']
    fails = rendered['fails']
    placeholders = rendered['placeholders']

    md_path = os.path.join(pkg_dir, title.replace('/', '_') + '.md')
    with open(md_path, 'w', encoding='utf-8') as f:
        f.write('\n'.join(lines).rstrip() + '\n')
    with open(os.path.join(pkg_dir, 'metadata.json'), 'w', encoding='utf-8') as f:
        json.dump({'title': title, 'url': url, 'final_url': final,
                   'platform': '网页', 'published': published}, f, ensure_ascii=False, indent=2)
    log('CONVERT_URL_OK %s' % pkg_dir)
    log('  title=%r 图=%d 失败=%d 占位=%d source=%s published=%s'
        % (title, n_img, len(fails), len(placeholders), final, published))
    if fails:
        log('  WARNING 图片下载失败 %d 张（保留原 URL，Verify 将拦截）: %s'
            % (len(fails), [safe_url(u) for u in fails[:3]]))
    if placeholders:
        log('  WARNING 占位图被拒 %d 张（未写盘，Verify 将拦截）: %s'
            % (len(placeholders), [safe_url(u) for u in placeholders[:3]]))
    return 0


def _img_fetch(u, timeout=40):
    req = urllib.request.Request(u, headers={
        'User-Agent': UA_MOBILE, 'Referer': 'https://m.toutiao.com/'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read(), r.geturl()


if __name__ == '__main__':
    # 单篇转换墙钟上限（设置页「单篇转换超时」）：见 _common.run_guarded
    sys.exit(_common.run_guarded(main))
