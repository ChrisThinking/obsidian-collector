/**
 * dsh-obsidian-collector —— Client 半边（设置页「Obsidian Collector」）
 * ============================================================================
 * 只编辑 **DSH Plugin Settings**（"Collector 怎么运行"）：
 *
 *   · 定位字段：Vault Root、Obsidian Config Root
 *   · runtime：Runtime Workspace、收藏会话 cwd、媒体收件目录、账本
 *   · 采集流水线：markitdown / python / bs4 / 超时 / 媒体上限
 *   · 执行机制：同名冲突策略
 *
 * **刻意不做**：不编辑、不展示内容规则（正式存储根 / 目录层级 / 命名 / frontmatter /
 * 附件）。它们唯一来自 Obsidian 规则源 `<obsConfigRoot>`（默认 `<vaultRoot>/99_obsConfig`），
 * 本页只显示该目录路径，供用户跳转查看。
 *
 * 通信完全走设置域现成通道（与其它 DSH 客户端插件同构）：
 *   读：`ctx.remote.settings.describe()` → RemoteResult 信封
 *   写：`ctx.remote.settings.mutate(NS, ops, revision)`
 * 返回体按 `window.__ModuleLoader__.load({id, factory})` 形态注册。
 */
window.__ModuleLoader__.load({
  id: 'dsh-obsidian-collector',
  factory: (require) => {
    const React = require('react');
    const e = React.createElement;
    const { useState, useEffect, useMemo } = React;

    const NS = 'obsidian-collector';

    const css = {
      card: { display: 'flex', flexDirection: 'column', gap: '10px' },
      title: { fontSize: '13px', fontWeight: 600, margin: '6px 0 0' },
      field: { display: 'grid', gridTemplateColumns: '210px 1fr', gap: '8px', alignItems: 'center' },
      label: { fontSize: '12px', fontWeight: 500, opacity: 0.86 },
      desc: { fontSize: '11px', opacity: 0.62, gridColumn: '2', marginTop: '-4px' },
      input: {
        width: '100%', boxSizing: 'border-box', padding: '5px 8px', fontSize: '12px',
        border: '1px solid rgba(128,128,128,0.35)', borderRadius: '5px',
        background: 'transparent', color: 'inherit',
      },
      row: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' },
      button: {
        padding: '5px 12px', fontSize: '12px', borderRadius: '5px', cursor: 'pointer',
        border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit',
      },
      primary: { background: '#3b6ef5', borderColor: '#3b6ef5', color: '#fff' },
      hint: { fontSize: '11px', opacity: 0.62, margin: '4px 0 0', lineHeight: 1.6 },
      code: { fontSize: '11px', padding: '1px 4px', background: 'rgba(128,128,128,0.16)', borderRadius: '3px' },
      ok: { fontSize: '11px', color: '#2f9e44' },
      err: { fontSize: '11px', color: '#e03131' },
    };

    /** 读取信封 → 取本 namespace 行（对抗 RemoteResult 包装差异）。 */
    function pickNamespace(response, ns) {
      if (response && typeof response === 'object' && 'ok' in response) {
        if (response.ok !== true) {
          const message = response.error && response.error.message;
          throw new Error(message || 'settings remote 返回失败');
        }
      }
      const answer = (response && typeof response === 'object' && 'ok' in response) ? response.value : response;
      const list = answer && Array.isArray(answer.namespaces) ? answer.namespaces : [];
      return {
        entry: list.find((row) => row && row.ns === ns),
        writable: !!(answer && answer.writable),
        count: list.length,
      };
    }

    /** 极简设置控制器：订阅一次，值变化时更新一个普通对象。 */
    function makeController(ctx) {
      const listeners = new Set();
      let state = { status: 'loading', value: {}, revision: undefined, writable: false, error: null };
      const emit = () => { for (const fn of listeners) { try { fn(); } catch { /* noop */ } } };
      const commit = (next) => {
        const changed = next.status !== state.status || next.value !== state.value
          || next.revision !== state.revision || next.writable !== state.writable || next.error !== state.error;
        if (!changed) return;
        state = next; emit();
      };
      const refresh = () => {
        const remote = ctx && ctx.remote && ctx.remote.settings;
        if (!remote || typeof remote.describe !== 'function') {
          commit({ ...state, status: 'unavailable', error: 'ctx.remote.settings 不可用' });
          return;
        }
        Promise.resolve().then(() => remote.describe()).then((response) => {
          const { entry, writable, count } = pickNamespace(response, NS);
          if (entry === undefined) {
            commit({
              status: 'unavailable', value: {}, revision: undefined, writable,
              error: `宿主未注册设置命名空间 ${NS}（收到 ${count} 个 namespace）`,
            });
            return;
          }
          commit({
            status: 'ready', value: entry.value || {}, revision: entry.revision,
            writable, error: null,
          });
        }).catch((error) => {
          commit({ ...state, status: state.status === 'ready' ? 'ready' : 'error', error: String((error && error.message) || error) });
        });
      };
      refresh();
      try { if (ctx.remote && typeof ctx.remote.$on === 'function') ctx.remote.$on('settings/document-updated', refresh); } catch { /* noop */ }
      try { if (typeof ctx.on === 'function') ctx.on('connection/reset', refresh); } catch { /* noop */ }
      return {
        subscribe(listener) { listeners.add(listener); refresh(); return () => listeners.delete(listener); },
        read() { return state; },
      };
    }

    function useController(controller) {
      const [state, setState] = useState(() => controller.read());
      useEffect(() => controller.subscribe(() => setState(controller.read())), [controller]);
      return state;
    }

    // ── 小组件 ──────────────────────────────────────────────────────────────

    function Field({ label, desc, children }) {
      return e('div', { style: css.field },
        e('div', { style: css.label }, label),
        children,
        desc ? e('div', { style: css.desc }, desc) : null);
    }

    function TextInput({ value, placeholder, onChange }) {
      return e('input', {
        style: css.input, type: 'text', value: value === undefined || value === null ? '' : String(value),
        placeholder: placeholder || '', onChange: (ev) => onChange(ev.target.value),
      });
    }

    function NumberInput({ value, onChange }) {
      return e('input', {
        style: css.input, type: 'number', value: value === undefined || value === null ? '' : String(value),
        onChange: (ev) => {
          const text = ev.target.value;
          onChange(text === '' ? undefined : Number(text));
        },
      });
    }

    function Checkbox({ checked, onChange }) {
      return e('input', { type: 'checkbox', checked: !!checked, onChange: (ev) => onChange(ev.target.checked) });
    }

    // ── 设置节 ──────────────────────────────────────────────────────────────

    function CollectorSection(props) {
      const state = useController(props.collectorController);
      const [draft, setDraft] = useState({});
      const [busy, setBusy] = useState(false);
      const [message, setMessage] = useState(null);

      const value = state.value || {};
      const pipeline = value.pipeline || {};
      const get = (path) => {
        if (Object.prototype.hasOwnProperty.call(draft, path)) return draft[path];
        const parts = path.split('.');
        let cur = value;
        for (const part of parts) {
          if (cur === undefined || cur === null) return undefined;
          cur = cur[part];
        }
        return cur;
      };
      const patch = (path, v) => setDraft((prev) => ({ ...prev, [path]: v }));
      const dirty = Object.keys(draft).length > 0;

      const save = async () => {
        if (!state.writable) { setMessage({ kind: 'err', text: '设置当前不可写' }); return; }
        const ops = Object.entries(draft).map(([path, v]) => ({ op: 'set', path: path.split('.'), value: v }));
        if (ops.length === 0) return;
        setBusy(true); setMessage(null);
        try {
          const remote = props.ctx.remote.settings;
          const response = await remote.mutate(NS, ops, state.revision);
          if (response && typeof response === 'object' && 'ok' in response && response.ok !== true) {
            throw new Error((response.error && response.error.message) || '写入失败');
          }
          setDraft({});
          setMessage({ kind: 'ok', text: '已保存。插件会按新配置重新装配运行配置（规则源不可用时保留上一份）。' });
        } catch (error) {
          setMessage({ kind: 'err', text: `保存失败：${String((error && error.message) || error)}` });
        } finally {
          setBusy(false);
        }
      };

      if (state.status === 'unavailable') {
        return e('div', { style: css.card },
          e('div', { style: css.err }, state.error || '设置不可用'),
          e('div', { style: css.hint }, '请确认插件已加载且未与其它同名 namespace 冲突。'));
      }

      const vaultRoot = String(get('vaultRoot') || '');
      const obsConfigRoot = String(get('obsConfigRoot') || '');
      const effectiveConfigRoot = obsConfigRoot || (vaultRoot ? `${vaultRoot}/99_obsConfig` : '（未配置 vaultRoot）');

      return e('div', { style: css.card },
        e('div', { style: css.title }, '定位'),
        e(Field, { label: 'Obsidian Vault 根目录', desc: '定位字段：笔记写入的库根。' },
          e(TextInput, { value: get('vaultRoot'), placeholder: '/Volumes/…/01_workspace', onChange: (v) => patch('vaultRoot', v) })),
        e(Field, { label: 'Obsidian 配置源目录', desc: '定位字段：内容规则的事实源（99_obsConfig）。留空 = <Vault 根>/99_obsConfig。' },
          e(TextInput, { value: get('obsConfigRoot'), placeholder: '留空 = <Vault 根>/99_obsConfig', onChange: (v) => patch('obsConfigRoot', v) })),
        e('div', { style: css.hint },
          '生效中的内容规则来源：', e('code', { style: css.code }, effectiveConfigRoot),
          ' —— 正式存储根 / 目录层级 / 命名 / frontmatter / 附件规则都在那里定义，本页不复制、不编辑。'),

        e('div', { style: css.title }, '运行工作区'),
        e(Field, { label: 'Runtime Workspace', desc: '采集脚本、staging、logs 的落点。留空 = ${DSH_HOME}/runtimes/obsidian-collector。' },
          e(TextInput, { value: get('workspaceRoot'), placeholder: '（默认 runtime 工作区）', onChange: (v) => patch('workspaceRoot', v) })),
        e(Field, { label: '收藏会话 cwd', desc: '收藏 Agent 的工作目录；留空 = 同 Runtime Workspace。' },
          e(TextInput, { value: get('collectorCwd'), onChange: (v) => patch('collectorCwd', v) })),
        e(Field, { label: '媒体收件目录', desc: 'IM/消息渠道发来的图片与文件落盘位置。占位符 {top}（取自规则源）/ {vault} / {workspace}；留空 = {top}/attachments。' },
          e(TextInput, { value: get('inboxDir'), placeholder: '{top}/attachments', onChange: (v) => patch('inboxDir', v) })),
        e(Field, { label: '去重账本文件', desc: '留空 = <Runtime Workspace>/logs/state/processed-urls.jsonl。' },
          e(TextInput, { value: get('ledgerFile'), onChange: (v) => patch('ledgerFile', v) })),

        e('div', { style: css.title }, '采集流水线'),
        e(Field, { label: 'markitdown CLI 路径', desc: '通用网页转换器依赖；留空从 PATH 查找。' },
          e(TextInput, { value: get('pipeline.markitdownCli'), placeholder: '/Users/…/.local/bin/markitdown', onChange: (v) => patch('pipeline.markitdownCli', v) })),
        e(Field, { label: 'Python 解释器', desc: '留空使用 python3。' },
          e(TextInput, { value: get('pipeline.pythonBin'), placeholder: 'python3', onChange: (v) => patch('pipeline.pythonBin', v) })),
        e(Field, { label: 'bs4 安装目录', desc: '微信图文转换器所需的 beautifulsoup4 目录；留空 = 插件数据目录下 pylibs。' },
          e(TextInput, { value: get('pipeline.bs4Dir'), onChange: (v) => patch('pipeline.bs4Dir', v) })),
        e(Field, { label: '单篇转换超时（秒）', desc: '由转换脚本入口的墙钟兜底执行。' },
          e(NumberInput, { value: get('pipeline.convertTimeoutSec'), onChange: (v) => patch('pipeline.convertTimeoutSec', v) })),
        e(Field, { label: '整链处理超时（秒）', desc: '收藏会话的回合上限。' },
          e(NumberInput, { value: get('pipeline.pipelineTimeoutSec'), onChange: (v) => patch('pipeline.pipelineTimeoutSec', v) })),
        e(Field, { label: '媒体大小上限（MB）' },
          e(NumberInput, { value: get('pipeline.mediaMaxMb'), onChange: (v) => patch('pipeline.mediaMaxMb', v) })),

        e('div', { style: css.title }, '执行机制'),
        e(Field, { label: '同名冲突自动加 -2/-3', desc: '关闭后遇到同名直接失败并保留整包（不是内容规则，是 DSH 冲突处理机制）。' },
          e(Checkbox, { checked: get('conflictSuffix') !== false, onChange: (v) => patch('conflictSuffix', v) })),

        e('div', { style: css.row },
          e('button', { style: { ...css.button, ...css.primary }, disabled: !dirty || busy || !state.writable, onClick: () => { void save(); } },
            busy ? '保存中…' : '保存 DSH 运行配置'),
          e('button', { style: css.button, disabled: !dirty || busy, onClick: () => { setDraft({}); setMessage(null); } }, '放弃修改'),
          message ? e('span', { style: message.kind === 'ok' ? css.ok : css.err }, message.text) : null,
          state.error ? e('span', { style: css.err }, `读取异常：${state.error}`) : null),

        e('p', { style: css.hint },
          'namespace：', e('code', { style: css.code }, NS),
          '  ·  插件数据目录：', e('code', { style: css.code }, '${DSH_HOME}/obsidian-collector/'),
          '  ·  运行投影：', e('code', { style: css.code }, '<工作区>/config/obsidian.json'),
          '（派生，可删除重建）',
        ),
      );
    }

    // ── 插件体 ──────────────────────────────────────────────────────────────

    // 0.1.7：客户端 `settingsScope` 服务已移除（设置表单改由 settings 插件按条目
    // 自动编排）。本页自己走 `remote.settings.describe/mutate`，因此只需 slots + remote。
    const inject = ['slots', 'remote', 'remote.settings'];

    function apply(ctx) {
      const controller = makeController(ctx);
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'obsidian-collector',
        order: 40,
        label: () => 'Obsidian Collector',
        inject: () => ({ ctx, collectorController: controller }),
      }, CollectorSection));
    }

    // 测试接缝：纯函数挂到 globalThis，供 Node 单测断言（不参与运行时逻辑）。
    try {
      globalThis.__obsidianCollectorInternals = { pickNamespace, NS };
    } catch { /* 无 globalThis 的环境跳过 */ }

    return { apply, inject };
  },
});
