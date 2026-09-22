# -*- coding: utf-8 -*-
"""头条图片采集回归：URL 选择（P0）/ 占位图防线（P1）/ 正文范围（P2）。

复现的三个问题（见 `Toutiao-Collect-Missing-Images-Diagnosis.md`）：
  1. 取地址写成一个 `(?:data-src|data-original|src)=…` 的单次 `re.search`，
     而 `re.search` 取**最左**匹配：头条懒加载把 `src='data:…占位'` 写在
     `data-src='https://…real'` 之前，于是永远取到 base64 占位符，真实正文图
     从未被请求；
  2. 取到的 1×1 占位 GIF 被当作正常图片写进 assets（`urlopen` 原生支持 data: URI），
     verify 只看到「本地图存在、无外链」→ 假 PASS → ledger 记 done；
  3. 图片扫描范围是整页，app logo / app 名 / 底部 logo / 用户头像被当正文图入库。

这里守四件事：
  * 属性优先级与**书写位置无关**（data-src > data-original > src，单双引号都认）；
  * 1×1 / 极小尺寸按真实格式解析宽高后判为占位图；正常图片不得被误判；
  * 正文范围只认 `<article>` 容器 / `syl-page-img` 标记，装饰图不得进正文；
  * 两份**已入库**的真实 `source_page.html` 只读回归（正文图 1 / 3 张，占位 0）。
"""
import base64
import glob
import json
import os
import re
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from _harness import REPO  # noqa: E402

CONVERT_DIR = REPO / 'pipeline' / 'scripts' / 'convert'
sys.path.insert(0, str(CONVERT_DIR))
import convert_toutiao as ct  # noqa: E402

# 真实故障样本：42B / GIF89a / 1×1（诊断报告里的 base64 占位符）
LAZY_GIF_URI = ('data:image/gif;base64,'
                'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7')
LAZY_GIF_BYTES = base64.b64decode(LAZY_GIF_URI.split(',', 1)[1])

REAL_JPEG = 'https://p3-sign.toutiaoimg.com/tos-cn-i-axegupay5k/real.jpeg?x-signature=SECRET'
REAL_ORIGINAL = 'https://p9-sign.toutiaoimg.com/tos-cn-i-original/real.jpeg'


def png_bytes(w, h):
    """造一个能解析出宽高的 PNG 头（签名 + IHDR）。"""
    return (b'\x89PNG\r\n\x1a\n' + b'\x00\x00\x00\rIHDR'
            + w.to_bytes(4, 'big') + h.to_bytes(4, 'big') + b'\x08\x06\x00\x00\x00')


def jpeg_bytes(w, h):
    """造一个能解析出宽高的 JPEG（SOI + APP0 + SOF0）。"""
    app0 = b'\xff\xe0' + (16).to_bytes(2, 'big') + b'JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00'
    sof0 = (b'\xff\xc0' + (17).to_bytes(2, 'big') + b'\x08'
            + h.to_bytes(2, 'big') + w.to_bytes(2, 'big') + b'\x03' + b'\x00' * 9)
    return b'\xff\xd8' + app0 + sof0 + b'\xff\xd9'


def gif_bytes(w, h):
    return (b'GIF89a' + w.to_bytes(2, 'little') + h.to_bytes(2, 'little')
            + b'\x80\x00\x00' + b'\x00' * 4 + b'\xff\xff\xff' + b';')


