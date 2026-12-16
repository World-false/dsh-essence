// Browser half of the Slim bundle, loaded by DSH's client module registry.
window.__ModuleLoader__.load({
  id: 'dsh-slim',
  factory(require) {
    const React = require('react')
    const label = '正在压缩上一轮记忆，完成后自动继续'

    function apply(ctx) {
      function WaitNotice({ sessionId, useSession, useProjection }) {
        const running = useSession(session => session.running)
        const preset = useProjection('agentPreset')
        const latest = useProjection('turnOutline')?.at(-1)
        // DSH opens the turn before pre-step, then publishes its prompt when
        // pre-step returns. Confirm the actual wait with the host before showing it.
        const turn = running && preset === 'slim' && latest?.prompt === '' ? latest.turn : null
        const [visible, setVisible] = React.useState(null)
        React.useEffect(() => {
          setVisible(null)
          if (!sessionId || !turn || turn < 2) return
          const controller = new AbortController()
          const { signal } = controller
          let timer
          let checks = 0
          async function check() {
            try {
              const result = await ctx.connection.rpc.call('/dsh-slim', 'waiting', { sessionId, turn }, signal)
              if (signal.aborted) return
              const waiting = result.ok && result.value === true
              setVisible(waiting ? { sessionId, turn } : null)
              if (waiting || ++checks < 3) timer = setTimeout(check, 600)
            } catch {
              if (!signal.aborted) setVisible(null)
            }
          }
          timer = setTimeout(check, 350)
          return () => {
            controller.abort()
            clearTimeout(timer)
          }
        }, [sessionId, turn])
        if (visible?.sessionId !== sessionId || visible?.turn !== turn) return null
        return React.createElement('span', {
          role: 'status', title: label,
          style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, currentColor)', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' },
        }, label)
      }

      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock', id: 'slim-wait', order: -10,
      }, WaitNotice))
    }
    return { name: 'dsh-slim', inject: ['slots', 'connection'], apply }
  },
})
