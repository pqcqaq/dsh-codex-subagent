const $ = (id) => document.getElementById(id)
const el = (tag, text, cls) => {
  const node = document.createElement(tag)
  if (text != null) node.textContent = text
  if (cls) node.className = cls
  return node
}
const button = (label, click, cls) => {
  const b = el('button', label, cls)
  b.type = 'button'
  b.onclick = click
  return b
}
const labels = {
  running: '进行中',
  queued: '排队中',
  pending: '待执行',
  awaiting_review: '等待验收',
  waiting: '等待回答',
  blocked: '已阻塞',
  completed: '已完成',
  errored: '出错',
  failed: '失败',
  closed: '已关闭',
  cancelled: '已取消',
  cancelling: '取消中',
  aborted: '已中止',
  offline: '离线',
  paused: '暂停',
  dispatching: '派发中',
  unknown: '待确认',
  uncertain: '回执待确认',
  error: '执行错误',
}
const types = { coding: '代码', ui: '界面', documentation: '文档', review: '审查', complex: '难题', research: '调研' }
const phase = (s) => el('span', labels[s] ?? s, 'phase ' + s)
const duration = (ms) =>
  ms == null
    ? '—'
    : ms < 60000
      ? Math.floor(ms / 1000) + ' 秒'
      : Math.floor(ms / 60000) + ' 分 ' + Math.floor((ms % 60000) / 1000) + ' 秒'
const modelName = (m) => (m ? m.provider + '/' + m.model : '—')
const tokens = (u) =>
  u
    ? (
        u.totalTokens ??
        ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'].reduce((n, k) => n + (u[k] ?? 0), 0)
      ).toLocaleString()
    : '—'
const money = (n, code) => (n == null ? '未计价' : code + ' ' + Number(n.toFixed(6)))
async function call(action, args = {}) {
  const res = await fetch(location.pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bridge-panel': '1' },
    body: JSON.stringify({ action, args }),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.error ?? '请求失败')
  return data
}
const error = (e) => {
  $('error').hidden = !e
  $('error').textContent = e?.message ?? ''
}
let page = 'runs',
  snapshot,
  loaded = false,
  loading = false,
  selected,
  modelCatalog = { models: [], providers: [], warnings: [] }
async function navigate(next) {
  page = next
  for (const tab of document.querySelectorAll('nav button')) {
    const current = tab.dataset.page === next
    $(tab.dataset.page).hidden = !current
    if (current) tab.setAttribute('aria-current', 'page')
    else tab.removeAttribute('aria-current')
  }
  error()
  if (page === 'settings') void updateHooks('status')
  if (page === 'settings' && !loaded) {
    try {
      await loadProfile()
      loaded = true
      modelCatalog = await call('models')
      if (!Array.isArray(modelCatalog?.models)) modelCatalog = { models: [], providers: [], warnings: [] }
    } catch (e) {
      error(e)
    }
  } else if (page !== 'settings') await refresh()
}
for (const tab of document.querySelectorAll('nav button')) tab.onclick = () => navigate(tab.dataset.page)
for (const [key, value] of Object.entries(labels)) $('phase').add(new Option(value, key))
$('query').oninput = $('phase').onchange = render
$('refresh').onclick = refresh
$('dismiss').onclick = () => $('detail').close()
$('detail').onclose = () => {
  selected = undefined
}

