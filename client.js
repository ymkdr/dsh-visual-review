window.__ModuleLoader__.load({
  id: '@local/dsh-visual-review',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const TOP = [
      ['settings', '查看分工、当前模型和配置教程'],
      ['status', '查看当前主模型、UI 模型、评审模型和预算'],
      ['tokens', '查看或设置每次委派的累计 Token 上限'],
      ['flow', '选择分工策略：smart / lead / self / split'],
      ['review', '设置独立视觉评审模型，或跟随实现模型'],
      ['vision', '检查某个模型是否声明 Image 输入'],
      ['ask', '每次调用外部模型前先建议并等待确认'],
      ['auto', '允许 DeepSeek 按任务自动调用外部模型'],
      ['manual', '只有手动 /ui 或 /visual-review 才调用'],
      ['light', '轻量预算：5 步 / 20k tokens / 8 分钟'],
      ['standard', '标准预算：12 步 / 60k tokens / 20 分钟'],
      ['deep', '深度预算：25 步 / 150k tokens / 40 分钟'],
      ['yes', '同意当前这次外部模型调用'],
      ['no', '跳过当前这次外部模型调用'],
    ];
    const FLOWS = [
      ['smart', '自动判断：让能看图的实现模型自检，缺图时交给评审模型'],
      ['lead', '主模型自己实现 UI，完成后交给评审模型看截图'],
      ['self', 'UI 实现专员自己实现并在支持图片时自行检查'],
      ['split', 'UI 实现与视觉评审固定分开，需要独立且可看图的评审模型'],
    ];

    /** Derive argument suggestions from the plain draft text after /ui. */
    function suggestionsFor(draft) {
      if (typeof draft !== 'string') return [];
      const m = /^\/ui[ \t]+([^\n]*)$/.exec(draft);
      if (!m) return [];
      const raw = m[1];
      const trimmed = raw.trim();
      if (!trimmed) return [];
      const words = trimmed.split(/\s+/);
      const first = words[0].toLowerCase();
      if (first === 'flow') {
        const tail = words.slice(1).join(' ').toLowerCase();
        if (FLOWS.some(([name]) => name === tail)) return [];
        return FLOWS.filter(([name]) => name.startsWith(tail)).map(([name, description]) => ({
          value: '/ui flow ' + name, description,
        }));
      }
      if (first === 'review') {
        const tail = words.slice(1).join(' ').toLowerCase();
        if (tail === 'inherit') return [];
        if (!tail || 'inherit'.startsWith(tail)) return [{
          value: '/ui review inherit', description: '评审模型跟随 UI 实现模型',
        }];
        return [];
      }
      if (first === 'tokens') {
        const tail = words.slice(1).join(' ').toLowerCase();
        if (tail === 'default') return [];
        if (!tail || 'default'.startsWith(tail)) return [{ value: '/ui tokens default', description: '恢复当前预算档位的默认 Token 上限' }];
        return [];
      }
      if (first === 'vision') return [];
      if (words.length > 1) return [];
      if (TOP.some(([name]) => name === first)) return [];
      return TOP.filter(([name]) => name.startsWith(first)).map(([name, description]) => ({
        value: ['flow', 'review', 'vision', 'tokens'].includes(name) ? '/ui ' + name + ' ' : '/ui ' + name,
        description,
      }));
    }

    function SuggestionList(props) {
      const input = props.useInput(s => s);
      const actions = props.inputActions;
      const [active, setActive] = React.useState(0);
      const [dismissedRev, setDismissedRev] = React.useState(-1);
      const items = suggestionsFor(input && input.draft);
      const visible = items.length > 0
        && input && input.phase !== 'adjudicating' && input.phase !== 'submitting' && input.phase !== 'sending'
        && dismissedRev !== input.draftRev;

      React.useEffect(() => { setActive(0); }, [input && input.draftRev]);
      function accept(value) {
        actions.setDraft(value);
        if (!value.endsWith(' ')) window.setTimeout(() => actions.submit(), 0);
      }
      React.useEffect(() => {
        if (!visible) return undefined;
        const onKey = (event) => {
          if (event.isComposing || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
          const target = event.target;
          if (target && !target.isContentEditable && target.tagName !== 'TEXTAREA' && target.tagName !== 'INPUT') return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault(); event.stopPropagation();
            setActive(current => (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
          } else if (event.key === 'Tab' && !event.shiftKey) {
            event.preventDefault(); event.stopPropagation();
            const option = items[Math.min(active, items.length - 1)];
            if (option) accept(option.value);
          } else if (event.key === 'Escape') {
            event.preventDefault(); event.stopPropagation();
            setDismissedRev(input.draftRev);
          }
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
      }, [visible, items, active, actions, input && input.draftRev]);

      if (!visible) return null;
      const current = Math.min(active, items.length - 1);
      return h('div', {
        role: 'listbox', 'aria-label': 'UI 子命令建议',
        style: {
          position: 'absolute', bottom: 'calc(100% + 4px)', left: 0, right: 0, zIndex: 100,
          boxSizing: 'border-box', width: '100%', maxWidth: 720, margin: '0 auto',
          maxHeight: 320, overflowY: 'auto', padding: 4, borderRadius: 10,
          border: '1px solid var(--dsw-alias-border, rgba(127,127,127,.28))',
          background: 'var(--dsw-alias-bg-elevated, Canvas)', color: 'inherit',
          boxShadow: '0 8px 24px rgba(0,0,0,.18)',
        },
      }, items.map((option, index) => h('button', {
        key: option.value, type: 'button', role: 'option', 'aria-selected': index === current,
        onMouseDown: event => event.preventDefault(), onMouseEnter: () => setActive(index),
        onClick: () => accept(option.value),
        style: {
          display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 14,
          boxSizing: 'border-box', width: '100%', padding: '6px 9px', border: 0, borderRadius: 6,
          background: index === current ? 'var(--dsw-alias-bg-hover, rgba(127,127,127,.16))' : 'transparent',
          color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer',
        },
      }, h('span', { style: { fontFamily: 'var(--dsw-font-mono, ui-monospace, monospace)', whiteSpace: 'nowrap' } }, option.value.trim()),
         h('span', { style: { opacity: .68, fontSize: '0.9em', textAlign: 'right' } }, option.description))),
        h('div', { 'aria-hidden': true, style: { padding: '5px 9px 3px', opacity: .55, fontSize: '0.85em' } },
          '↑↓ 选择 · Tab 或点击补全并执行 · 回车发送当前文字'));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
          name: 'conversation.input.overlay', id: 'ui-subcommand-suggestions', order: 2,
        }, SuggestionList));
      },
      __test: { suggestionsFor },
    };
  },
});