class PickImgUrlTest(unittest.TestCase):
    """P0：data-src > data-original > src，且与属性位置无关。"""

    def test_1_src_placeholder_before_data_src(self):
        """§8.1 src=占位符在前、data-src=真实在后 → 必须选真实。"""
        tag = ("<img src='%s' img_width='640' class='syl-page-img' data-src='%s'>"
               % (LAZY_GIF_URI, REAL_JPEG))
        self.assertEqual(ct.pick_img_url(tag), REAL_JPEG)

    def test_2_data_src_before_src(self):
        """§8.2 data-src 在前 → 仍选 data-src（位置不影响结果）。"""
        tag = ("<img data-src='%s' class='syl-page-img' src='%s'>"
               % (REAL_JPEG, LAZY_GIF_URI))
        self.assertEqual(ct.pick_img_url(tag), REAL_JPEG)

    def test_3_data_original_wins_over_src(self):
        """§8.3 无 data-src 时选 data-original。"""
        tag = "<img src='%s' data-original='%s'>" % (LAZY_GIF_URI, REAL_ORIGINAL)
        self.assertEqual(ct.pick_img_url(tag), REAL_ORIGINAL)
        self.assertEqual(ct.pick_img_attr(tag)[0], 'data-original')

    def test_4_src_only_falls_back(self):
        """§8.4 只有 src → 正常回落到 src。"""
        tag = '<img class="syl-page-img" src="%s">' % REAL_JPEG
        self.assertEqual(ct.pick_img_url(tag), REAL_JPEG)
        self.assertEqual(ct.pick_img_attr(tag)[0], 'src')

    def test_5_quotes_and_attr_name_boundary(self):
        """单/双引号都认；且 `src` 不得误命中 `data-src` 的尾巴。"""
        self.assertEqual(ct.pick_img_url("<img src='%s'>" % REAL_JPEG), REAL_JPEG)
        self.assertEqual(ct.pick_img_url('<img src="%s">' % REAL_JPEG), REAL_JPEG)
        # 只有 data-src 时，src 分支不该把 data-src 的值当成 src 再取一次
        tag = "<img data-src='%s'>" % REAL_JPEG
        self.assertEqual(ct._attr_value(tag, 'src'), '')
        self.assertEqual(ct.pick_img_attr(tag), ('data-src', REAL_JPEG))

    def test_6_no_url_at_all(self):
        tag = '<img class="syl-page-img" alt="无地址">'
        self.assertEqual(ct.pick_img_url(tag), '')
        self.assertEqual(ct.pick_img_attr(tag), ('', ''))


class PlaceholderTest(unittest.TestCase):
    """P1：占位图判定。"""

    def test_1_real_failure_sample_is_placeholder(self):
        """§8.5 真实故障样本 42B / 1×1 GIF → 占位。"""
        self.assertEqual(len(LAZY_GIF_BYTES), 42, '样本必须就是那 42 字节')
        self.assertEqual(ct.image_size(LAZY_GIF_BYTES), (1, 1))
        self.assertTrue(ct.is_placeholder(LAZY_GIF_BYTES))

    def test_2_normal_images_are_not_placeholder(self):
        """§8.6 正常有效图片不得被误判。"""
        for name, data in (
            ('png 78x78', png_bytes(78, 78)),
            ('png 360x100', png_bytes(360, 100)),
            ('png 60x61', png_bytes(60, 61)),
            ('jpeg 300x300', jpeg_bytes(300, 300)),
            ('jpeg 640x1138', jpeg_bytes(640, 1138)),
            ('gif 200x150', gif_bytes(200, 150)),
            # 非图片（下载失败/HTML 错误页）：交给既有“下载失败”语义，不算占位
            ('bin', b'<html>404 not found</html>'),
            # 16B 合成 PNG（既有测试用的最小桩）：尺寸解析不出，不算占位
            ('stub png', b'\x89PNG\r\n\x1a\n' + b'\x00' * 8),
        ):
            with self.subTest(name):
                self.assertFalse(ct.is_placeholder(data))

    def test_3_edge_pixels(self):
        """任一边 ≤ 2px 判占位；3px 起不算。"""
        self.assertTrue(ct.is_placeholder(gif_bytes(1, 1)))
        self.assertTrue(ct.is_placeholder(gif_bytes(2, 10)))
        self.assertTrue(ct.is_placeholder(png_bytes(10, 2)))
        self.assertFalse(ct.is_placeholder(gif_bytes(3, 3)))
        self.assertFalse(ct.is_placeholder(png_bytes(3, 10)))

    def test_4_data_uri_is_not_blanket_placeholder(self):
        """合法内嵌大图（data: URI）不得因为 scheme 被判占位。"""
        big = base64.b64encode(png_bytes(800, 600)).decode('ascii')
        self.assertFalse(ct.is_placeholder(base64.b64decode(big)))