function cell(title, subtitle) {
  const node = el('span')
  node.title = title
  node.append(el('strong', title))
  if (subtitle) node.append(el('small', subtitle))
  return node
}
function row(items, click, header = false) {
  const r = click ? button('', click) : el('div')
  r.className = header ? 'row labels' : 'row'
  r.append(...items.map((n) => (typeof n === 'string' ? el('span', n) : n)))
  return r
}
function render() {
  if (!snapshot) return
  const { workers, workflows, usage } = snapshot
  const q = $('query').value.trim().toLowerCase()
  const match = (s, ...terms) =>
    (!$('phase').value || $('phase').value === s) && terms.join(' ').toLowerCase().includes(q)
  const visible = workers.filter((w) =>
    match(
      $('phase').value === 'closed' && w.closed ? 'closed' : w.phase,
      w.task_name,
      w.root,
      modelName(w.model),
      w.type,
    ),
  )
  $('count').textContent = visible.length + ' / ' + workers.length
  $('flows').replaceChildren(
    ...workflows
      .filter((w) => match(w.status, w.goal))
      .map((w) =>
        row(
          [
            cell(w.goal, '编排任务'),
            phase(w.status),
            { plan: '制定方案', replan: '调整方案', execute: '执行任务', review: '方案验收', independent: '独立审查' }[
              w.stage
            ] ?? w.stage,
            w.budgetExceeded ? '预算已暂停' : w.budget != null ? money(w.spent, w.currency) : '',
            new Date(w.createdAt).toLocaleTimeString(),
          ],
          () => show({ workflowId: w.workflowId }),
        ),
      ),
  )
  $('workers').replaceChildren()
  if (visible.length) {
    $('workers').append(row(['任务 / 项目', '状态', '执行模型', '耗时', 'Token'], null, true))
    for (const w of visible) {
      const entry = row(
        [
          cell(w.task_name, w.root),
          phase(w.phase),
          cell(modelName(w.model), types[w.type] ?? w.lastActivity),
          duration(w.elapsedMs),
          tokens(w.usage),
        ],
        w.operationId ? () => show({ operationId: w.operationId }) : null,
      )
      entry.dataset.key = w.task_name
      $('workers').append(entry)
    }
  } else {
    const empty = el('div', null, 'empty')
    empty.append(
      el('h2', workers.length ? '没有匹配的记录' : '还没有执行记录'),
      el(
        'p',
        workers.length
          ? '换个关键词或清除筛选条件。'
          : '在模型分工中配置 Codex Hook 和执行模型，再回到 Codex 提交开发需求。',
      ),
      workers.length
        ? button('清除筛选', () => {
            $('query').value = $('phase').value = ''
            render()
          })
        : button('设置模型分工', () => navigate('settings'), 'primary'),
    )
    $('workers').append(empty)
  }
  $('daily').textContent =
    '今日预估费用  ' +
    money(usage.today, usage.currency) +
    (usage.todayPricedSubtotal != null ? '（已计价部分 ' + money(usage.todayPricedSubtotal, usage.currency) + '）' : '') +
    (usage.todayUnpriced ? ' · ' + usage.todayUnpriced + ' 次未计价' : '') +
    (usage.dailyBudget == null ? '' : ' / ' + money(usage.dailyBudget, usage.currency))
  $('breakdown').replaceChildren(
    row(['模型 / 项目', '类型与次数', '输入 / 输出 / 缓存读写', '总耗时', '预估费用'], null, true),
  )
  const choices = [
    ...new Set(
      usage.groups.map((g) => g.model.split('/')[0]).filter((p) => /opencode|zai|glm|zhipu|bigmodel/i.test(p)),
    ),
  ]
  $('quotaOptions').hidden = !choices.length
  if (choices.join() !== [...$('provider').options].map((o) => o.value).join())
    $('provider').replaceChildren(...choices.map((p) => new Option(p, p)))
  for (const g of usage.groups)
    $('breakdown').append(
      row([
        cell(g.model, g.root),
        (types[g.type] ?? g.type) + ' × ' + g.count,
        cell(g.inputTokens + ' / ' + g.outputTokens, '缓存 ' + g.cacheReadTokens + ' / ' + g.cacheWriteTokens),
        duration(g.durationMs),
        cell(
          g.pricedSubtotal != null ? '已计价部分 ' + money(g.pricedSubtotal, usage.currency) : money(g.estimatedCost, usage.currency),
          g.unpriced ? g.unpriced + ' 次未计价' : '',
        ),
      ]),
    )
  if (!usage.groups.length) $('breakdown').append(el('div', '尚无已结算的任务', 'empty'))
}

$('quota').onclick = async () => {
  $('quota').disabled = true
  const provider = $('provider').value
  try {
    const url = new URL('usage-panel', location.href)
    url.searchParams.set('provider', provider)
    const result = await fetch(url)
    const data = result.ok && (await result.json())
    if (!data?.configured || !data.windows?.length) throw new Error()
    const labels = { fiveHour: '5 小时', weekly: '本周', monthly: '本月', tools: '工具' }
    $('remaining').textContent =
      provider +
      ' · ' +
      data.windows
        .map(
          (w) =>
            (labels[w.id] ?? w.id) +
            '剩余 ' +
            (Number.isFinite(w.usedPercent) ? Math.max(0, 100 - w.usedPercent).toFixed(1) + '%' : '—'),
        )
        .join(' · ')
  } catch {
    $('remaining').textContent = '额度暂不可用，请检查 dsh-quota-meter 的安装和配置。'
  } finally {
    $('quota').disabled = false
  }
}

