/**
 * dsh-composer-improve — client half.
 *
 * Registers one composer tool-row button in `conversation.input.right`.
 * Clicking it rewrites the current draft through the host route and replaces
 * the draft in place; an explicit undo button restores the original text while
 * the draft still equals the rewritten text. Drafts carrying @file / command /
 * skill chips are guarded (whole-draft replacement would drop those chips).
 */
window.__ModuleLoader__.load({
  id: 'dsh-composer-improve',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const ROUTE = '/api/dsh-composer-improve/enhance'
    const RUN_ID = 'dsh-composer-improve-run'
    const UNDO_ID = 'dsh-composer-improve-undo'
    let warned = false

    const baseButton = {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: 28,
      height: 28,
      padding: 0,
      margin: 0,
      border: 'none',
      borderRadius: 8,
      background: 'transparent',
      cursor: 'pointer',
      flex: 'none',
      transition: 'background .12s ease, opacity .12s ease',
    }
    const wrapperStyle = { display: 'inline-flex', alignItems: 'center', gap: 2, flex: 'none' }

    function SparkleIcon() {
      return h('svg', { width: 17, height: 17, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M8 1.4l1.6 4.9 4.9 1.6-4.9 1.6L8 14.4 6.4 9.5 1.5 7.9l4.9-1.6L8 1.4z', fill: 'currentColor' }),
        h('path', { d: 'M12.8 1.2l.55 1.65L15 3.4l-1.65.55-.55 1.65-.55-1.65L10.6 3.4l1.65-.55.55-1.65z', fill: 'currentColor' }),
      )
    }

    function UndoIcon() {
      return h('svg', { width: 17, height: 17, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M5.2 3.2L2 6.4l3.2 3.2M2.2 6.4h6.3a4.2 4.2 0 1 1 0 8.4H6.4',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    function ComposerImproveSeat(props) {
      if (typeof props?.useInput !== 'function' || props?.inputActions === undefined) {
        if (!warned) {
          warned = true
          console.warn('[dsh-composer-improve] conversation.input.right has no standard input kit; button skipped')
        }
        return null
      }
      return h(ComposerImproveButton, props)
    }

    function ComposerImproveButton(props) {
      const { useInput, inputActions, sessionId } = props
      const draft = useInput((state) => state.draft)
      const phase = useInput((state) => state.phase)
      const hasChips = useInput((state) => Array.isArray(state?.occurrences) && state.occurrences.length > 0)

      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [original, setOriginal] = useState(null)
      const [enhanced, setEnhanced] = useState(null)
      const [hover, setHover] = useState('')

      const draftRef = useRef(draft)
      const sessionRef = useRef(sessionId)
      const seqRef = useRef(0)
      draftRef.current = draft
      sessionRef.current = sessionId

      // A Session switch invalidates any in-flight response and prior undo.
      useEffect(() => {
        seqRef.current += 1
        setBusy(false)
        setError('')
        setOriginal(null)
        setEnhanced(null)
        setHover('')
      }, [sessionId])

      // A manual edit after an error clears the stale failure hint.
      useEffect(() => {
        setError('')
      }, [draft])

      const draftText = typeof draft === 'string' ? draft : ''
      const empty = draftText.trim().length === 0
      const undoable = original !== null && enhanced !== null && draftText === enhanced
      const locked = phase !== 'plain'
      const canRun = !busy && !locked && !empty && !hasChips && typeof sessionId === 'string' && sessionId.length > 0

      const run = useCallback(async () => {
        if (!canRun) return
        const currentDraft = draftText
        const currentSession = sessionId
        // Re-running while the previous result is still in place keeps the
        // original pre-enhancement text as the undo target.
        const baseOriginal = undoable && original !== null ? original : currentDraft
        const seq = ++seqRef.current
        setBusy(true)
        setError('')
        try {
          const response = await fetch(ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ sessionId: currentSession, draft: currentDraft }),
          })
          const payload = await response.json().catch(() => undefined)
          if (response.ok !== true || payload?.ok !== true) {
            throw new Error(typeof payload?.error === 'string' && payload.error ? payload.error : `HTTP ${response.status}`)
          }
          const text = typeof payload.text === 'string' ? payload.text : ''
          if (text.trim().length === 0) throw new Error('模型没有返回内容')
          if (seq !== seqRef.current || sessionRef.current !== currentSession) return
          if (draftRef.current !== currentDraft) {
            // The user typed while the model was running: never clobber it.
            setError('草稿已变化，已丢弃本次优化结果')
            return
          }
          setOriginal(baseOriginal)
          setEnhanced(text)
          inputActions.setDraft(text)
        } catch (reason) {
          if (seq === seqRef.current) {
            setError(reason instanceof Error ? reason.message : String(reason))
          }
        } finally {
          if (seq === seqRef.current) setBusy(false)
        }
      }, [canRun, draftText, sessionId, inputActions, original, undoable])

      const revert = useCallback(() => {
        if (!undoable || busy) return
        const originalText = original
        if (originalText === null) return
        seqRef.current += 1
        setOriginal(null)
        setEnhanced(null)
        setError('')
        inputActions.setDraft(originalText)
      }, [undoable, busy, original, inputActions])

      let disabledReason = '优化提示词：按 Improve 思路补全目标、范围、约束、输出形式与验收标准（整稿替换，可撤销）'
      if (error) disabledReason = `优化失败：${error}`
      else if (hasChips) disabledReason = '草稿含 @ 文件引用 / 命令 / 技能芯片，整稿替换会切断引用，请先移除芯片'
      else if (locked) disabledReason = '当前输入框正在提交或发送，暂时不能优化'
      else if (empty) disabledReason = '先输入内容再优化'
      else if (typeof sessionId !== 'string' || sessionId.length === 0) disabledReason = '尚未选择会话'

      const runTitle = busy ? '正在优化提示词…' : disabledReason
      const runColor = error
        ? 'var(--dsw-alias-state-error-primary, #d92d20)'
        : 'var(--dsw-alias-label-secondary, #6b7280)'
      const runBackground = hover === 'run' && canRun
        ? 'var(--dsw-alias-interactive-bg-hover, rgba(15,23,42,.06))'
        : 'transparent'
      const undoBackground = hover === 'undo' && undoable && !busy
        ? 'var(--dsw-alias-interactive-bg-hover, rgba(15,23,42,.06))'
        : 'transparent'

      const children = [
        h('button', {
          key: 'run',
          type: 'button',
          'data-testid': RUN_ID,
          'aria-label': '优化提示词',
          title: runTitle,
          disabled: !canRun,
          onClick: run,
          onMouseEnter: () => setHover('run'),
          onMouseLeave: () => setHover(''),
          style: {
            ...baseButton,
            color: runColor,
            background: runBackground,
            cursor: canRun ? 'pointer' : 'not-allowed',
            opacity: !canRun && !busy ? 0.45 : 1,
          },
        },
        busy
          ? h('span', { style: { fontSize: 13, letterSpacing: 1, opacity: 0.7, lineHeight: 1 } }, '···')
          : h(SparkleIcon)),
      ]

      if (undoable) {
        children.push(h('button', {
          key: 'undo',
          type: 'button',
          'data-testid': UNDO_ID,
          'aria-label': '撤销优化，恢复原文',
          title: busy ? '正在优化，完成后再撤销' : '撤销优化，恢复原文',
          disabled: busy,
          onClick: revert,
          onMouseEnter: () => setHover('undo'),
          onMouseLeave: () => setHover(''),
          style: {
            ...baseButton,
            color: 'var(--dsw-alias-label-primary, #111827)',
            background: undoBackground,
            cursor: busy ? 'not-allowed' : 'pointer',
            opacity: busy ? 0.45 : 1,
          },
        }, h(UndoIcon)))
      }

      return h('span', { 'data-testid': 'dsh-composer-improve-seat', style: wrapperStyle }, children)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.right', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.right',
              id: 'dsh-composer-improve',
              order: 10,
              label: '优化提示词',
            },
            (props) => h(ComposerImproveSeat, props),
          ),
        )
      },
    }
  },
})