class BodyScopeTest(unittest.TestCase):
    """P2：正文范围（合成页严格镜像真实头条结构）。"""

    CHROME = (
        '<img src="https://lf-dw.toutiaostatic.com/obj/toutiao-duanwai/resources/app_logo.png" class="logo">'
        '<img src="https://lf-dw.toutiaostatic.com/obj/toutiao-duanwai/resources/app_name.png" class="app-name-image">'
        '<img src="https://lf-dw.toutiaostatic.com/obj/toutiao-duanwai/resources/bottom_logo.png" class="logo">'
        '<img src="https://sf3-cdn-tos.toutiaostatic.com/img/user-avatar/5cfd4977~300x300.image" class="avatar">'
    )

    def page(self, n_body):
        imgs = ''.join(
            "<p>正文段落 %d</p>"
            "<img src='%s' img_width='640' img_height='1138' class='syl-page-img syl-img-loading' "
            "data-src='https://p3-sign.toutiaoimg.com/tos-cn-i/body%d.jpeg?x-signature=SECRET'>"
            % (i, LAZY_GIF_URI, i)
            for i in range(1, n_body + 1))
        return ('<html><body>' + self.CHROME
                + "<article class='syl-article-base syl-page-article article syl-device-mobile'>"
                + imgs + '</article></body></html>')

    def events(self, n_body):
        return ct.collect_events(ct.clean_body(self.page(n_body)))

    def test_1_decorative_images_are_excluded(self):
        """§8.7 app logo / app 名 / 底部 logo / 用户头像 都不进正文图片。"""
        imgs = [e for e in self.events(2) if e[0] == 'img']
        urls = [e[1] for e in imgs]
        self.assertEqual(len(imgs), 2, '只有 2 张正文图')
        for marker in ('app_logo', 'app_name', 'bottom_logo', 'user-avatar'):
            self.assertFalse(any(marker in u for u in urls), '%s 不该进正文' % marker)

    def test_2_body_images_are_kept(self):
        """§8.8 syl-page-img 正文图正常进入，并带 data-src 属性名。"""
        imgs = [e for e in self.events(3) if e[0] == 'img']
        self.assertEqual([e[1] for e in imgs],
                         ['https://p3-sign.toutiaoimg.com/tos-cn-i/body%d.jpeg?x-signature=SECRET' % i
                          for i in (1, 2, 3)])
        self.assertTrue(all(e[3] == 'data-src' for e in imgs), '应命中 data-src')

    def test_3_order_matches_document(self):
        """图片与段落按文档顺序交错（位置是绝对偏移，未被容器打乱）。"""
        evs = self.events(2)
        kinds = [e[0] for e in evs]
        self.assertEqual(kinds.count('img'), 2)
        self.assertEqual(kinds.count('p'), 2)
        self.assertEqual(sorted(e[2] for e in evs), [e[2] for e in evs], '事件需按位置升序')

    def test_4_no_article_container_falls_back_to_marker(self):
        """容器缺失时按 syl-page-img 标记兜底，仍不引入装饰图。"""
        page = ('<html><body>' + self.CHROME
                + "<img src='%s' class='syl-page-img' data-src='%s'></body></html>"
                % (LAZY_GIF_URI, REAL_JPEG))
        imgs = [e for e in ct.collect_events(ct.clean_body(page)) if e[0] == 'img']
        self.assertEqual([e[1] for e in imgs], [REAL_JPEG])


