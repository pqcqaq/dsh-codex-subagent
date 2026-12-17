// Generates the SVG illustrations embedded in README.md / README.zh-CN.md.
// Run with: node docs/illustrations/build.mjs
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets')
mkdirSync(outDir, { recursive: true })

const FONT = "Inter, 'Segoe UI', 'Microsoft YaHei', 'PingFang SC', 'Noto Sans SC', Arial, sans-serif"
const MONO = "'Cascadia Code', 'JetBrains Mono', Consolas, 'Liberation Mono', monospace"
const INK = '#edf5ff'
const BODY = '#a9bfd8'
const MUTED = '#7896b6'
const CYAN = '#55d9ff'
const BLUE = '#5ea6ff'
const MINT = '#4de0ad'
const AMBER = '#ffc66d'
const CORAL = '#ff8398'
const VIOLET = '#b59aff'

const esc = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

const T = (x, y, value, opts = {}) => {
  const { size = 20, fill = INK, weight = 400, anchor = 'start', mono = false, spacing = 0, opacity = 1 } = opts
  return `<text x="${x}" y="${y}" font-family="${mono ? MONO : FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}" letter-spacing="${spacing}" opacity="${opacity}">${esc(value)}</text>`
}

const R = (x, y, w, h, r, fill, stroke = 'none', sw = 1.5, extra = '') =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}" ${extra}/>`

const L = (x1, y1, x2, y2, stroke, sw = 2, extra = '') =>
  `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${sw}" ${extra}/>`

const dot = (cx, cy, r, fill, opacity = 1) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" opacity="${opacity}"/>`

const pill = (x, y, w, h, label, opts = {}) => {
  const { fill = '#112740', stroke = '#2a4b6b', color = '#d4e6fa', size = 15, weight = 650, mono = false, r = 10 } = opts
  return `${R(x, y, w, h, r, fill, stroke, 1.3)}<text x="${x + w / 2}" y="${y + h / 2 + 1}" font-family="${mono ? MONO : FONT}" font-size="${size}" font-weight="${weight}" fill="${color}" text-anchor="middle" dominant-baseline="central">${esc(label)}</text>`
}

const iconPaths = {
  terminal: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 9l3 3-3 3M12.5 15H17"/>',
  routes: '<circle cx="6" cy="6" r="2.3"/><circle cx="18" cy="6" r="2.3"/><circle cx="12" cy="18" r="2.3"/><path d="M8.3 6h7.4M7.3 8.1l3.6 7.8M16.7 8.1l-3.6 7.8"/>',
  play: '<circle cx="12" cy="12" r="8.5"/><path d="M10 8.5l5.2 3.5L10 15.5z" fill="currentColor" stroke="none"/>',
  collect: '<path d="M12 3.5v11M7.5 10.5L12 15l4.5-4.5"/><path d="M4 17v2.5h16V17"/>',
  code: '<path d="M8.5 8l-4 4 4 4M15.5 8l4 4-4 4M13.5 6l-3 12"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.4 3.8 5.2 3.8 8.5s-1.3 6.1-3.8 8.5c-2.5-2.4-3.8-5.2-3.8-8.5S9.5 5.9 12 3.5z"/>',
  review: '<path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z"/><circle cx="12" cy="12" r="2.8"/>',
  shield: '<path d="M12 3l7 3v5.4c0 4.2-2.7 7.7-7 9.6-4.3-1.9-7-5.4-7-9.6V6l7-3z"/><path d="M9 12l2.2 2.2L15 10.3"/>',
  sliders: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2.3" fill="#163557"/><circle cx="15" cy="17" r="2.3" fill="#163557"/>',
}

const icon = (kind, x, y, size, color) =>
  `<g transform="translate(${x} ${y}) scale(${size / 24})" fill="none" stroke="${color}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" color="${color}">${iconPaths[kind]}</g>`

const iconBox = (kind, x, y, size, color, bg = '#142b46') =>
  `${R(x, y, size, size, 14, bg, color, 1.2, 'stroke-opacity="0.32"')}${icon(kind, x + size / 2 - 12, y + size / 2 - 12, 24, color)}`

const bridgeMark = (cx, cy, size) => {
  const k = size / 24
  return `<g transform="translate(${cx - size / 2} ${cy - size / 2}) scale(${k})">
    <rect x="1" y="1" width="22" height="22" rx="6" fill="url(#markGrad)"/>
    <path d="M5.4 12h4.2M14.4 12h4.2" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round"/>
    <circle cx="12" cy="12" r="2.6" fill="none" stroke="#fff" stroke-width="1.9"/>
    <circle cx="5.4" cy="12" r="1.5" fill="#fff"/><circle cx="18.6" cy="12" r="1.5" fill="#fff"/>
  </g>`
}

