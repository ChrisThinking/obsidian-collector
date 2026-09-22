# -*- coding: utf-8 -*-
"""`rule_update.py` 完整闭环回归（Workspace V2）。

守护「规则源 → 解析 → 校验 → 生成运行配置」这条链在目录改名后仍然闭环：

  1. V2 规范（`80_WebArticle收藏池`）→ `validate()` PASS → `update()` 生成
     `store.top_folder = 80_WebArticle收藏池`，且输出里**不含**旧名 `01_文章分享`；
  2. 生成过程**不改动** vault 根与其它无关配置（prev 里既有的键原样保留）；
  3. legacy 规范（显式声明 `01_文章分享`）仍为兼容输入：解析通过，产出即声明值；
  4. 缺失正式存储声明 → `update()` 以 2 退出、打印 `RULE_UPDATE_FAIL`、**不写任何产物**；
  5. 多义冲突 → 同样失败（不得随便挑一个）。

全部在临时目录 + `OBS_*` 环境变量下执行，**不触碰**仓库/工作区真实产物。
"""
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from _harness import REPO  # noqa: E402

sys.path.insert(0, str(REPO / 'pipeline' / 'scripts'))
sys.path.insert(0, str(REPO / 'pipeline' / 'scripts' / 'manage'))
import rule_parser  # noqa: E402
import rule_update  # noqa: E402

RULE_SRC = REPO / 'pipeline' / 'rule_src'

PREV_CONFIG = {
    'vault': {
        'kind': 'external',
        'vault_root': '/tmp/test-vault',
        'vault_test_root': 'tests/tmp_vault',
        'resolve_order': 'OBS_VAULT_ROOT > vault_root > vault_test_root',
    },
    'store': {
        'top_folder': '80_WebArticle收藏池',
        'folder_pattern': '{top}/{YYYY}/{MM}/{name}',
        'assets_dir': 'assets',
        'conflict_suffix': True,
        # 与规则源无关的既有键：必须原样保留
        'custom_marker': 'keep-me',
    },
    'frontmatter': {'schema': {'title': {'type': 'string', 'default': None, 'runtime': True}}},
    'unrelated_section': {'hello': 'world'},
}