async function refresh() {
  if (loading || page === 'settings') return
  loading = true
  try {
    const current = await call('snapshot')
    if (JSON.stringify(snapshot) !== JSON.stringify(current)) {
      snapshot = current
      const focused = document.activeElement?.dataset?.key
      render()
      if (focused)
        [...document.querySelectorAll('[data-key]')]
          .find((b) => b.dataset.key === focused)
          ?.focus({ preventScroll: true })
    }
    if (
      selected &&
      $('detail').open &&
      !$('content').contains(document.activeElement) &&
      !$('content').querySelector('[data-fixed]')
    )
      await show(selected)
    $('sync').textContent = '更新于 ' + new Date().toLocaleTimeString()
    error()
  } catch (e) {
    error(e)
    $('sync').textContent = '连接中断'
  } finally {
    loading = false
  }
}
async function change(action, args) {
  if (
    !confirm(
      action === 'cancel' || args.action === 'cancel'
        ? '确认请求停止当前任务？已写入的文件会保留。'
        : '确认继续派发剩余任务？',
    )
  )
    return
  try {
    const result = await call(action, args)
    await show(selected)
    if (result.confirmed === false) $('content').prepend(el('p', '尚未确认停止，请等候状态更新。'))
    await refresh()
  } catch (e) {
    $('content').prepend(el('p', e.message, 'danger'))
  }
}
function evidence(box, info) {
  if (info.changesWarning) box.append(el('p', info.changesWarning, 'danger'))
  const changes = info.changes
  if (changes) {
    box.append(el('h3', '工作树变更 · ' + changes.files.length + ' 个文件'))
    if (changes.conflicts) box.append(el('p', '与原项目存在冲突，请先核对差异。', 'danger'))
    if (changes.files.length) box.append(el('pre', [changes.stat, ...changes.files].join('\n')))
  }
  if (info.checks?.length) {
    box.append(el('h3', '测试与检查'))
    for (const check of info.checks) {
      const row = el('p', null, 'check')
      row.append(
        phase({ passed: 'completed', failed: 'failed', unknown: 'unknown' }[check.status]),
        el('code', check.runner),
        ...(check.counts ? [el('small', check.counts.pass + '/' + check.counts.tests + ' 通过')] : []),
        el('small', check.exitCode == null ? 'DSH 记录' : '退出码 ' + check.exitCode),
      )
      box.append(row)
    }
  }
}