const DEFS = `<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#08111e"/><stop offset="0.55" stop-color="#0a1627"/><stop offset="1" stop-color="#0b1a2c"/>
  </linearGradient>
  <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stop-color="#55d9ff"/><stop offset="0.55" stop-color="#70c7ff"/><stop offset="1" stop-color="#7ee8c4"/>
  </linearGradient>
  <linearGradient id="accentBlue" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stop-color="#2f6fed"/><stop offset="1" stop-color="#2d95fa"/>
  </linearGradient>
  <linearGradient id="markGrad" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#2e8cff"/><stop offset="1" stop-color="#28cfe0"/>
  </linearGradient>
  <linearGradient id="hubFill" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#142d4f"/><stop offset="1" stop-color="#0d1c31"/>
  </linearGradient>
  <radialGradient id="glowBlue" cx="50%" cy="50%" r="50%">
    <stop offset="0" stop-color="#2f7df0" stop-opacity="0.34"/><stop offset="1" stop-color="#2f7df0" stop-opacity="0"/>
  </radialGradient>
  <radialGradient id="glowCyan" cx="50%" cy="50%" r="50%">
    <stop offset="0" stop-color="#32d6db" stop-opacity="0.20"/><stop offset="1" stop-color="#32d6db" stop-opacity="0"/>
  </radialGradient>
  <radialGradient id="glowViolet" cx="50%" cy="50%" r="50%">
    <stop offset="0" stop-color="#7c5cff" stop-opacity="0.2"/><stop offset="1" stop-color="#7c5cff" stop-opacity="0"/>
  </radialGradient>
  <pattern id="grid" width="44" height="44" patternUnits="userSpaceOnUse">
    <path d="M44 0H0V44" fill="none" stroke="#78a9dc" stroke-opacity="0.055" stroke-width="1"/>
  </pattern>
  <filter id="shadow" x="-30%" y="-30%" width="160%" height="170%">
    <feDropShadow dx="0" dy="16" stdDeviation="18" flood-color="#020916" flood-opacity="0.45"/>
  </filter>
  <filter id="softShadow" x="-30%" y="-30%" width="160%" height="170%">
    <feDropShadow dx="0" dy="8" stdDeviation="12" flood-color="#020916" flood-opacity="0.4"/>
  </filter>
  <marker id="arrBlue" viewBox="0 0 10 10" refX="8.4" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="#5caaff"/></marker>
  <marker id="arrMint" viewBox="0 0 10 10" refX="8.4" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="#4de0ad"/></marker>
</defs>`

const frame = (w, h, title, desc, body, glows) => `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-labelledby="title desc">
  <title id="title">${esc(title)}</title>
  <desc id="desc">${esc(desc)}</desc>
  ${DEFS}
  <rect width="${w}" height="${h}" fill="url(#bg)"/>
  ${glows}
  <rect width="${w}" height="${h}" fill="url(#grid)"/>
  ${body}
</svg>
`

