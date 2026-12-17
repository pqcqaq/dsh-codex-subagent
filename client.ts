// @ts-nocheck
// Migrated from upstream dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
window.__ModuleLoader__.load({
  id: 'dsh-codex-subagent',
  factory(require) {
    const React = require('react')
    function Entry() {
      const [visible, show] = React.useState(false)
      React.useEffect(() => {
        const controller = new AbortController()
        // The route appears only after this instance wins startup ownership.
        let retry
        const probe = async attempt => {
          try {
            const response = await fetch('api/codex-subagent?asset=probe', { signal: controller.signal })
            if (response.ok) {
              show((await response.json()).enabled === true)
              return
            }
            if (![404, 503].includes(response.status)) return
          } catch { /* The host may still be starting. */ }
          if (!controller.signal.aborted && attempt < 3)
            retry = setTimeout(() => probe(attempt + 1), 300 * 2 ** attempt)
        }
        void probe(0)
        return () => {
          controller.abort()
          clearTimeout(retry)
        }
      }, [])
      if (!visible) return null
      const label = (document.documentElement.lang || navigator.language).startsWith('zh') ? '任务' : 'Tasks'
      return React.createElement(
        'a',
        {
          href: 'api/codex-subagent',
          target: '_blank',
          rel: 'noopener noreferrer',
          title: 'DSH Codex Subagent · ' + label,
          style: {
            color: 'inherit',
            fontSize: '13px',
            padding: '4px 6px',
            whiteSpace: 'nowrap',
            textDecoration: 'none',
          },
        },
        label,
      )
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        const name = 'conversation.input.right'
        ctx.slots.inject(name, () =>
          ctx.slots.register({ name, id: 'dsh-codex-subagent' }, () => React.createElement(Entry)),
        )
      },
    }
  },
})