function reviewHistory(box, info) {
  if (!info.reviews?.length) {
    if (info.review) box.append(el('pre', info.review))
    return
  }
  const roles = { caller: '主会话', independent: '独立审查', review: '方案验收', replan: '调整方案', plan: '制定方案' }
  const results = { accept: '通过', revise: '要求返工', blocked: '已阻塞' }
  box.append(el('h3', '评审与返工记录'))
  for (const review of info.reviews) {
    const item = el('div', null, 'review')
    item.append(
      el(
        'small',
        [new Date(review.at).toLocaleString(), roles[review.role], results[review.verdict], review.task]
          .filter(Boolean)
          .join(' · '),
      ),
      el('p', review.feedback),
    )
    box.append(item)
  }
}
async function show(args) {
  if (!args) return
  selected = args
  const box = $('content')
  if (!$('detail').open) {
    $('detailTitle').textContent = '任务详情'
    box.replaceChildren(el('p', '正在读取…'))
    $('detail').showModal()
  }
  try {
    const flow = !!args.workflowId
    const [info, logs] = await Promise.all([call(flow ? 'workflow' : 'result', args), flow ? null : call('logs', args)])
    if (selected !== args) return
    $('detailTitle').textContent = info.task_name ?? info.goal
    box.replaceChildren(el('h3', '状态'), phase(info.status))
    if (info.error) box.append(el('pre', info.error))
    if (info.pendingQuestion) box.append(el('pre', info.pendingQuestion.questions.map((q) => q.question).join('\n')))
    const actions = el('div', null, 'actions')
    if (flow) {
      if (info.budget != null || info.spent || info.unpriced) {
        box.append(
          el('h3', '编排费用'),
          el(
            'p',
            [
              info.spent != null && '已计价 ' + money(info.spent, info.currency),
              info.pricedSubtotal != null && '已计价部分 ' + money(info.pricedSubtotal, info.currency),
              info.budget != null && '总预算 ' + money(info.budget, info.currency),
              info.unpriced && info.unpriced + ' 次未计价',
            ]
              .filter(Boolean)
              .join(' · '),
          ),
        )
      }
      if (info.budgetExceeded)
        box.append(el('p', info.unpriced ? '无法确认费用，已停止派发。' : '已达到预算，停止派发。', 'danger'))
      reviewHistory(box, info)
      for (const job of [info.control, ...info.tasks].filter(Boolean)) {
        box.append(el('h3', job.name ?? '方案与验收'))
        if (job.status) box.append(phase(job.status))
        if (job.model) box.append(el('p', (types[job.type] ?? job.type ?? '执行') + ' · ' + modelName(job.model)))
        if (job.files) box.append(el('p', job.files.length ? '可修改文件或目录 · ' + job.files.join('、') : '只读任务'))
        if (job.dependsOn?.length) box.append(el('p', '依赖 · ' + job.dependsOn.join('、')))
        if (job.acceptance) box.append(el('p', '验收标准 · ' + job.acceptance))
        if (job.skippedModels?.length) box.append(el('p', '已跳过不可用模型 · ' + job.skippedModels.join('、')))
        evidence(box, job)
        if (job.error) box.append(el('p', job.error, 'danger'))
        if (job.text) box.append(el('h3', job.truncated ? '模型报告（摘要已截断）' : '模型报告'), el('pre', job.text))
        if (job.history?.length > 1) {
          box.append(el('h3', '执行历史'))
          for (const [index, attempt] of job.history.entries())
            box.append(
              el(
                'p',
                [
                  '第 ' + (index + 1) + ' 次',
                  modelName(attempt.model),
                  attempt.errorCode ?? labels[attempt.status] ?? attempt.status,
                  money(attempt.cost, info.currency),
                ].join(' · '),
              ),
            )
        }
        if (job.operationId) box.append(button(job.truncated ? (job.retentionLimitReached ? '查看已保留内容' : '查看完整报告') : '查看执行详情', () => show({ operationId: job.operationId })))
      }
      if (info.canResume) actions.append(button('恢复任务', () => change('workflow', { ...args, action: 'resume' })))
      if (['running', 'paused', 'cancelling', 'blocked', 'awaiting_review'].includes(info.status))
        actions.append(button('取消编排', () => change('workflow', { ...args, action: 'cancel' }), 'danger'))
    } else {
      box.append(
        el('h3', '模型与用量'),
        el(
          'p',
          [
            modelName(info.model),
            duration(info.elapsedMs),
            tokens(info.usage) + ' Token',
            money(info.estimatedCost, info.currency),
          ].join(' · '),
        ),
        el('h3', '工作目录'),
        el('p', info.worktree?.path ?? info.root),
        el('h3', '执行记录'),
        el('pre', logs.events.map((e) => e.seq + '   ' + e.label).join('\n') || '暂无事件'),
      )
      if (info.workflowId) actions.append(button('返回编排', () => show({ workflowId: info.workflowId })))
      if (info.errorCode) box.append(el('p', info.errorCode, 'danger'))
      if (info.fallbackError) box.append(el('p', info.fallbackError, 'danger'))
      if (info.nextOperationId)
        actions.append(button('查看下次尝试', () => show({ operationId: info.nextOperationId })))
      if (info.retryOf) actions.append(button('查看上次尝试', () => show({ operationId: info.retryOf })))
      evidence(box, info)
      if (info.text) box.append(el('h3', info.truncated ? '结果（已截断）' : '结果'), el('pre', info.text))
      if (info.worktree && !info.worktree.removed && !info.changes)
        actions.append(
          button('检查变更', async () => {
            try {
              const s = await call('status', args)
              if (selected === args) {
                box.querySelector('[data-fixed]')?.remove()
                const changes = el('pre', s.changesWarning ?? JSON.stringify(s.changes, null, 2))
                changes.dataset.fixed = 'true'
                box.append(changes)
              }
            } catch (e) {
              box.append(el('p', e.message))
            }
          }),
        )
      if (['running', 'waiting'].includes(info.status))
        actions.append(button('请求取消', () => change('cancel', args), 'danger'))
    }
    box.append(actions)
  } catch (e) {
    if (selected === args) box.replaceChildren(el('p', e.message, 'danger'))
  }
}