class RuleUpdateClosedLoopTest(unittest.TestCase):

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='wobs-ruleupd-'))
        self.addCleanup(lambda: shutil.rmtree(self.tmp, ignore_errors=True))
        self.rules = self.tmp / 'rules'
        (self.rules / 'Templates').mkdir(parents=True)
        self.out_config = self.tmp / 'out' / 'obsidian.json'
        self.out_config.parent.mkdir(parents=True, exist_ok=True)
        self.out_template = self.tmp / 'out' / '文章模板.md'
        self.out_rules = self.tmp / 'out' / 'business-rules.json'
        self.out_stamp = self.tmp / 'out' / 'rule_stamp.json'
        self._env = {k: os.environ.get(k) for k in
                     ('OBS_RULES_DIR', 'OBS_OUT_CONFIG', 'OBS_OUT_TEMPLATE',
                      'OBS_RULES_JSON', 'OBS_STAMP_FILE')}
        self.addCleanup(self._restore_env)
        os.environ['OBS_RULES_DIR'] = str(self.rules)
        os.environ['OBS_OUT_CONFIG'] = str(self.out_config)
        os.environ['OBS_OUT_TEMPLATE'] = str(self.out_template)
        os.environ['OBS_RULES_JSON'] = str(self.out_rules)
        os.environ['OBS_STAMP_FILE'] = str(self.out_stamp)

    def _restore_env(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    # ── 工具 ────────────────────────────────────────────────────────────────
    def write_rules(self, spec_text, template_text=None):
        (self.rules / 'Templates' / 'WebArticle.md').write_text(
            (RULE_SRC / 'WebArticle.md').read_text(encoding='utf-8'), encoding='utf-8')
        (self.rules / 'webArticle同步配置规范.md').write_text(spec_text, encoding='utf-8')

    def copy_real_rules(self, storage_root_replacement=None):
        spec = (RULE_SRC / 'webArticle同步配置规范.md').read_text(encoding='utf-8')
        if storage_root_replacement:
            spec = spec.replace('80_WebArticle收藏池', storage_root_replacement)
        self.write_rules(spec)

    def run_update(self, emit_config=False):
        """跑一次 update；`emit_config=True` 才写运行投影（默认不写，见下）。"""
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = rule_update.update(emit_config=emit_config)
        return rc, buf.getvalue()

    def load_output(self):
        return json.loads(self.out_config.read_text(encoding='utf-8'))

    # ── 1. V2 闭环 ──────────────────────────────────────────────────────────
    def test_v2_spec_passes_and_generates_new_pool(self):
        self.copy_real_rules()
        self.out_config.write_text(json.dumps(PREV_CONFIG, ensure_ascii=False), encoding='utf-8')

        rules = rule_parser.parse_all()
        self.assertEqual(rule_update.validate(rules), [], 'V2 规范必须通过校验')

        rc, out = self.run_update(emit_config=True)
        self.assertEqual(rc, 0, out)
        self.assertIn('RULE_UPDATE_OK', out)

        cfg = self.load_output()
        self.assertEqual(cfg['store']['top_folder'], '80_WebArticle收藏池')
        self.assertNotIn('01_文章分享', json.dumps(cfg, ensure_ascii=False))

    def test_v2_update_preserves_vault_and_unrelated_config(self):
        self.copy_real_rules()
        self.out_config.write_text(json.dumps(PREV_CONFIG, ensure_ascii=False), encoding='utf-8')

        rc, _ = self.run_update(emit_config=True)
        self.assertEqual(rc, 0)
        cfg = self.load_output()
        self.assertEqual(cfg['vault']['vault_root'], '/tmp/test-vault')
        self.assertEqual(cfg['vault']['vault_test_root'], 'tests/tmp_vault')
        self.assertEqual(cfg['store']['custom_marker'], 'keep-me')
        self.assertEqual(cfg['unrelated_section'], {'hello': 'world'})
        self.assertTrue(cfg['store']['conflict_suffix'])

    # ── 2. legacy 兼容 ──────────────────────────────────────────────────────
    def test_legacy_declared_name_is_still_honoured(self):
        """显式声明旧名 → 兼容输入，产出即声明值（不再有硬编码默认）。"""
        self.copy_real_rules(storage_root_replacement='01_文章分享')
        self.out_config.write_text(json.dumps(PREV_CONFIG, ensure_ascii=False), encoding='utf-8')

        rules = rule_parser.parse_all()
        self.assertEqual(rules['business']['storage']['top_dir'], '01_文章分享')
        self.assertEqual(rule_update.validate(rules), [])

        rc, _ = self.run_update(emit_config=True)
        self.assertEqual(rc, 0)
        self.assertEqual(self.load_output()['store']['top_folder'], '01_文章分享')

    def test_default_update_does_not_write_runtime_projection(self):
        """唯一写入者纪律：默认 update 只产出规则派生结果，**不写** config/obsidian.json。

        运行投影由插件 materialize 装配；本命令若也写它，就会出现两个生产写入者
        （历史上正是这个双写入者导致"谁最后写谁生效"）。
        """
        self.copy_real_rules()
        # 预置一份"外部生成"的投影，模拟插件 materialize 的产物
        marker = '{"store": {"top_folder": "由 materialize 装配"}}'
        self.out_config.write_text(marker, encoding='utf-8')

        rc, out = self.run_update()          # 默认 emit_config=False
        self.assertEqual(rc, 0, out)
        self.assertIn('RULE_UPDATE_OK', out)
        self.assertEqual(self.out_config.read_text(encoding='utf-8'), marker,
                         '默认 update 不得改动运行投影')
        # 逃生门仍然存在，但必须显式要求
        rc2, out2 = self.run_update(emit_config=True)
        self.assertEqual(rc2, 0, out2)
        self.assertNotEqual(self.out_config.read_text(encoding='utf-8'), marker,
                            '--emit-config 时才写投影')

    def test_legacy_fallback_is_not_used_when_declaration_missing(self):
        """无声明且无旧格式 → 不得回落到任何硬编码名，必须失败。"""
        self.write_rules('# 规范\n\n# 3. 正式存储位置\n\n本节无声明。\n')
        rc, out = self.run_update()
        self.assertEqual(rc, 2)
        self.assertIn('RULE_UPDATE_FAIL', out)
        self.assertFalse(self.out_config.exists(), '失败时不得写出运行配置')

    # ── 3. 冲突 ────────────────────────────────────────────────────────────
    def test_conflicting_declarations_fail_loud(self):
        """同一「正式存储位置」章节内出现两个互相矛盾的存储根 → 必须冲突失败。"""
        spec = (RULE_SRC / 'webArticle同步配置规范.md').read_text(encoding='utf-8')
        # 在 §3 内部（3.1 之前）再插一个旧版声明
        marker = '## 3.1 正式目录'
        self.assertIn(marker, spec)
        spec = spec.replace(
            marker,
            '旧版正式存储目录：\n\n```text\n/01_文章分享/\n```\n\n' + marker,
            1)
        self.write_rules(spec)
        rules = rule_parser.parse_all()
        errs = rule_update.validate(rules)
        self.assertTrue(errs, '冲突声明必须让校验失败')
        self.assertIn('冲突', ' '.join(errs))

        rc, out = self.run_update()
        self.assertEqual(rc, 2)
        self.assertIn('RULE_UPDATE_FAIL', out)
        self.assertFalse(self.out_config.exists())

    def test_declaration_outside_storage_section_is_ignored(self):
        """章节之外的路径提及（历史说明/示例）不得造成误判冲突。"""
        spec = (RULE_SRC / 'webArticle同步配置规范.md').read_text(encoding='utf-8')
        spec += ('\n# 13. 历史说明\n\n旧版曾使用：\n\n```text\n/01_文章分享/\n```\n'
                 '\n正式存储根目录：\n\n```text\n/70_AnotherPool/\n```\n')
        self.write_rules(spec)
        rules = rule_parser.parse_all()
        self.assertEqual(rules['business']['storage']['top_dir'], '80_WebArticle收藏池')
        self.assertEqual(rule_update.validate(rules), [])


if __name__ == '__main__':
    unittest.main()