class RenderPlaceholderTest(unittest.TestCase):
    """P1 落盘语义：占位图不写盘，且留下能被 verify 抓住的引用。"""

    def setUp(self):
        import tempfile
        self.tmp = tempfile.mkdtemp(prefix='wobs-toutiao-')
        self.addCleanup(lambda: __import__('shutil').rmtree(self.tmp, ignore_errors=True))
        self.img_dir = os.path.join(self.tmp, 'images')

    def test_placeholder_is_not_written_and_forces_checkable_ref(self):
        events = [('img', LAZY_GIF_URI, 0, 'src')]
        orig = ct._img_fetch
        ct._img_fetch = lambda u, timeout=40: (LAZY_GIF_BYTES, u)
        try:
            out = ct.render_body(events, self.img_dir, True, '标题')
        finally:
            ct._img_fetch = orig
        self.assertEqual(out['placeholders'], [LAZY_GIF_URI])
        self.assertEqual(out['fails'], [], '占位不算下载失败，单独计数')
        self.assertEqual(os.listdir(self.img_dir), [], '占位图绝不写盘')
        ref = re.search(r'!\[图片\]\(([^)]+)\)', '\n'.join(out['lines'])).group(1)
        self.assertFalse(ref.startswith('data:'),
                         '不能把 data: URI 原样写回（verify 只把它记成告警，会假 PASS）')
        self.assertTrue(ref.startswith('images/'), '应引一个不写盘的本地文件名')

    def test_http_failure_keeps_original_url(self):
        """既有语义不变：http(s) 下载失败保留原 URL（verify 以外链拦下）。"""
        url = 'https://p3-sign.toutiaoimg.com/broken.jpeg'
        events = [('img', url, 0, 'data-src')]
        orig = ct._img_fetch

        def boom(u, timeout=40):
            raise OSError('模拟下载失败')

        ct._img_fetch = boom
        try:
            out = ct.render_body(events, self.img_dir, True, '标题')
        finally:
            ct._img_fetch = orig
        self.assertEqual(out['fails'], [url])
        self.assertIn('![图片](%s)' % url, '\n'.join(out['lines']))

    def test_normal_image_is_written(self):
        events = [('img', REAL_JPEG, 0, 'data-src')]
        orig = ct._img_fetch
        ct._img_fetch = lambda u, timeout=40: (jpeg_bytes(640, 1138), u)
        try:
            out = ct.render_body(events, self.img_dir, True, '标题')
        finally:
            ct._img_fetch = orig
        self.assertEqual(out['fails'], [])
        self.assertEqual(out['placeholders'], [])
        self.assertEqual(os.listdir(self.img_dir), ['image_01.jpg'])


class RealPageRegressionTest(unittest.TestCase):
    """§9：两份**已入库**的真实头条 `source_page.html` 只读回归。

    夹具发现：环境变量 `TOUTIAO_FIXTURE_DIR`（或 `OBS_VAULT_ROOT`）指向的目录树里
    搜 `source_page.html`，用同级 `.md` 的 frontmatter `url:` 认头条页。
    找不到就 skip（插件仓库里不复制用户文章正文，避免随 `pipeline/**` 进分发包）。
    """

    # URL → 正文图张数（诊断报告实测）
    EXPECTED = {
        'https://m.toutiao.com/is/HRxZZoTRqdE/': 1,
        'https://m.toutiao.com/is/D0hoc_BZKfo/': 3,
    }

    @classmethod
    def _pages(cls):
        roots = [os.environ.get('TOUTIAO_FIXTURE_DIR'), os.environ.get('OBS_VAULT_ROOT')]
        found = {}
        for root in [r for r in roots if r and os.path.isdir(r)]:
            for html in glob.glob(os.path.join(root, '**', 'source_page.html'), recursive=True):
                md = glob.glob(os.path.join(os.path.dirname(html), '*.md'))
                if not md:
                    continue
                with open(md[0], encoding='utf-8', errors='replace') as f:
                    text = f.read(2000)
                m = re.search(r'^url:\s*"?([^"\n]+)"?', text, re.M)
                if m and 'toutiao.com' in m.group(1):
                    found[m.group(1)] = html
        return found

    @staticmethod
    def _read(path):
        with open(path, encoding='utf-8', errors='replace') as f:
            return f.read()

    def test_real_pages(self):
        pages = self._pages()
        if not pages:
            self.skipTest('未提供真实页面夹具：设 TOUTIAO_FIXTURE_DIR=<vault 或含 source_page.html 的目录> 后重跑')
        checked = 0
        for url, expected in self.EXPECTED.items():
            html = pages.get(url)
            if not html:
                continue
            checked += 1
            with self.subTest(url=url):
                body = ct.clean_body(self._read(html))
                imgs = [e for e in ct.collect_events(body) if e[0] == 'img']
                urls = [e[1] for e in imgs]
                self.assertEqual(len(imgs), expected, '正文图张数')
                self.assertTrue(all(e[3] == 'data-src' for e in imgs), '全部应命中 data-src')
                self.assertFalse(any(u.startswith('data:') for u in urls),
                                 '不得再选中 base64 占位符（修复前的症状）')
                for marker in ('app_logo', 'app_name', 'bottom_logo', 'user-avatar'):
                    self.assertFalse(any(marker in u for u in urls),
                                     '装饰图 %s 进了正文' % marker)
        if checked == 0:
            self.skipTest('未在夹具根下找到诊断报告中的两篇头条页面')


