# -*- coding: utf-8 -*-
"""正式存储根目录解析（Workspace V2）回归。

背景（2026-09-22）：目录名由 `01_文章分享` 更名为 `80_WebArticle收藏池`，
而旧解析器把目录名硬编码为 `re.search(r'/(\\d+_文章分享)', text)` —— 改名后
`top_dir` 解析为空，`rule_update.validate()` 报「规范中未识别正式存储目录」，
`rule_update.py update` 整条闭环不可用。

新策略（`rule_parser.parse_storage_root`）：读规范「正式存储位置」章节中**显式声明**的
存储根（锚点「正式存储根目录 / 存储根目录 / 正式存储目录」后紧邻代码块的首个单段目录名），
旧格式 `NN_文章分享` 仅作 legacy 兼容输入。

本文件守护的六件事（对应任务验收清单）：
  1. `80_WebArticle收藏池` → PASS（declared）
  2. `01_文章分享` → legacy 兼容 PASS
  3. 文档其它章节的编号目录（10_Insurance / 20_心理学学习 / 98_obsManage / 99_obsConfig）
     **不得**被误识别为存储根
  4. 缺失正式存储定义 → FAIL（返回 error）
  5. 多个互相冲突的定义 → FAIL（明确冲突）
  6. 目录名可换：把声明改成第三个名字，解析结果随之改变（解析器不绑定具体名称）
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from _harness import REPO  # noqa: E402

sys.path.insert(0, str(REPO / 'pipeline' / 'scripts'))
import rule_parser  # noqa: E402


def spec(storage_block):
    """造一份最小规范：只有「正式存储位置」章节是可变量的。"""
    return (
        '# WebArticle 同步配置规范\n\n'
        '# 3. 正式存储位置\n\n'
        + storage_block +
        '\n\n# 6. 文件命名\n\n默认使用文章标题作为文件名，最大长度 120 字符。\n'
        '\n# 7. 单篇资料组织方式\n\n<name>.md + assets/ + source_page.html 原子资产包。\n'
    )


BLOCK_DECLARED_V2 = (
    'WebArticle 的正式存储根目录：\n\n'
    '```text\n/80_WebArticle收藏池/\n```\n\n'
    '## 3.2 存储目录\n\n正式目录按年份/月份组织：\n\n'
    '```text\n/80_WebArticle收藏池/<年份>/<月份>\n```\n'
)

BLOCK_DECLARED_LEGACY = (
    'WebArticle 的正式存储根目录：\n\n'
    '```text\n/01_文章分享/\n```\n'
)

BLOCK_LEGACY_ONLY = (
    '规范里没有锚点句，只有旧格式路径：\n\n'
    '```text\n/01_文章分享/\n```\n'
)

BLOCK_OTHER_NUMBERED = (
    '本规范与其它目录无关，例如：\n\n'
    '```text\n/10_Insurance/\n/20_心理学学习/\n/98_obsManage/\n/99_obsConfig/\n```\n'
)

BLOCK_MISSING = '本节未声明正式存储根目录。\n'

BLOCK_CONFLICT = (
    'WebArticle 的正式存储根目录：\n\n'
    '```text\n/80_WebArticle收藏池/\n```\n\n'
    '旧版正式存储目录：\n\n'
    '```text\n/01_文章分享/\n```\n'
)

BLOCK_PLACEHOLDER_ONLY = (
    'WebArticle 的正式存储根目录：\n\n'
    '```text\n/{top}/{YYYY}/{MM}/{name}\n```\n'
)


class ParseStorageRootTest(unittest.TestCase):

    def test_declared_v2_pool(self):
        got = rule_parser.parse_storage_root(spec(BLOCK_DECLARED_V2))
        self.assertEqual(got, ('80_WebArticle收藏池', 'declared', ''))

    def test_declared_legacy_name_is_accepted(self):
        """旧名仍可解析（规范显式声明即为准），但来源标记为 declared。"""
        got = rule_parser.parse_storage_root(spec(BLOCK_DECLARED_LEGACY))
        self.assertEqual(got, ('01_文章分享', 'declared', ''))

    def test_legacy_only_without_anchor(self):
        """没有锚点句、只有 NN_文章分享 时按 legacy 兼容识别。"""
        top, source, err = rule_parser.parse_storage_root(spec(BLOCK_LEGACY_ONLY))
        self.assertEqual(top, '01_文章分享')
        self.assertEqual(source, 'legacy')
        self.assertEqual(err, '')

    def test_other_numbered_dirs_are_not_misidentified(self):
        """文档其它章节的编号目录不得被当作存储根（这是旧正则之外的硬要求）。"""
        top, source, err = rule_parser.parse_storage_root(spec(BLOCK_OTHER_NUMBERED))
        self.assertEqual(top, '')
        self.assertEqual(source, '')
        self.assertTrue(err, '应给出「未声明」错误')

    def test_missing_declaration_fails(self):
        top, source, err = rule_parser.parse_storage_root(spec(BLOCK_MISSING))
        self.assertEqual(top, '')
        self.assertEqual(source, '')
        self.assertIn('未声明正式存储根目录', err)

    def test_multiple_conflicting_declarations_fail(self):
        top, source, err = rule_parser.parse_storage_root(spec(BLOCK_CONFLICT))
        self.assertEqual(top, '')
        self.assertIn('冲突', err)
        self.assertIn('80_WebArticle收藏池', err)
        self.assertIn('01_文章分享', err)

    def test_placeholder_pattern_is_not_a_storage_root(self):
        top, _source, err = rule_parser.parse_storage_root(spec(BLOCK_PLACEHOLDER_ONLY))
        self.assertEqual(top, '')
        self.assertTrue(err)

    def test_storage_root_is_not_bound_to_a_specific_name(self):
        """第三次改名也应生效：解析器只认「声明」，不认词表。"""
        block = BLOCK_DECLARED_V2.replace('80_WebArticle收藏池', '70_WhateverPool')
        self.assertEqual(rule_parser.parse_storage_root(spec(block))[0], '70_WhateverPool')

    def test_noise_sections_cannot_override_declaration(self):
        """其它章节出现旧名，也不影响已声明的新名。"""
        text = spec(BLOCK_DECLARED_V2) + (
            '\n# 12. Inbox 与正式资料\n\n历史上曾放在 /01_文章分享/ 与 01_Knowledge/** 下。\n'
        )
        self.assertEqual(rule_parser.parse_storage_root(text)[0], '80_WebArticle收藏池')


class WarehouseSpecEndToEndTest(unittest.TestCase):
    """用**真实**的两份规则文件跑一遍：当前 rule_src 必须解析出新池名。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='wobs-rule-')
        self.addCleanup(lambda: __import__('shutil').rmtree(self.tmp, ignore_errors=True))
        self.rules = Path(self.tmp) / 'rules'
        (self.rules / 'Templates').mkdir(parents=True)
        src = REPO / 'pipeline' / 'rule_src'
        (self.rules / 'Templates' / 'WebArticle.md').write_text(
            (src / 'WebArticle.md').read_text(encoding='utf-8'), encoding='utf-8')
        (self.rules / 'webArticle同步配置规范.md').write_text(
            (src / 'webArticle同步配置规范.md').read_text(encoding='utf-8'), encoding='utf-8')
        self._old = os.environ.get('OBS_RULES_DIR')
        os.environ['OBS_RULES_DIR'] = str(self.rules)
        self.addCleanup(self._restore)

    def _restore(self):
        if self._old is None:
            os.environ.pop('OBS_RULES_DIR', None)
        else:
            os.environ['OBS_RULES_DIR'] = self._old

    def test_real_rule_src_declares_v2_pool(self):
        rules = rule_parser.parse_all()
        st = rules['business']['storage']
        self.assertEqual(st['top_dir'], '80_WebArticle收藏池')
        self.assertEqual(st['top_dir_source'], 'declared')
        self.assertEqual(st['top_dir_error'], '')
        self.assertNotIn('01_文章分享', json.dumps(rules, ensure_ascii=False)
                         .replace('旧名 `01_文章分享`', ''))


if __name__ == '__main__':
    unittest.main()