function modelInput(parent, entry, removable = true) {
  const r = el('div', null, 'model')
  const input = el('select')
  input.className = 'model-select'
  input.setAttribute('aria-label', 'DSH 模型')
  input.add(new Option('选择模型…', ''))
  const groups = new Map()
  for (const m of modelCatalog.models) {
    if (!groups.has(m.provider)) groups.set(m.provider, { label: m.providerName || m.provider, items: [] })
    groups.get(m.provider).items.push(m)
  }
  for (const [id, group] of groups) {
    const optgroup = el('optgroup')
    optgroup.label = group.label || id
    for (const m of group.items) {
      const label = m.name && m.name !== m.id ? m.name + ' · ' + m.id : m.id
      optgroup.add(new Option(label, m.key))
    }
    input.add(optgroup)
  }
  const initial = typeof entry === 'string' ? entry : (entry?.model ?? '')
  if (initial && !modelCatalog.models.some((m) => m.key === initial))
    input.add(new Option(initial + '（当前不可用）', initial))
  input.value = initial
  const effort = el('select')
  effort.setAttribute('aria-label', '推理强度')
  const syncEfforts = (preferred) => {
    const model = modelCatalog.models.find((m) => m.key === input.value)
    effort.replaceChildren(new Option('推理强度：默认', ''))
    for (const e of model?.efforts ?? []) effort.add(new Option(e.name && e.name !== e.id ? e.name + '（' + e.id + '）' : (e.name || e.id), e.id))
    if (preferred && ![...effort.options].some((o) => o.value === preferred))
      effort.add(new Option(preferred + '（已配置）', preferred))
    effort.value = preferred && [...effort.options].some((o) => o.value === preferred) ? preferred : (model?.defaultEffort || '')
    effort.disabled = ![...effort.options].some((o) => o.value)
  }
  syncEfforts(entry?.reasoningEffort ?? '')
  input.onchange = () => syncEfforts('')
  r.append(input, effort)
  if (removable) r.append(button('移除', () => r.remove()))
  parent.append(r)
}
function readModels(parent) {
  return [...parent.querySelectorAll('.model')]
    .map((r) => ({
      model: r.querySelector('.model-select').value.trim(),
      reasoningEffort: r.querySelector('select').value || undefined,
    }))
    .filter((m) => m.model)
}
function pool(target, route, required) {
  const entries = route?.pool ?? (Array.isArray(route) ? route : route ? [route] : [])
  const models = el('div'),
    fallback = el('div'),
    strategy = el('select')
  fallback.append(el('small', '备用模型 · 主模型不可用时依次尝试'))
  fallback.className = 'fallback'
  strategy.setAttribute('aria-label', '分配方式')
  strategy.add(new Option('顺序轮转', 'round_robin'))
  strategy.add(new Option('随机分配', 'random'))
  strategy.value = route?.strategy ?? 'round_robin'
  for (const item of entries) modelInput(models, item)
  if (required && !entries.length) modelInput(models)
  for (const item of route?.fallback ?? []) modelInput(fallback, item)
  const controls = el('div', null, 'actions')
  controls.append(
    button('添加模型', () => modelInput(models)),
    strategy,
    button('添加备用模型', () => modelInput(fallback)),
  )
  target.replaceChildren(models, controls, fallback)
  target.read = () => ({ pool: readModels(models), fallback: readModels(fallback), strategy: strategy.value })
}
const modeHelp = {
  off: '停用当前范围的编排。不会移除其他项目共用的 Hook。',
  manual: '只在你明确要求“用编排模式”时派发任务。',
  auto: '信任 Hook 后，开发、审查和文档任务自动交给 DSH。普通问答由 Codex 直接回答。',
  strict: '要求 DSH 执行开发任务。Hook 会拦截直接编辑、原生子代理和多数命令。DSH 离线时仍限制这些操作。',
}
const modeInputs = $('profile').elements.namedItem('mode')
function describeMode() {
  $('modeHelp').textContent = modeHelp[modeInputs.value]
}
for (const input of modeInputs) input.onchange = describeMode