class PlaceholderEndToEndTest(unittest.TestCase):
    """整链保证：占位图必须让 verify 判 FAIL，**绝不能假 PASS**。

    用本地 HTTP 服务喂一个头条结构页面（无外网、不碰正式 Vault），跑真实链路
    `convert_toutiao.py → format_note.py → verify_note.py`：

      * 正文图 A：只有 `src=data:…占位`（没有 data-src）→ 必须被 P1 拒；
      * 正文图 B：`src=占位` + `data-src=真实` → 必须被 P0 选中并本地化；
      * 装饰图 logo：在 `<article>` 外 → 必须**从未被请求**。
    """

    def setUp(self):
        import http.server
        import threading

        self.hits = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):    # 静音
                pass

            def do_GET(self):
                outer.hits.append(self.path)
                if self.path.startswith('/article'):
                    body = outer.page(outer.port).encode('utf-8')
                    ctype = 'text/html; charset=utf-8'
                elif self.path.startswith('/real.jpg'):
                    body, ctype = jpeg_bytes(640, 1138), 'image/jpeg'
                elif self.path.startswith('/app_logo.png'):
                    body, ctype = png_bytes(78, 78), 'image/png'
                else:
                    self.send_error(404)
                    return
                self.send_response(200)
                self.send_header('Content-Type', ctype)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)

    @staticmethod
    def page(port):
        return (
            '<html><head><title>占位与装饰回归</title>'
            '<meta property="og:title" content="占位与装饰回归"></head><body>'
            '<img src="http://127.0.0.1:%d/app_logo.png" class="logo">'
            "<article class='syl-article-base syl-page-article article syl-device-mobile'>"
            '<p>正文一</p>'
            "<img src='%s' class='syl-page-img'>"                                   # A：只有占位符
            '<p>正文二</p>'
            "<img src='%s' class='syl-page-img' data-src='http://127.0.0.1:%d/real.jpg'>"  # B：可救
            '</article></body></html>' % (port, LAZY_GIF_URI, LAZY_GIF_URI, port))

    def test_placeholder_forces_verify_fail(self):
        from _harness import TempWorkspace
        ws = TempWorkspace()
        self.addCleanup(ws.cleanup)
        url = 'http://127.0.0.1:%d/article' % self.port
        pkg = str(ws.tmp / 'e2e' / 'pkg')

        r = ws.run_script('convert/convert_toutiao.py', url, pkg, timeout=120)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('占位=1', r.stdout, '占位图必须被计数（不是静默成功）')
        self.assertIn('sourceAttr=data-src', r.stdout, '可救的那张必须命中 data-src')

        self.assertFalse(any('app_logo' in h for h in self.hits),
                         '装饰图在 <article> 外，根本不该被请求：%s' % self.hits)
        self.assertTrue(os.path.isdir(os.path.join(pkg, 'images')))
        self.assertEqual(sorted(os.listdir(os.path.join(pkg, 'images'))), ['image_02.jpg'],
                         '只应落盘那张真实正文图；占位图不写盘')

        with open(glob.glob(os.path.join(pkg, '*.md'))[0], encoding='utf-8') as f:
            text = f.read()
        refs = re.findall(r'!\[[^\]]*\]\(([^)]+)\)', text)
        self.assertNotIn('data:', ' '.join(refs), 'data: URI 不得原样写回（会绕过 verify）')
        self.assertEqual(len(refs), 2, '两张正文图各留一个引用')

        out_base = str(ws.tmp / 'formatted')
        f = ws.run_script('format/format_note.py', pkg, '--out', out_base, timeout=120)
        self.assertEqual(f.returncode, 0, f.stdout + f.stderr)
        cands = [d for d in glob.glob(os.path.join(out_base, '**', '*'), recursive=True)
                 if os.path.isdir(d) and glob.glob(os.path.join(d, '*.md'))]
        self.assertTrue(cands, 'format 未产出成品包：%s' % f.stdout)
        out = sorted(cands, key=len)[-1]

        v = ws.run_script('verify/verify_note.py', out, timeout=60)
        self.assertIn('VERDICT FAIL', v.stdout, '占位图留下的缺盘引用必须让 verify FAIL')
        self.assertIn('本地图片引用缺失', v.stdout)


if __name__ == '__main__':
    unittest.main()