// ---------------------------------------------------------------------------
// 1. Architecture hero
// ---------------------------------------------------------------------------
function architecture(lang) {
  const zh = lang === 'zh'
  const t = zh
    ? {
        eyebrow: 'DSH 插件  /  本机 MCP 桥',
        title1: '给 Codex 一支 ',
        title2: 'DSH 子智能体团队。',
        sub1: '一个本机 MCP 服务，并行调度多个 DeepSeek Harness 会话——',
        sub2: '每个 worker 都有自己的项目、模型与权限档位。',
        client: 'MCP 客户端',
        tools: '23 个 MCP 工具',
        mcp: 'MCP',
        loop: '本机回环',
        hostApi: 'DSH 宿主 API',
        events: '事件流',
        host: 'HOST',
        plugin: 'DSH 插件  ·  TypeScript 2.0',
        chips: [['MCP 服务', 118], ['任务面板', 116]],
        approvalChip: '审批路由',
        done: '完成',
        running: '运行中',
        tags: ['并行 worker', '并行 worker', '独立复核'],
        footer1: '共享同一条会话事件流',
        footer2: '模型  +  工具  +  验收',
        features: ['并行 worker', '按任务选模型', '权限档位', '审批路由', 'CLI 安装与管理'],
      }
    : {
        eyebrow: 'DSH PLUGIN  /  LOCAL MCP BRIDGE',
        title1: 'Give Codex a team of ',
        title2: 'DSH workers.',
        sub1: 'One local MCP server. Parallel DeepSeek Harness sessions —',
        sub2: 'each with its own project, model and permission preset.',
        client: 'MCP CLIENT',
        tools: '23 MCP tools',
        mcp: 'MCP',
        loop: 'loopback',
        hostApi: 'DSH host API',
        events: 'events',
        host: 'HOST',
        plugin: 'DSH plugin  ·  TypeScript 2.0',
        chips: [['MCP server', 126], ['Task panel', 120]],
        approvalChip: 'Approval routing',
        done: 'DONE',
        running: 'RUNNING',
        tags: ['parallel worker', 'parallel worker', 'independent review'],
        footer1: 'same session event stream',
        footer2: 'model  +  tools  +  acceptance',
        features: ['Parallel workers', 'Per-task models', 'Permission presets', 'Approval routing', 'CLI install & manage'],
      }
  const W = 1600
  const H = 944
  const pieces = []
  const glows = `<circle cx="1380" cy="20" r="520" fill="url(#glowBlue)"/><circle cx="920" cy="640" r="400" fill="url(#glowCyan)"/><circle cx="80" cy="860" r="360" fill="url(#glowViolet)"/>`

  // Header
  pieces.push(bridgeMark(82, 66, 30))
  pieces.push(T(122, 73, t.eyebrow, { size: 15.5, fill: '#70d8ff', weight: 750, spacing: 2.0 }))
  pieces.push(pill(1292, 47, 244, 36, 'v2.0.0  ·  TypeScript', { fill: '#0f2137', stroke: '#2a4a6c', color: '#a9d9fa', size: 15.5, mono: true, r: 18 }))
  pieces.push(`<text x="64" y="144" font-family="${FONT}" font-size="${zh ? 68 : 76}" font-weight="800" letter-spacing="${zh ? -1.2 : -2.4}" fill="${INK}">${esc(t.title1)}<tspan fill="url(#accent)">${esc(t.title2)}</tspan></text>`)
  pieces.push(T(66, 200, t.sub1, { size: zh ? 26 : 25, fill: BODY }))
  pieces.push(T(66, 237, t.sub2, { size: zh ? 26 : 25, fill: BODY }))

  // Caller card
  pieces.push(`<g filter="url(#softShadow)">${R(64, 344, 330, 392, 26, '#0f1e33', '#294667', 1.6)}</g>`)
  pieces.push(T(94, 383, t.client, { size: 14, fill: '#78a1ca', weight: 750, spacing: 1.8 }))
  pieces.push(iconBox('terminal', 94, 400, 56, CYAN))
  pieces.push(T(166, 440, 'Codex', { size: 38, fill: '#f5f9ff', weight: 760 }))
  pieces.push(T(167, 471, '+ Claude Code', { size: 18, fill: '#8faaca', weight: 500 }))
  pieces.push(L(94, 502, 364, 502, '#223d5d', 1.5))
  pieces.push(T(94, 548, 'dsh_spawn("api")', { size: 19.5, mono: true, fill: '#65dcff' }))
  pieces.push(T(94, 584, 'dsh_spawn("web")', { size: 19.5, mono: true, fill: '#65dcff' }))
  pieces.push(T(94, 620, 'dsh_wait(["api", "web"])', { size: 18, mono: true, fill: '#d8e6f5' }))
  pieces.push(pill(94, 664, 166, 36, t.tools, { fill: '#122a43', stroke: '#2b567b', color: '#a5ddff', size: 15.5, r: 18 }))
  pieces.push(dot(285, 682, 4.5, MINT))
  pieces.push(T(298, 687, '127.0.0.1', { size: 15, fill: '#8daaca', mono: true }))

  // Hub / plugin
  pieces.push(`<g filter="url(#shadow)">${R(540, 376, 340, 340, 28, 'url(#hubFill)', '#3e8fef', 1.8)}</g>`)
  pieces.push(bridgeMark(710, 446, 84))
  pieces.push(T(710, 538, 'dsh-codex-subagent', { size: 24, weight: 760, anchor: 'middle', fill: '#f4faff' }))
  pieces.push(T(710, 564, t.plugin, { size: 16.5, anchor: 'middle', fill: '#8fb3d3' }))
  const w0 = t.chips[0][1]
  const w1 = t.chips[1][1]
  const x0 = 710 - (w0 + 10 + w1) / 2
  pieces.push(pill(x0, 592, w0, 32, t.chips[0][0], { fill: '#102943', stroke: '#2a587c', color: '#a8e3ff', size: 15, r: 16 }))
  pieces.push(pill(x0 + w0 + 10, 592, w1, 32, t.chips[1][0], { fill: '#102943', stroke: '#2a587c', color: '#c6d8fa', size: 15, r: 16 }))
  const aw = zh ? 112 : 174
  pieces.push(pill(710 - aw / 2, 632, aw, 32, t.approvalChip, { fill: '#17263f', stroke: '#435087', color: '#d7cbff', size: 15, r: 16 }))
  pieces.push(T(710, 694, '127.0.0.1  ·  bearer token', { size: 14.5, mono: true, anchor: 'middle', fill: '#6ed9f5' }))

  // Connectors
  pieces.push(T(467, 446, t.mcp, { size: 16, weight: 750, anchor: 'middle', fill: '#7ee3ff', spacing: 1.8 }))
  pieces.push(L(400, 470, 526, 470, '#4ba8ff', 3, 'marker-end="url(#arrBlue)"'))
  pieces.push(L(532, 522, 400, 522, '#4de0ad', 3, 'marker-end="url(#arrMint)"'))
  pieces.push(T(467, 560, t.loop, { size: 14, anchor: 'middle', fill: MUTED }))
  pieces.push(T(968, 446, t.hostApi, { size: 16, weight: 750, anchor: 'middle', fill: '#7ee3ff' }))
  pieces.push(L(884, 470, 1042, 470, '#4ba8ff', 3, 'marker-end="url(#arrBlue)"'))
  pieces.push(L(1048, 522, 884, 522, '#4de0ad', 3, 'marker-end="url(#arrMint)"'))
  pieces.push(T(968, 560, t.events, { size: 14, anchor: 'middle', fill: MUTED }))

  // DSH host + workers
  pieces.push(`<g filter="url(#softShadow)">${R(1056, 320, 480, 456, 28, '#0d1c30', '#2a4968', 1.6)}</g>`)
  pieces.push(T(1084, 370, 'DeepSeek Harness', { size: 28, weight: 760, fill: '#f2f9ff' }))
  pieces.push(pill(1424, 346, 84, 28, t.host, { fill: '#132c46', stroke: '#2b5478', color: '#8ce4ff', size: 12.5, weight: 750, r: 14, mono: false }))
  pieces.push(L(1084, 392, 1508, 392, '#223c5a', 1.4))
  const workers = [
    { name: 'api', icon: 'code', color: BLUE, status: t.done, statusColor: MINT, perm: 'workspace-write', tag: t.tags[0], w: 154 },
    { name: 'web', icon: 'globe', color: '#46d9c2', status: t.running, statusColor: CYAN, perm: 'workspace-write', tag: t.tags[1], w: 154 },
    { name: 'review', icon: 'review', color: VIOLET, status: t.done, statusColor: VIOLET, perm: 'read-only', tag: t.tags[2], w: 106 },
  ]
  workers.forEach((worker, i) => {
    const y = 404 + i * 100
    pieces.push(R(1080, y, 432, 88, 18, '#12243b', '#294966', 1.4))
    pieces.push(iconBox(worker.icon, 1096, y + 20, 46, worker.color, '#14273f'))
    pieces.push(T(1160, y + 36, worker.name, { size: 22.5, weight: 720, fill: '#edf5ff', mono: true }))
    pieces.push(`<text x="1488" y="${y + 36}" text-anchor="end" font-family="${FONT}" font-size="14.5" font-weight="750" letter-spacing="1.1" fill="${worker.statusColor}">● ${esc(worker.status)}</text>`)
    pieces.push(pill(1160, y + 48, worker.w, 27, worker.perm, { fill: '#0c1e33', stroke: '#2f5474', color: '#9bd0ee', size: 13, mono: true, weight: 600, r: 9 }))
    pieces.push(T(1160 + worker.w + 12, y + 66, worker.tag, { size: 15.5, fill: '#88a8c7' }))
  })
  pieces.push(T(1296, 727, t.footer1, { size: 16, anchor: 'middle', fill: '#89aaca' }))
  pieces.push(T(1296, 751, t.footer2, { size: 14, mono: true, anchor: 'middle', fill: '#67d8ee' }))

  // Feature strip
  const colors = [CYAN, BLUE, MINT, AMBER, VIOLET]
  t.features.forEach((label, i) => {
    const x = 64 + i * 297
    pieces.push(R(x, 834, 284, 62, 17, '#0e1c30', '#203a55', 1.3))
    pieces.push(T(x + 20, 873, `0${i + 1}`, { size: 15, mono: true, weight: 750, fill: colors[i] }))
    pieces.push(T(x + 48, 873, label, { size: zh ? 19.5 : 19, weight: 600, fill: '#d5e5f6' }))
  })

  return frame(W, H, zh ? 'dsh-codex-subagent 架构总览' : 'dsh-codex-subagent architecture overview',
    zh ? 'Codex 或 Claude Code 通过本机 MCP 调用 DSH 插件，插件在 DeepSeek Harness 中创建并调度并行 worker。' : 'Codex or Claude Code calls a DeepSeek Harness plugin over a loopback MCP endpoint. The plugin creates and coordinates parallel DSH workers.',
    pieces.join('\n  '), glows)
}