let checkingHooks = false
async function updateHooks(action) {
  if (checkingHooks) return
  if (
    action === 'remove' &&
    !confirm('从本机 Codex 移除 DSH 的两项 Hook？所有项目将停止自动触发，已保存的分工会保留。')
  )
    return
  checkingHooks = true
  const state = $('hookState'),
    help = $('hookHelp'),
    install = $('installHooks'),
    remove = $('removeHooks')
  $('checkHooks').disabled = install.disabled = remove.disabled = true
  try {
    const data = await call('codexHooks', { action, confirm: action !== 'status' })
    const seen = data.installed && data.lastSeenAt && !data.needsUpdate
    state.textContent = data.needsUpdate ? '待更新' : seen ? '已收到调用' : data.installed ? '已写入' : '未配置'
    state.className = 'phase ' + (seen ? 'completed' : data.installed ? 'waiting' : '')
    install.hidden = data.installed && !data.needsUpdate
    install.textContent = data.needsUpdate ? '更新配置' : '一键配置'
    remove.hidden = !data.installed
    install.disabled = !!data.issue
    help.textContent =
      data.issue ||
      (data.needsUpdate
        ? '配置不完整或版本有变化。更新后请在 Codex 中重新检查两项 Hook。'
        : seen
          ? '最近收到策略查询 · ' + new Date(data.lastSeenAt).toLocaleString()
          : data.installed
            ? '请在 Codex 设置 → Hooks 中信任两项 DSH Hook。发送一条消息后，点「检查状态」验证。'
            : (action === 'remove' ? '已移除。' : '') +
              '为本机 Codex 写入两项用户级 Hook。首次使用需在 Codex 中确认信任。')
  } catch (e) {
    state.textContent = '检查失败'
    state.className = 'phase danger'
    help.textContent = e.message
  } finally {
    checkingHooks = false
    $('checkHooks').disabled = remove.disabled = false
  }
}
$('checkHooks').onclick = () => updateHooks('status')
$('installHooks').onclick = () => updateHooks('install')
$('removeHooks').onclick = () => updateHooks('remove')

let scope
async function loadProfile() {
  const cwd = $('project').value.trim()
  const { profile: p } = await call('policy', { cwd })
  scope = cwd
  modeInputs.value = p.mode ?? 'auto'
  describeMode()
  $('notice').textContent = ''
  $('leader').value = p.planner === 'caller' ? 'caller' : 'model'
  $('planner').replaceChildren()
  modelInput($('planner'), p.planner === 'caller' ? null : p.planner, false)
  $('leader').onchange = () => {
    $('planner').hidden = $('leader').value === 'caller'
  }
  $('leader').onchange()
  pool($('executor'), p.executor, true)
  $('routes').replaceChildren()
  for (const key of new Set([...Object.keys(types), ...Object.keys(p.routes)])) {
    const container = el('div')
    container.dataset.route = key
    $('routes').append(el('h3', types[key] ?? key), container)
    pool(container, p.routes[key], false)
  }
  $('revisions').value = p.maxRevisions
  $('concurrency').value = p.concurrency
  $('independent').checked = !!p.independentReview
  $('escalate').checked = !!p.escalate
}
$('load').onclick = () => loadProfile().catch(error)
$('profile').onsubmit = async (e) => {
  e.preventDefault()
  const notice = $('notice')
  $('save').disabled = true
  try {
    if ($('project').value.trim() !== scope) throw new Error('请先读取该项目的配置，再保存。')
    const routes = {}
    for (const node of document.querySelectorAll('[data-route]')) {
      const route = node.read()
      if (route.pool.length) routes[node.dataset.route] = route
    }
    const executor = $('executor').read()
    const mode = modeInputs.value
    if (mode !== 'off' && !executor.pool.length) throw new Error('请选择至少一个执行模型。')
    const planner = $('leader').value === 'caller' ? 'caller' : readModels($('planner'))[0]
    if (!planner) throw new Error('请选择方案模型。')
    await call('configure', {
      cwd: scope,
      profile: {
        mode,
        planner,
        executor: executor.pool.length ? executor : undefined,
        routes,
        concurrency: +$('concurrency').value,
        maxRevisions: +$('revisions').value,
        independentReview: $('independent').checked,
        escalate: $('escalate').checked,
      },
    })
    notice.textContent = '已保存，新任务将使用这套分工。'
    notice.className = ''
  } catch (e) {
    notice.textContent = e.message
    notice.className = 'danger'
  } finally {
    $('save').disabled = false
  }
}
refresh()
setInterval(() => {
  if (!document.hidden) refresh()
}, 4000)