// ---------------------------------------------------------------------------
// 2. Task lifecycle + approval loop
// ---------------------------------------------------------------------------
function workflow(lang) {
  const zh = lang === 'zh'
  const t = zh
    ? {
        eyebrow: '任务生命周期  /  TASK LIFECYCLE',
        title1: '一次调用，',
        title2: '直到拿到结果。',
        sub: '从 Codex 委派到 DSH 执行：全程通过同一个本机桥接器完成。',
        steps: ['委派', '准备 worker', '执行', '收取'],
        titles: ['Codex 发起委派', '桥接器准备 worker', 'DSH 执行任务', 'Codex 收取结果'],
        bodies: [
          ['一次性任务用 dsh_task；', '并行任务用 dsh_spawn 发起。'],
          ['解析项目、模型、任务类型，', '以及可选的权限档位。'],
          ['提示词、工具与验收标准', '由桥接器管理的会话执行。'],
          ['dsh_wait / dsh_result 返回', '答复、用量与改动文件。'],
        ],
        code: ['dsh_spawn({ task_name, cwd })', 'permission: "workspace-write"', 'prompt → tools → acceptance', 'dsh_wait → status: "done"'],
        approvalEyebrow: '审批回路  /  APPROVAL LOOP',
        approvalLines: ['需要审批时暂停，', '绝不静默放行。'],
        approvalBody: ['桥接器把待决请求交回 Codex，', 'worker 保持等待；收到决定后', '才继续，或拒绝这次工具调用。'],
        nodeLabels: ['DSH', 'BRIDGE', 'CODEX', 'DSH'],
        nodeTitles: ['需要审批', '暂停 worker', '调用方决定', '执行决定'],
        nodeCaptions: ['DSH 提出工具审批请求', '向调用方报告 waiting_approval', '先列出待决审批', '允许一次，或拒绝'],
        outcome1: 'allow-once → 执行工具',
        outcome2: 'reject → 拒绝工具',
        decisionCode: 'dsh_decide_approval',
        footnote: '仅监听本机回环地址  ·  每次安装独立令牌  ·  审批决定写入审计',
      }
    : {
        eyebrow: 'TASK LIFECYCLE  /  HOW A CALL FLOWS',
        title1: 'From one call to ',
        title2: 'a finished result.',
        sub: 'Codex delegates, the bridge routes, DeepSeek Harness executes, and the answer comes back.',
        steps: ['DELEGATE', 'ROUTE', 'EXECUTE', 'COLLECT'],
        titles: ['Codex asks', 'Bridge prepares', 'DSH executes', 'Codex collects'],
        bodies: [
          ['One-shot tasks use dsh_task;', 'dsh_spawn starts parallel workers.'],
          ['Resolve project, model, task type', 'and optional permission preset.'],
          ['Prompt, tools and acceptance run', 'in a bridge-managed DSH session.'],
          ['dsh_wait / dsh_result returns the', 'answer, usage and changed files.'],
        ],
        code: ['dsh_spawn({ task_name, cwd })', 'permission: "workspace-write"', 'prompt → tools → acceptance', 'dsh_wait → status: "done"'],
        approvalEyebrow: 'APPROVAL LOOP  /  HUMAN-IN-THE-LOOP',
        approvalLines: ['Paused for approval,', 'never silently allowed.'],
        approvalBody: ['The bridge hands the pending request', 'back to Codex. The worker waits until', 'a decision resumes or rejects the call.'],
        nodeLabels: ['DSH', 'BRIDGE', 'CODEX', 'DSH'],
        nodeTitles: ['Approval needed', 'Pauses worker', 'Caller decides', 'Outcome applied'],
        nodeCaptions: ['DSH raises a tool request', 'reported to the caller', 'lists pending approvals', 'one tool call only'],
        outcome1: 'allow-once → tool runs',
        outcome2: 'reject → tool denied',
        decisionCode: 'dsh_decide_approval',
        footnote: 'Loopback only  ·  per-install token  ·  every decision is audited',
      }
  const W = 1600
  const H = 952
  const pieces = []
  const glows = `<circle cx="1400" cy="40" r="520" fill="url(#glowBlue)"/><circle cx="220" cy="640" r="470" fill="url(#glowCyan)"/><circle cx="1080" cy="940" r="360" fill="url(#glowViolet)"/>`

  // Header
  pieces.push(dot(78, 67, 6, MINT))
  pieces.push(T(94, 73, t.eyebrow, { size: 15.5, fill: '#70d8ff', weight: 750, spacing: 2.0 }))
  pieces.push(`<text x="64" y="142" font-family="${FONT}" font-size="${zh ? 64 : 66}" font-weight="800" letter-spacing="${zh ? -1 : -1.9}" fill="${INK}">${esc(t.title1)}<tspan fill="url(#accent)">${esc(t.title2)}</tspan></text>`)
  pieces.push(T(66, 194, t.sub, { size: zh ? 25 : 24, fill: BODY }))

  // Four stage cards
  const accents = [CYAN, BLUE, MINT, VIOLET]
  const icons = ['terminal', 'routes', 'play', 'collect']
  const startY = 250
  const cardW = 332
  const cardH = 244
  t.titles.forEach((title, i) => {
    const x = 64 + i * 380
    const c = accents[i]
    pieces.push(`<g filter="url(#softShadow)">${R(x, startY, cardW, cardH, 24, '#0f1e33', '#274563', 1.5)}</g>`)
    pieces.push(T(x + 24, startY + 38, `${zh ? '步骤' : 'STEP'} 0${i + 1}  ·  ${t.steps[i]}`, { size: 14, fill: c, weight: 750, spacing: 1.4 }))
    pieces.push(iconBox(icons[i], x + cardW - 68, startY + 24, 44, c))
    pieces.push(T(x + 24, startY + 101, title, { size: zh ? 28.5 : 29, weight: 750, fill: '#f1f8ff' }))
    pieces.push(T(x + 24, startY + 140, t.bodies[i][0], { size: zh ? 19 : 18.5, fill: BODY }))
    pieces.push(T(x + 24, startY + 168, t.bodies[i][1], { size: zh ? 19 : 18.5, fill: BODY }))
    pieces.push(R(x + 22, startY + 188, cardW - 44, 38, 10, '#09182a', '#263f5a', 1.2))
    pieces.push(dot(x + 38, startY + 207, 3.5, c))
    pieces.push(T(x + 50, startY + 212, t.code[i], { size: i === 0 || i === 1 ? 14.3 : 15, mono: true, fill: c }))
    if (i < 3) pieces.push(L(x + cardW + 7, startY + 120, x + cardW + 38, startY + 120, '#4b9aff', 3, 'marker-end="url(#arrBlue)"'))
  })

  // Approval band
  const bandY = 542
  pieces.push(R(64, bandY, 1472, 324, 28, '#0e1d31', '#2a4968', 1.5))
  pieces.push(R(94, bandY + 30, 4, 52, 2, AMBER))
  pieces.push(iconBox('shield', 110, bandY + 22, 40, AMBER, '#1e2a38'))
  pieces.push(T(164, bandY + 49, t.approvalEyebrow, { size: 14.5, fill: AMBER, weight: 750, spacing: 1.5 }))
  pieces.push(T(94, bandY + 109, t.approvalLines[0], { size: zh ? 32 : 30.5, weight: 760, fill: '#f4f9ff' }))
  pieces.push(T(94, bandY + 150, t.approvalLines[1], { size: zh ? 32 : 30.5, weight: 760, fill: '#ffd58d' }))
  t.approvalBody.forEach((line, i) => pieces.push(T(95, bandY + 198 + i * 27, line, { size: zh ? 18.5 : 18.2, fill: '#9bb4cf' })))

  const nodeColors = [AMBER, BLUE, CYAN, MINT]
  const nodeX = [470, 736, 1002, 1268]
  const nodeW = 230
  const nodeY = 590
  const nodeH = 228
  nodeX.forEach((x, i) => {
    const c = nodeColors[i]
    pieces.push(R(x, nodeY, nodeW, nodeH, 19, '#12263c', '#2a4a67', 1.4))
    pieces.push(R(x + 18, nodeY + 20, 5, 18, 2.5, c))
    pieces.push(T(x + 32, nodeY + 34, t.nodeLabels[i], { size: 13.5, fill: c, weight: 750, spacing: 1.6 }))
    pieces.push(icon(i === 0 || i === 3 ? 'shield' : i === 1 ? 'routes' : 'review', x + nodeW - 46, nodeY + 19, 24, c))
    pieces.push(T(x + 20, nodeY + 80, t.nodeTitles[i], { size: zh ? 24 : 23, weight: 740, fill: '#eff7ff' }))
    if (i === 0) {
      pieces.push(pill(x + 18, nodeY + 112, 194, 38, 'approval/request', { fill: '#09182a', stroke: '#3d4e64', color: '#ffd58d', size: 14.5, mono: true, weight: 600, r: 10 }))
      pieces.push(T(x + 20, nodeY + 184, t.nodeCaptions[0], { size: zh ? 15.5 : 14.5, fill: '#88a7c5' }))
    } else if (i === 1) {
      pieces.push(pill(x + 18, nodeY + 112, 194, 38, 'waiting_approval', { fill: '#09182a', stroke: '#3a5370', color: '#8fd9ff', size: 14.5, mono: true, weight: 600, r: 10 }))
      pieces.push(T(x + 20, nodeY + 184, t.nodeCaptions[1], { size: zh ? 15 : 14.5, fill: '#88a7c5' }))
    } else if (i === 2) {
      pieces.push(T(x + 20, nodeY + 116, t.decisionCode, { size: 14, mono: true, fill: '#8fdcff', weight: 600 }))
      pieces.push(pill(x + 18, nodeY + 134, 112, 32, 'allow-once', { fill: '#102f31', stroke: '#2b7368', color: '#7af2c9', size: 14.5, mono: true, weight: 650, r: 10 }))
      pieces.push(pill(x + 138, nodeY + 134, 76, 32, 'reject', { fill: '#341d2a', stroke: '#7a3f52', color: '#ff9aad', size: 14.5, mono: true, weight: 650, r: 10 }))
      pieces.push(T(x + 20, nodeY + 198, t.nodeCaptions[2], { size: zh ? 15 : 14.5, fill: '#88a7c5' }))
    } else {
      pieces.push(T(x + 20, nodeY + 117, t.outcome1, { size: 14.3, mono: true, fill: '#72ecc3' }))
      pieces.push(T(x + 20, nodeY + 149, t.outcome2, { size: 14.3, mono: true, fill: '#ff98ab' }))
      pieces.push(T(x + 20, nodeY + 198, t.nodeCaptions[3], { size: zh ? 15 : 14.5, fill: '#88a7c5' }))
    }
    if (i < 3) pieces.push(L(x + nodeW + 5, nodeY + 110, nodeX[i + 1] - 6, nodeY + 110, '#4a9dff', 2.8, 'marker-end="url(#arrBlue)"'))
  })

  // Footer
  pieces.push(icon('shield', 66, 906, 22, MINT))
  pieces.push(T(98, 924, t.footnote, { size: zh ? 18 : 17.5, fill: '#8daac8' }))

  return frame(W, H, zh ? 'dsh-codex-subagent 任务生命周期与审批回路' : 'dsh-codex-subagent task lifecycle and approval loop',
    zh ? '四个阶段：Codex 委派、桥接器选择项目模型与权限、DSH 执行、Codex 收取结果。需要审批时 worker 暂停并由 Codex 侧作出决定。' : 'Four stages — delegate, route, execute, collect. When a tool needs approval, the worker pauses and Codex decides whether to allow once or reject.',
    pieces.join('\n  '), glows)
}

// ---------------------------------------------------------------------------
// 3. Native DSH settings illustration
// ---------------------------------------------------------------------------
function settings(lang) {
  const zh = lang === 'zh'
  const t = zh
    ? {
        eyebrow: 'DSH 原生设置页  /  由实时目录驱动',
        title1: '在 DSH 设置里点选，',
        title2: '不用手写 YAML。',
        sub: '设置 → Codex Subagent：提供方、模型、推理强度、项目与币种都有现成选项，无需输入模型 ID。',
        windowTitle: 'DSH  /  设置  /  Codex Subagent',
        saved: '已保存  ·  热重载',
        routing: '模型路由',
        routingSub: '选择器直接读取 DSH 的模型与提供方实时目录。',
        modes: ['自动', '手动', '严格', '关闭'],
        labels: ['规划模型', '主执行模型', '推理强度'],
        selects: ['从 DSH 模型目录选择', '从 DSH 模型目录选择', '仅列出模型支持的档位'],
        routesLabel: '按任务类型分流',
        routes: ['coding', 'documentation', 'ui', 'review', 'research', 'complex'],
        routingNote1: '不允许手写模型 ID：每个值都来自实时目录',
        routingNote2: '或固定的选项列表。',
        bridge: '桥接与审批',
        bridgeSub: '把控制权留在 DSH 与 Codex。',
        toggles: ['启用桥接', '在输入框旁显示任务入口', '将审批请求路由至 Codex'],
        bridgeNote: '保存后热重载插件，无需为修改配置重启。',
        budget: '预算与护栏',
        budgetSub: '用选择器设定币种与限额。',
        currency: '币种',
        fromList: '从列表选择',
        daily: '每日限额',
        perTask: '单任务限额',
        noLimit: '不限额',
        budgetNote: '币种选项来自标准列表。',
        footnote: '修改经 configEditor 校验修订号后保存，并热重载插件；不会覆盖别处的并发编辑。',
      }
    : {
        eyebrow: 'NATIVE DSH SETTINGS  /  CATALOG-DRIVEN',
        title1: 'Configure in DSH, ',
        title2: 'not in YAML.',
        sub: 'Settings → Codex Subagent. Providers, models, reasoning efforts, projects and currencies come from live catalogs or fixed lists.',
        windowTitle: 'DSH  /  Settings  /  Codex Subagent',
        saved: 'Saved  ·  hot-reloaded',
        routing: 'Model routing',
        routingSub: 'Selectors read from the live DSH model and provider catalogs.',
        modes: ['Auto', 'Manual', 'Strict', 'Off'],
        labels: ['Planner model', 'Main executor', 'Reasoning effort'],
        selects: ['Choose from DSH model catalog', 'Choose from DSH model catalog', 'Only model-supported levels'],
        routesLabel: 'Routes by task type',
        routes: ['coding', 'documentation', 'ui', 'review', 'research', 'complex'],
        routingNote1: 'No hand-typed model IDs: every value comes from a live',
        routingNote2: 'catalog or a fixed option list.',
        bridge: 'Bridge & approvals',
        bridgeSub: 'Keep control in DSH and Codex.',
        toggles: ['Enable bridge', 'Show task link beside composer', 'Route DSH approvals to Codex'],
        bridgeNote: 'Changes hot-reload the plugin — no restart to edit.',
        budget: 'Budget & guardrails',
        budgetSub: 'Pick a currency, then set optional limits.',
        currency: 'Currency',
        fromList: 'Select from list',
        daily: 'Daily limit',
        perTask: 'Per-task limit',
        noLimit: 'No limit',
        budgetNote: 'Currency options come from the standard list.',
        footnote: 'Edits go through configEditor with an optimistic revision check, then hot-reload the plugin — concurrent changes are never overwritten.',
      }
  const W = 1600
  const H = 1000
  const pieces = []
  const glows = `<circle cx="1410" cy="50" r="540" fill="url(#glowBlue)"/><circle cx="150" cy="760" r="470" fill="url(#glowCyan)"/><circle cx="1050" cy="990" r="380" fill="url(#glowViolet)"/>`
  const clipDef = '<clipPath id="windowClip"><rect x="64" y="232" width="1472" height="680" rx="28"/></clipPath>'

  // Header
  pieces.push(icon('sliders', 68, 49, 28, CYAN))
  pieces.push(T(112, 73, t.eyebrow, { size: 15.5, fill: '#70d8ff', weight: 750, spacing: 2.0 }))
  pieces.push(`<text x="64" y="142" font-family="${FONT}" font-size="${zh ? 62 : 66}" font-weight="800" letter-spacing="${zh ? -0.8 : -1.9}" fill="${INK}">${esc(t.title1)}<tspan fill="url(#accent)">${esc(t.title2)}</tspan></text>`)
  pieces.push(T(66, 193, t.sub, { size: zh ? 24 : 22.5, fill: BODY }))

  // Window chrome
  pieces.push(`<g filter="url(#shadow)">${R(64, 232, 1472, 680, 28, '#0b1729', '#2a4868', 1.6)}</g>`)
  pieces.push(`<g clip-path="url(#windowClip)">${R(64, 232, 1472, 58, 0, '#112239')}${L(64, 290, 1536, 290, '#243d5a', 1.4)}</g>`)
  pieces.push(dot(100, 261, 5.5, '#ff6b76', 0.9))
  pieces.push(dot(120, 261, 5.5, '#ffc45c', 0.9))
  pieces.push(dot(140, 261, 5.5, '#42d8a0', 0.9))
  pieces.push(T(166, 267, t.windowTitle, { size: 17, fill: '#a4bed9', weight: 550 }))
  pieces.push(pill(1280, 246, 232, 30, t.saved, { fill: '#102b2d', stroke: '#235e58', color: '#7ce8c0', size: 14.5, r: 15 }))

  // ----- Model routing card -----
  pieces.push(R(100, 316, 850, 566, 22, '#0f2037', '#294563', 1.5))
  pieces.push(iconBox('sliders', 130, 340, 48, CYAN, '#163557'))
  pieces.push(T(194, 374, t.routing, { size: 30, weight: 760, fill: '#f2f9ff' }))
  pieces.push(T(194, 404, t.routingSub, { size: zh ? 18 : 17, fill: '#8faaca' }))
  // Segmented control
  pieces.push(R(130, 430, 790, 54, 14, '#09172a', '#294563', 1.3))
  pieces.push(R(134, 434, 191.5, 46, 11, 'url(#accentBlue)', '#4a9bff', 1))
  t.modes.forEach((mode, i) => {
    const cx = 134 + 195.5 * i + 95.75
    pieces.push(`<text x="${cx}" y="${464}" text-anchor="middle" font-family="${FONT}" font-size="20" font-weight="${i === 0 ? 750 : 600}" fill="${i === 0 ? '#ffffff' : '#8faaca'}">${esc(mode)}</text>`)
  })
  // selector rows
  const rowTops = [514, 582, 650]
  const selectValues = t.selects
  rowTops.forEach((top, i) => {
    pieces.push(T(134, top + 30, t.labels[i], { size: zh ? 21 : 20.5, weight: 600, fill: '#dce9f7' }))
    pieces.push(R(536, top, 382, 46, 12, '#0a1a2d', '#2b4d70', 1.35))
    pieces.push(T(556, top + 30, selectValues[i], { size: zh ? 18.5 : 18, fill: '#8fb8de' }))
    pieces.push(`<path d="M892 ${top + 19}l5 5 5-5" fill="none" stroke="#6dcfff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`)
  })
  pieces.push(L(132, 712, 918, 712, '#213b57', 1.3))
  pieces.push(T(134, 744, t.routesLabel, { size: zh ? 19 : 18.5, weight: 650, fill: '#cfe2f5' }))
  const routeWidths = zh ? [70, 138, 58, 80, 92, 94] : [78, 150, 54, 78, 94, 92]
  let rx = 134
  t.routes.forEach((route, i) => {
    pieces.push(pill(rx, 758, routeWidths[i], 32, route, { fill: '#112b45', stroke: '#2d5577', color: '#9edcff', size: 15, mono: true, weight: 600, r: 10 }))
    rx += routeWidths[i] + 9
  })
  pieces.push(T(134, 832, t.routingNote1, { size: 16, fill: '#7f9dbc' }))
  pieces.push(T(134, 855, t.routingNote2, { size: 16, fill: '#7f9dbc' }))

  // ----- Bridge & approvals card -----
  pieces.push(R(980, 316, 520, 282, 22, '#0f2037', '#294563', 1.5))
  pieces.push(T(1010, 355, t.bridge, { size: 28, weight: 760, fill: '#f2f9ff' }))
  pieces.push(T(1010, 383, t.bridgeSub, { size: 17, fill: '#8faaca' }))
  const rowCenters = [426, 470, 514]
  t.toggles.forEach((label, i) => {
    const cy = rowCenters[i]
    pieces.push(T(1010, cy + 7, label, { size: zh ? 19.5 : 19, weight: 550, fill: '#d8e7f6' }))
    pieces.push(R(1410, cy - 15, 56, 30, 15, 'url(#accentBlue)', '#71b7ff', 1))
    pieces.push(dot(1451, cy, 11, '#ffffff'))
  })
  pieces.push(T(1010, 575, t.bridgeNote, { size: zh ? 15.5 : 15, fill: '#7d9dbc' }))

  // ----- Budget card -----
  pieces.push(R(980, 616, 520, 266, 22, '#0f2037', '#294563', 1.5))
  pieces.push(T(1010, 655, t.budget, { size: 28, weight: 760, fill: '#f2f9ff' }))
  pieces.push(T(1010, 682, t.budgetSub, { size: 17, fill: '#8faaca' }))
  pieces.push(T(1010, 729, t.currency, { size: zh ? 19.5 : 19, weight: 600, fill: '#d5e5f5' }))
  pieces.push(R(1174, 699, 336, 44, 12, '#0a1a2d', '#2b4d70', 1.35))
  pieces.push(T(1194, 728, t.fromList, { size: zh ? 18.5 : 18, fill: '#8fb8de' }))
  pieces.push('<path d="M1474 717l5 5 5-5" fill="none" stroke="#6dcfff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>')
  pieces.push(T(1010, 780, t.daily, { size: zh ? 18 : 16.5, fill: '#88a9c9' }))
  pieces.push(T(1246, 780, t.perTask, { size: zh ? 18 : 16.5, fill: '#88a9c9' }))
  pieces.push(R(1010, 791, 218, 44, 12, '#0a1a2d', '#2b4d70', 1.35))
  pieces.push(R(1246, 791, 224, 44, 12, '#0a1a2d', '#2b4d70', 1.35))
  pieces.push(T(1026, 819, t.noLimit, { size: zh ? 18.5 : 18, fill: '#7f9fbe' }))
  pieces.push(T(1262, 819, t.noLimit, { size: zh ? 18.5 : 18, fill: '#7f9fbe' }))
  pieces.push(T(1010, 860, t.budgetNote, { size: zh ? 15.5 : 15.5, fill: '#7b9bbb' }))

  // Footer
  pieces.push(`<g filter="url(#softShadow)">${R(78, 938, 26, 26, 13, '#123a34', '#2b8a76', 1.2)}</g>`)
  pieces.push('<path d="M85 951l4 4 8-9" fill="none" stroke="#6ff0c1" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>')
  pieces.push(T(116, 958, t.footnote, { size: zh ? 18 : 17.5, fill: '#8daac8' }))

  return frame(W, H, zh ? 'dsh-codex-subagent 的 DSH 原生设置页示意图' : 'Illustration of the dsh-codex-subagent settings page inside DSH',
    zh ? 'DSH 内的 Codex Subagent 设置页示意图，包含通过实时目录选择的模型路由、桥接与审批开关，以及预算控制。' : 'A stylized view of the Codex Subagent settings page inside DSH: catalog-backed model selectors, bridge and approval switches, and budget controls.',
    pieces.join('\n  '), glows.replace('</defs>', '</defs>') ).replace('</defs>', `${clipDef}</defs>`)
}

const files = {
  'architecture-en.svg': architecture('en'),
  'architecture-zh.svg': architecture('zh'),
  'workflow-en.svg': workflow('en'),
  'workflow-zh.svg': workflow('zh'),
  'settings-en.svg': settings('en'),
  'settings-zh.svg': settings('zh'),
}

for (const [name, svg] of Object.entries(files)) {
  writeFileSync(join(outDir, name), svg, 'utf8')
  console.log(`${name}: ${Buffer.byteLength(svg)} bytes`)
}
