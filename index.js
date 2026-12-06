import { ZenTaoClient, ROUTE_PREFIX } from './zentao.js';

const name = 'zentao-panel';

/** The route carrier, the trust fence guarding every route, and the tool registry. */
const inject = ['webServer', 'connection', 'tools', 'configEditor', 'approval'];

/** Connection-setting defaults applied when the user has not configured anything. */
const CONNECTION_DEFAULTS = {
  baseURL: '',
  account: '',
  password: '',
  allowWrites: false,
};

/**
 * Minimal Standard-Schema wrapper validated by the cordis runtime: fills
 * defaults and enforces field types without pulling in schemastery. Config
 * edits reload the plugin (non-volatile), which re-applies the connection.
 */
const Config = {
  '~standard': {
    version: 1,
    vendor: 'zentao-panel',
    validate(value) {
      const input = typeof value === 'object' && value !== null ? value : {};
      const out = { ...CONNECTION_DEFAULTS };
      if (typeof input.baseURL === 'string') out.baseURL = input.baseURL;
      if (typeof input.account === 'string') out.account = input.account;
      if (typeof input.password === 'string') out.password = input.password;
      if (typeof input.allowWrites === 'boolean') out.allowWrites = input.allowWrites;
      return { value: out };
    },
  },
};

const MAX_BODY_BYTES = 64 * 1024;
/** Option lists mirroring the ZenTao story form's lang lists (host side). */
const STORY_CATEGORIES = ['feature', 'interface', 'performance', 'safe', 'experience', 'improve', 'other'];
const STORY_SOURCES = ['customer', 'user', 'po', 'market', 'service', 'operation', 'support', 'competitor', 'partner', 'dev', 'tester', 'bug', 'forum', 'other'];
const STORY_PRIORITIES = ['1', '2', '3', '4'];
const MAX_PAGE_BUGS = 200;
/** Per-account tool call budget per process hour (write operations stay out of scope). */
const TOOL_RATE_LIMIT = { windowMs: 60 * 60 * 1000, max: 240 };

/** JSON response helper (no-store: bug data is live). */
function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(payload));
}

/** 405 with the route's supported methods. */
function sendMethodNotAllowed(res, allow) {
  res.statusCode = 405;
  res.setHeader('allow', allow);
  res.end();
}

/** Collect a bounded request body as UTF-8 text; null past the ceiling. */
async function readBoundedBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) {
      req.resume();
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

/** Parse one proxy-request body; null when malformed or oversized in shape. */
function parseProxyBody(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null) return null;
  if (typeof body.action !== 'string') return null;
  const args = body.args;
  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) return null;
  return { action: body.action, args: args ?? {} };
}

/** Bounded 5xx text for proxy/image failures; never echo credentials or tokens. */
function describeError(error) {
  const status = typeof error?.status === 'number' ? ` (HTTP ${error.status})` : '';
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('token') ? '禅道请求失败：认证信息异常' : `${message}${status}`;
}

/** Host half: proxy routes for the browser panel plus read-only agent tools. */
function apply(ctx, config) {
  const client = new ZenTaoClient();

  /** Push the resolved config snapshot into the client. */
  const snapshot = {
    baseURL: config.baseURL,
    account: config.account,
    password: config.password,
  };
  if (snapshot.baseURL && snapshot.account && snapshot.password) {
    try { client.configure(snapshot); } catch { /* surfaced through connection status */ }
  }

  /** Connection state for the panel (never includes the password). */
  const connectionStatus = () => ({
    configured: client.configured,
    baseURL: client.displayBase,
    account: client.credentials?.account ?? null,
    allowWrites: Boolean(config.allowWrites),
  });

  /** Sliding-window per-process rate limit for agent tool calls. */
  const callTimes = [];
  function toolBudgetExceeded() {
    const now = Date.now();
    while (callTimes.length > 0 && now - callTimes[0] > TOOL_RATE_LIMIT.windowMs) callTimes.shift();
    if (callTimes.length >= TOOL_RATE_LIMIT.max) return true;
    callTimes.push(now);
    return false;
  }

  /** One proxy action resolved against the ZenTao client. */
  async function runAction(action, args) {
    switch (action) {
      case 'connection':
        return { ok: true, connection: connectionStatus() };
      case 'saveConnection': {
        const candidate = { baseURL: String(args.baseURL ?? ''), account: String(args.account ?? ''), password: String(args.password ?? '') };
        // Prove the candidate credentials on a scratch client first; only then
        // commit them (and optionally persist) so a failed save never poisons
        // the working connection.
        const probe = new ZenTaoClient();
        try {
          probe.configure(candidate);
          await probe.token();
        } catch (error) {
          return { ok: false, code: 'login-failed', message: describeError(error) };
        }
        client.configure(candidate);
        // Persist the new connection through the host config editor when available.
        // `inherited` holds values from lower layers; keep them where the form left a field blank.
        const editor = ctx.configEditor;
        if (editor !== undefined && ctx.fiber?.entry !== undefined) {
          try {
            await editor.edit(ctx.fiber.entry, (current, inherited) => {
              const next = { ...inherited, ...current };
              next.baseURL = candidate.baseURL;
              next.account = candidate.account;
              next.allowWrites = Boolean(args.allowWrites);
              if (candidate.password !== '') next.password = candidate.password;
              return next;
            });
          } catch (error) {
            return { ok: false, code: 'save-failed', message: `连接已生效但配置保存失败：${describeError(error)}` };
          }
        }
        return { ok: true, connection: { ...connectionStatus(), allowWrites: Boolean(args.allowWrites) } };
      }
      case 'users': {
        if (!client.configured) return { ok: false, code: 'not-configured', message: '尚未配置禅道连接' };
        return { ok: true, users: await client.users() };
      }
      case 'products':
        return { ok: true, products: await client.products() };
      case 'productBugs': {
        const browseType = args.browseType === 'all' ? 'all' : 'unresolved';
        if (args.productId === 'all') {
          const page = await client.allProductBugs(browseType);
          return { ok: true, total: page.total, bugs: page.bugs.slice(0, MAX_PAGE_BUGS) };
        }
        const productId = Number(args.productId);
        if (!Number.isInteger(productId) || productId <= 0) return { ok: false, code: 'bad-request', message: 'productId 必须是正整数或 "all"' };
        const page = await client.productBugs(productId, browseType);
        return { ok: true, total: page.total, bugs: page.bugs.slice(0, MAX_PAGE_BUGS) };
      }
      case 'bug': {
        const bugId = Number(args.bugId);
        if (!Number.isInteger(bugId) || bugId <= 0) return { ok: false, code: 'bad-request', message: 'bugId 必须是正整数' };
        const detail = await client.bug(bugId);
        return { ok: true, ...detail };
      }
      case 'productStories': {
        const browseType = args.browseType === 'all' ? 'all' : 'unclosed';
        if (args.productId === 'all') {
          const page = await client.allProductStories(browseType);
          return { ok: true, total: page.total, stories: page.stories.slice(0, MAX_PAGE_BUGS) };
        }
        const productId = Number(args.productId);
        if (!Number.isInteger(productId) || productId <= 0) return { ok: false, code: 'bad-request', message: 'productId 必须是正整数或 "all"' };
        const page = await client.productStories(productId, browseType);
        return { ok: true, total: page.total, stories: page.stories.slice(0, MAX_PAGE_BUGS) };
      }
      case 'story': {
        const storyId = Number(args.storyId);
        if (!Number.isInteger(storyId) || storyId <= 0) return { ok: false, code: 'bad-request', message: 'storyId 必须是正整数' };
        const detail = await client.story(storyId);
        return { ok: true, ...detail };
      }
      case 'fileMeta': {
        const fileId = Number(args.fileId);
        if (!Number.isInteger(fileId) || fileId <= 0) return { ok: false, code: 'bad-request', message: 'fileId 必须是正整数' };
        return { ok: true, file: await client.fileMeta(fileId) };
      }
      case 'storyFormOptions': {
        const productId = Number(args.productId);
        if (!Number.isInteger(productId) || productId <= 0) return { ok: false, code: 'bad-request', message: 'productId 必须是正整数' };
        if (!client.configured) return { ok: false, code: 'not-configured', message: '尚未配置禅道连接' };
        // Modules, plans, and users are optional pickers: an instance may deny
        // them, in which case the form simply offers no choices. Reviewers
        // and branches come from the product itself and must load. Like the
        // web form, reviewers fall back to every user when the product has
        // none configured; only configured reviewers are preselected.
        const [meta, modules, plans, users] = await Promise.all([
          client.productMeta(productId),
          client.storyModules(productId).catch(() => []),
          client.productPlans(productId).catch(() => []),
          client.users().catch(() => []),
        ]);
        const reviewers = meta.reviewers.length > 0 ? meta.reviewers : users.map((user) => user.account);
        return { ok: true, reviewers, defaultReviewers: meta.reviewers, branches: meta.branches, modules, plans, users };
      }
      case 'createStory': {
        if (!client.configured) return { ok: false, code: 'not-configured', message: '尚未配置禅道连接' };
        if (!config.allowWrites) return { ok: false, code: 'writes-disabled', message: '写操作未启用：请在连接设置中开启「允许写操作」后保存' };
        const productId = Number(args.productId);
        if (!Number.isInteger(productId) || productId <= 0) return { ok: false, code: 'bad-request', message: 'productId 必须是正整数' };
        const title = String(args.title ?? '').trim();
        if (!title) return { ok: false, code: 'bad-request', message: '需求名称不能为空' };
        if (title.length > 255) return { ok: false, code: 'bad-request', message: '需求名称不能超过 255 个字符' };
        const needNotReview = args.needNotReview === true;
        const reviewer = Array.isArray(args.reviewer) ? args.reviewer.map(String).filter(Boolean) : [];
        if (!needNotReview && reviewer.length === 0) return { ok: false, code: 'bad-request', message: '请选择评审人，或勾选「不需要评审」' };
        if (args.estimate !== undefined && args.estimate !== '' && !(Number(args.estimate) >= 0)) return { ok: false, code: 'bad-request', message: '预计工时必须是不小于 0 的数字' };
        try {
          const detail = await client.createStory(productId, {
            title, reviewer, needNotReview,
            branch: args.branch, module: args.module, plan: args.plan, assignedTo: args.assignedTo,
            category: args.category, pri: args.pri, estimate: args.estimate,
            source: args.source, sourceNote: args.sourceNote, mailto: args.mailto, keywords: args.keywords,
            draft: args.draft === true, spec: args.spec, verify: args.verify,
          });
          return { ok: true, ...detail };
        } catch (error) {
          return { ok: false, code: 'write-failed', message: describeError(error) };
        }
      }
      case 'draftStory': {
        if (!client.configured) return { ok: false, code: 'not-configured', message: '尚未配置禅道连接' };
        const productId = Number(args.productId);
        if (!Number.isInteger(productId) || productId <= 0) return { ok: false, code: 'bad-request', message: 'productId 必须是正整数' };
        const title = String(args.title ?? '').trim();
        if (!title) return { ok: false, code: 'bad-request', message: '需求名称不能为空' };
        const notes = [];
        const clean = (value, max) => String(value ?? '').trim().slice(0, max);
        const draft = {
          productId,
          title: clean(title, 255),
          spec: clean(args.spec, 20000),
          verify: clean(args.verify, 20000),
          category: STORY_CATEGORIES.includes(args.category) ? args.category : 'feature',
          pri: STORY_PRIORITIES.includes(String(args.pri)) ? String(args.pri) : '3',
          estimate: args.estimate == null || args.estimate === '' ? '' : String(Number(args.estimate)),
          source: '',
          sourceNote: clean(args.sourceNote, 500),
          keywords: clean(args.keywords, 255),
          assignedTo: '',
          reviewer: [],
          mailto: [],
          module: null,
          plan: null,
          branch: args.branch != null && args.branch !== '' ? Number(args.branch) : null,
          needNotReview: args.needNotReview === true,
        };
        if (args.estimate != null && args.estimate !== '' && !Number.isFinite(Number(args.estimate))) notes.push('预计工时不是数字，已忽略');
        if (args.source) {
          if (STORY_SOURCES.includes(args.source)) draft.source = args.source;
          else notes.push(`来源「${String(args.source)}」不在可选列表，已忽略`);
        }
        const users = await client.users().catch(() => []);
        const findUser = query => {
          const key = String(query ?? '').trim();
          if (!key) return null;
          return users.find(user => user.account === key)
            ?? users.find(user => user.realname === key)
            ?? users.find(user => user.realname && user.realname.includes(key))
            ?? null;
        };
        const resolveList = (value, label) => {
          if (!Array.isArray(value)) return [];
          const matched = [];
          for (const item of value) {
            const user = findUser(item);
            if (user) matched.push(user.account);
            else notes.push(`${label}「${String(item)}」未匹配到账号，请在面板中手动选择`);
          }
          return [...new Set(matched)];
        };
        draft.assignedTo = resolveList([args.assignedTo], '指派给')[0] ?? '';
        draft.reviewer = resolveList(args.reviewer, '评审人');
        draft.mailto = resolveList(args.mailto, '抄送给');
        const modules = await client.storyModules(productId).catch(() => []);
        if (args.module != null && args.module !== '') {
          const wanted = String(args.module);
          const match = modules.find(item => String(item.id) === wanted)
            ?? modules.find(item => item.name === wanted)
            ?? modules.find(item => item.name.includes(wanted));
          if (match) draft.module = match.id;
          else notes.push(`模块「${wanted}」未匹配到，请在面板中手动选择`);
        }
        const plans = await client.productPlans(productId).catch(() => []);
        if (args.plan != null && args.plan !== '') {
          const wanted = String(args.plan);
          const match = plans.find(item => String(item.id) === wanted)
            ?? plans.find(item => item.title === wanted)
            ?? plans.find(item => item.title.includes(wanted));
          if (match) draft.plan = match.id;
          else notes.push(`计划「${wanted}」未匹配到，请在面板中手动选择`);
        }
        let productName = '';
        try { productName = (await client.productMeta(productId)).name; } catch { /* the card falls back to the id */ }
        return { ok: true, draft: { ...draft, productName }, notes };
      }
      // --- Write operations (guarded by the allowWrites switch) ---
      case 'write': {
        if (!client.configured) return { ok: false, code: 'not-configured', message: '尚未配置禅道连接' };
        if (!config.allowWrites) return { ok: false, code: 'writes-disabled', message: '写操作未启用：请在连接设置中开启「允许写操作」后保存' };
        const kind = args.kind === 'story' ? 'story' : args.kind === 'bug' ? 'bug' : null;
        const recordId = Number(args.id);
        if (!kind || !Number.isInteger(recordId) || recordId <= 0) return { ok: false, code: 'bad-request', message: 'kind 必须是 bug 或 story，id 必须是正整数' };
        const op = String(args.op ?? '');
        const comment = typeof args.comment === 'string' ? args.comment.trim() : '';
        const requireCommentFor = new Set(['resolve', 'close', 'activate']);
        if (requireCommentFor.has(op) && !comment) return { ok: false, code: 'bad-request', message: '该操作需要填写备注说明原因' };
        try {
          let snapshot;
          if (kind === 'bug') {
            if (op === 'assign') {
              const assignedTo = String(args.assignedTo ?? '').trim();
              if (!assignedTo) return { ok: false, code: 'bad-request', message: 'assign 需要 assignedTo 账号' };
              snapshot = await client.assignBug(recordId, assignedTo, comment || undefined);
            } else if (op === 'resolve') {
              snapshot = await client.resolveBug(recordId, {
                resolution: String(args.resolution ?? 'fixed'),
                duplicateBug: args.duplicateBug !== undefined ? Number(args.duplicateBug) : undefined,
                comment,
              });
            } else if (op === 'close') {
              snapshot = await client.closeBug(recordId, comment);
            } else if (op === 'activate') {
              snapshot = await client.activateBug(recordId, { assignedTo: args.assignedTo ? String(args.assignedTo).trim() : undefined, comment });
            } else if (op === 'comment') {
              await client.addComment('bug', recordId, comment);
              snapshot = null;
            } else {
              return { ok: false, code: 'bad-request', message: `未知 Bug 操作：${op}` };
            }
          } else {
            if (op === 'assign') {
              const assignedTo = String(args.assignedTo ?? '').trim();
              if (!assignedTo) return { ok: false, code: 'bad-request', message: 'assign 需要 assignedTo 账号' };
              snapshot = await client.assignStory(recordId, assignedTo, comment || undefined);
            } else if (op === 'close') {
              snapshot = await client.closeStory(recordId, { closedReason: String(args.closedReason ?? 'done'), comment });
            } else if (op === 'activate') {
              snapshot = await client.activateStory(recordId, { assignedTo: args.assignedTo ? String(args.assignedTo).trim() : undefined, comment });
            } else if (op === 'comment') {
              await client.addComment('story', recordId, comment);
              snapshot = null;
            } else {
              return { ok: false, code: 'bad-request', message: `未知需求操作：${op}` };
            }
          }
          return { ok: true, snapshot };
        } catch (error) {
          return { ok: false, code: 'write-failed', message: describeError(error) };
        }
      }
      default:
        return { ok: false, code: 'unknown-action', message: `未知操作：${action}` };
    }
  }

  // --- Browser proxy routes (behind the connection trust fence) ---

  /** Answer an untrusted/unauthenticated request; true when it was rejected. */
  const rejected = (req, res) => {
    const rejection = ctx.connection.requestRejection(req);
    if (rejection === undefined) return false;
    res.statusCode = rejection;
    res.end();
    return true;
  };

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PREFIX,
    handler: async (req, res) => {
      if (rejected(req, res)) return;
      if (req.method !== 'POST') {
        sendMethodNotAllowed(res, 'POST');
        return;
      }
      if (String(req.headers['content-type']).split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
        sendJson(res, 415, { ok: false, code: 'unsupported-media-type', message: 'content-type 必须是 application/json' });
        return;
      }
      let text;
      try {
        text = await readBoundedBody(req);
      } catch {
        sendJson(res, 400, { ok: false, code: 'bad-request', message: '请求体不可读' });
        return;
      }
      if (text === null) {
        sendJson(res, 413, { ok: false, code: 'payload-too-large', message: '请求体过大' });
        return;
      }
      const parsed = parseProxyBody(text);
      if (parsed === null) {
        sendJson(res, 400, { ok: false, code: 'bad-request', message: '请求体必须是 { action, args? } JSON' });
        return;
      }
      try {
        sendJson(res, 200, await runAction(parsed.action, parsed.args));
      } catch (error) {
        sendJson(res, 502, { ok: false, code: 'upstream-failed', message: describeError(error) });
      }
    },
  }), 'zentao-panel: POST /zentao-api');

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: `${ROUTE_PREFIX}/file/`,
    handler: async (req, res) => {
      if (rejected(req, res)) return;
      if (req.method !== 'GET') {
        sendMethodNotAllowed(res, 'GET');
        return;
      }
      const id = new URL(String(req.url), 'http://localhost').pathname.slice(ROUTE_PREFIX.length + '/file/'.length);
      if (!/^\d+$/.test(id)) {
        sendJson(res, 400, { ok: false, code: 'bad-request', message: '文件 ID 必须是数字' });
        return;
      }
      const meta = await client.fileMeta(id).catch(() => null);
      const ext = meta?.extension ? String(meta.extension).replace(/[^A-Za-z0-9]/g, '').slice(0, 8) : '';
      const kind = ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'gif' || ext === 'webp' || ext === 'bmp' ? 'preview' : 'download';
      try {
        const file = kind === 'preview'
          ? await client.getBinary(`/files/${id}/preview?fileID=${id}`)
          : await client.getBinary(`/files/${id}/download`);
        res.statusCode = 200;
        res.setHeader('content-type', file.contentType);
        res.setHeader('cache-control', 'private, max-age=600');
        if (file.fileName) res.setHeader('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.fileName)}`);
        res.end(file.bytes);
      } catch (error) {
        sendJson(res, 502, { ok: false, code: 'upstream-failed', message: describeError(error) });
      }
    },
  }), 'zentao-panel: GET /zentao-api/file/<id>');

  // --- Slash commands: pull records into the chat surface without a model turn ---

  /** One-line record heading shared by command output and chat text. */
  const recordLine = (kind, record) => {
    const tag = kind === 'story' ? 'Story' : 'Bug';
    const status = [record.status, record.stage].filter(Boolean).join('/');
    const who = record.assignedTo ? ` @${record.assignedTo}` : '';
    return `#${record.id} [${tag}] ${record.title} — ${status}${who}`;
  };

  /** Resolve a bare input to a bug or story and return a bounded plain-text summary. */
  async function describeRecord(rawInput) {
    const parts = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) {
      return { ok: false, text: '用法：/zentao <编号> 或 /zentao bug <编号> / /zentao story <编号>' };
    }
    let kind = null;
    let idText = parts[0];
    if (parts[0] === 'bug' || parts[0] === 'story') {
      kind = parts[0];
      idText = parts[1] ?? '';
    }
    const id = Number(idText);
    if (!Number.isInteger(id) || id <= 0) {
      return { ok: false, text: '编号必须是正整数，例如 /zentao 3312' };
    }
    if (!client.configured) return { ok: false, text: '尚未配置禅道连接，请先在禅道面板里填写地址、账号和密码。' };

    const tryKind = async (k) => (k === 'story' ? client.story(id) : client.bug(id));
    const attempts = kind === null ? ['bug', 'story'] : [kind];
    let lastError = null;
    for (const k of attempts) {
      try {
        const detail = await tryKind(k);
        const record = k === 'story' ? detail.story : detail.bug;
        if (!record || Number(record.id) !== id) continue;
        const files = Array.isArray(detail.richFiles) ? detail.richFiles.length : 0;
        const lines = [
          recordLine(k, record),
          `产品 #${record.product ?? '-'} · 优先级 ${record.pri ?? '-'}${record.severity ? ` · 严重程度 ${record.severity}` : ''}`,
          `创建 ${record.openedBy ?? '-'} / 指派 ${record.assignedTo ?? '-'}`,
        ];
        if (files > 0) lines.push(`附件与内嵌图片 ${files} 个`);
        const body = k === 'story' ? (record.spec ?? '') : (record.steps ?? '');
        const plain = String(body).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
        if (plain) lines.push(`摘要：${plain.slice(0, 240)}${plain.length > 240 ? '…' : ''}`);
        return {
          ok: true, text: lines.join('\n'),
          card: { view: 'record', entity: k, record: commandRecord(record), summary: `${plain.slice(0, 240)}${plain.length > 240 ? '…' : ''}`, fileCount: files },
        };
      } catch (error) {
        lastError = error;
      }
    }
    return { ok: false, text: `未找到 #${id}：${describeError(lastError)}` };
  }

  /** Only public summary fields belong in durable command results. */
  const commandRecord = (record) => ({
    id: record.id,
    title: record.title ?? '',
    product: record.product ?? null,
    status: record.status ?? null,
    stage: record.stage ?? null,
    severity: record.severity ?? null,
    pri: record.pri ?? null,
    assignedTo: record.assignedTo ?? null,
  });

  // CommandResult accepts text only. Store versioned JSON there so the
  // commandview can reconstruct cards on reload without a new event type.
  const commandResult = (result) => result.ok
    ? { kind: 'success', text: JSON.stringify({ format: 'zentao.command', version: 1, ...result.card }) }
    : { kind: 'error', text: result.text };

  /** My unfinished work across all visible products, bounded to a short digest. */
  async function describeMine() {
    if (!client.configured) return { ok: false, text: '尚未配置禅道连接，请先在禅道面板里填写地址、账号和密码。' };
    const account = client.credentials?.account ?? '';
    if (!account) return { ok: false, text: '当前连接没有账号信息。' };
    const results = await Promise.allSettled([
      client.allProductBugs('unresolved'),
      client.allProductStories('unclosed'),
    ]);
    if (results.every((result) => result.status === 'rejected')) {
      return { ok: false, text: `禅道查询失败：${describeError(results[0].reason)}` };
    }
    const complete = (result) => result.status === 'fulfilled'
      && !result.value.failedProductIds?.length && !result.value.incompleteProductIds?.length;
    const warnings = results.flatMap((result, index) => {
      const label = index === 0 ? 'Bug' : '需求';
      if (result.status === 'rejected') return [`${label}：${describeError(result.reason)}`];
      return complete(result) ? [] : [`${label}：部分产品读取失败或列表未取全，当前仅显示已读取的记录，完整数量未知。`];
    });
    const bugs = results[0].status === 'fulfilled' ? results[0].value.bugs : [];
    const stories = results[1].status === 'fulfilled' ? results[1].value.stories : [];
    const mine = (rows) => rows.filter((r) => r.assignedTo === account || r.openedBy === account);
    const myBugs = mine(bugs);
    const myStories = mine(stories);
    return {
      ok: true,
      card: {
        view: 'mine', account,
        bugTotal: complete(results[0]) ? myBugs.length : null,
        storyTotal: complete(results[1]) ? myStories.length : null,
        bugs: myBugs.slice(0, 50).map(commandRecord),
        stories: myStories.slice(0, 50).map(commandRecord),
        warnings,
      },
    };
  }

  ctx.inject(['commands'], (child) => {
    child.effect(() => child.commands.register({
      name: 'zentao',
      description: '查看禅道 Bug 或研发需求的摘要（不产生模型消息）',
      input: { hint: '<bugID|storyID>' },
      handler: async ({ rawInput }) => {
        if (toolBudgetExceeded()) return { kind: 'error', text: '禅道命令调用过于频繁，请稍后再试' };
        const result = await describeRecord(rawInput);
        return commandResult(result);
      },
    }), 'zentao-panel: command zentao');

    child.effect(() => child.commands.register({
      name: 'zentao-mine',
      description: '汇总我名下未完成的禅道 Bug 与需求',
      handler: async () => {
        if (toolBudgetExceeded()) return { kind: 'error', text: '禅道命令调用过于频繁，请稍后再试' };
        const result = await describeMine();
        return commandResult(result);
      },
    }), 'zentao-panel: command zentao-mine');
    child.effect(() => child.commands.register({
      name: 'zentao-help',
      description: '查看禅道面板的使用说明（不产生模型消息）',
      handler: () => ({ kind: 'success', text: JSON.stringify({ format: 'zentao.command', version: 1, view: 'help' }) }),
    }), 'zentao-panel: command zentao-help');
  });

  // --- System prompt section: tell the agent what this data source is for ---

  ctx.inject(['systemPrompt'], (child) => {
    child.effect(() => child.systemPrompt.section({
      name: 'tool:zentao-panel',
      order: 120,
      text: [
        'ZenTao (禅道) 缺陷与需求数据可以通过 zentao_* 工具读取：',
        '- zentao_products 取得产品 id；zentao_bugs / zentao_stories 按产品列表；zentao_bug / zentao_story 读单条详情（含复现步骤、验收标准与附件 id）。',
        '- 用户想提研发需求时：zentao_draft_story 生成草稿卡（只读，面板表单会预填，由用户确认保存）；用户明确要求直接创建时用 zentao_create_story（真实写入，需用户在审批卡中确认）。',
        '- 指派、解决、关闭、激活等其他写操作只能在禅道面板里由用户确认执行，不能声称已经修改了工单。',
        '- 需要展示工单内容时优先读详情，把长文本概括后回答；不要一次拉取全部产品。',
      ].join('\n'),
    }), 'zentao-panel: prompt section');
  });

  // --- Agent tools: one operation, same client, read-only ---

  const renderJson = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }];
  const presentCall = (title) => () => ({ card: 'generic', kind: 'read', title });

  ctx.effect(() => ctx.tools.register({
    name: 'zentao_connection',
    description: '查看禅道面板的连接状态：已配置的服务器地址、账号、是否允许写操作。配置在面板的连接设置里维护。',
    parameters: {},
    output: { schema: { description: '禅道连接状态' }, render: renderJson },
    async execute() {
      if (toolBudgetExceeded()) throw new Error('禅道工具调用超出本小时限额，请稍后再试');
      const result = runAction('connection', {});
      return result;
    },
    presentCall: presentCall('Check ZenTao connection'),
    isConcurrencySafe: () => true,
  }), 'zentao-panel: tool zentao_connection');

  ctx.effect(() => ctx.tools.register({
    name: 'zentao_products',
    description: '列出禅道上当前账号可见的全部产品（id、名称、代号、状态）。查询禅道 Bug 前先调用本工具获取产品列表。',
    parameters: {},
    output: { schema: { description: '禅道产品列表查询结果' }, render: renderJson },
    async execute() {
      if (toolBudgetExceeded()) throw new Error('禅道工具调用超出本小时限额，请稍后再试');
      const result = await runAction('products', {});
      if (!result.ok) throw new Error(result.message);
      return result;
    },
    presentCall: presentCall('List ZenTao products'),
    isConcurrencySafe: () => true,
  }), 'zentao-panel: tool zentao_products');

  ctx.effect(() => ctx.tools.register({
    name: 'zentao_bugs',
    description: '列出一个禅道产品下的 Bug（默认未关闭），返回编号、标题、状态、严重程度、优先级、负责人等摘要字段。需要 productId；可选 browseType: "unresolved"(默认) 或 "all"。',
    parameters: {
      productId: { type: 'integer', description: '产品 ID，来自 zentao_products', required: true },
      browseType: { type: 'string', enum: ['unresolved', 'all'], description: '查询范围：未关闭或全部' },
    },
    output: { schema: { description: '禅道 Bug 列表查询结果' }, render: renderJson },
    async execute(args) {
      if (toolBudgetExceeded()) throw new Error('禅道工具调用超出本小时限额，请稍后再试');
      const result = await runAction('productBugs', args);
      if (!result.ok) throw new Error(result.message);
      return result;
    },
    presentCall: presentCall('List ZenTao bugs'),
    isConcurrencySafe: () => true,
  }), 'zentao-panel: tool zentao_bugs');

  ctx.effect(() => ctx.tools.register({
    name: 'zentao_bug',
    description: '读取一个禅道 Bug 的完整详情：描述与复现步骤（HTML）、状态流转字段，以及内嵌图片和正式附件的文件 ID 列表（embeddedFileIds）。之后可用 zentao_file 元数据接口确认文件名，或通过面板图片代理 /zentao-api/file/<fileId> 下载查看。',
    parameters: {
      bugId: { type: 'integer', description: 'Bug 编号', required: true },
    },
    output: { schema: { description: '禅道 Bug 详情' }, render: renderJson },
    async execute(args) {
      if (toolBudgetExceeded()) throw new Error('禅道工具调用超出本小时限额，请稍后再试');
      const result = await runAction('bug', args);
      if (!result.ok) throw new Error(result.message);
      return result;
    },
    presentCall: presentCall('Read ZenTao bug detail'),
    isConcurrencySafe: () => true,
  }), 'zentao-panel: tool zentao_bug');

  ctx.effect(() => ctx.tools.register({
    name: 'zentao_stories',
    description: '列出一个禅道产品下的研发需求（默认未关闭），返回编号、标题、状态、阶段、优先级、类型、负责人等摘要字段。需要 productId；可选 browseType: "unclosed"(默认) 或 "all"。',
    parameters: {
      productId: { type: 'integer', description: '产品 ID，来自 zentao_products', required: true },
      browseType: { type: 'string', enum: ['unclosed', 'all'], description: '查询范围：未关闭或全部' },
    },
    output: { schema: { description: '禅道研发需求列表查询结果' }, render: renderJson },
    async execute(args) {
      if (toolBudgetExceeded()) throw new Error('禅道工具调用超出本小时限额，请稍后再试');
      const result = await runAction('productStories', args);
      if (!result.ok) throw new Error(result.message);
      return result;
    },
    presentCall: presentCall('List ZenTao stories'),
    isConcurrencySafe: () => true,
  }), 'zentao-panel: tool zentao_stories');

  ctx.effect(() => ctx.tools.register({
    name: 'zentao_story',
    description: '读取一个禅道研发需求的完整详情：需求描述（spec，HTML）、验收标准（verify，HTML）、状态流转字段，以及内嵌图片和正式附件的文件 ID 列表（embeddedFileIds）。之后可用 zentao_file 元数据接口确认文件名，或通过面板图片代理 /zentao-api/file/<fileId> 下载查看。',
    parameters: {
      storyId: { type: 'integer', description: '需求编号', required: true },
    },
    output: { schema: { description: '禅道研发需求详情' }, render: renderJson },
    async execute(args) {
      if (toolBudgetExceeded()) throw new Error('禅道工具调用超出本小时限额，请稍后再试');
      const result = await runAction('story', args);
      if (!result.ok) throw new Error(result.message);
      return result;
    },
    presentCall: presentCall('Read ZenTao story detail'),
    isConcurrencySafe: () => true,
  }), 'zentao-panel: tool zentao_story');

  ctx.effect(() => ctx.tools.register({
    name: 'zentao_file',
    description: '读取一个禅道附件/图片的元数据（文件名、扩展名、所属对象）。注意：本实例该接口的 size 字段含义不可靠，工具永远不返回它。',
    parameters: {
      fileId: { type: 'integer', description: '文件 ID（来自 Bug 详情的 embeddedFileIds）', required: true },
    },
    output: { schema: { description: '禅道文件元数据' }, render: renderJson },
    async execute(args) {
      if (toolBudgetExceeded()) throw new Error('禅道工具调用超出本小时限额，请稍后再试');
      const result = await runAction('fileMeta', args);
      if (!result.ok) throw new Error(result.message);
      return result;
    },
    presentCall: presentCall('Read ZenTao file metadata'),
    isConcurrencySafe: () => true,
  }), 'zentao-panel: tool zentao_file');

  ctx.effect(() => ctx.tools.register({
    name: 'zentao_draft_story',
    description: '把用户想提的研发需求整理成草稿（不写入禅道）：解析产品、模块、计划、评审人等字段并返回草稿卡，用户在面板中确认后保存。用户想提需求但尚未明确要求直接创建时先调用本工具。需要 productId（zentao_products 查询）与 title；其余字段可选，人员可传账号或姓名，模块/计划可传 id 或名称。',
    parameters: {
      productId: { type: 'integer', description: '产品 ID，来自 zentao_products', required: true },
      title: { type: 'string', description: '研发需求名称', required: true },
      spec: { type: 'string', description: '需求描述（纯文本，按段落保存）' },
      verify: { type: 'string', description: '验收标准（纯文本）' },
      category: { type: 'string', enum: STORY_CATEGORIES, description: '类别，默认 feature' },
      pri: { type: 'string', enum: STORY_PRIORITIES, description: '优先级 1-4，默认 3' },
      estimate: { type: 'number', description: '预计工时' },
      source: { type: 'string', enum: STORY_SOURCES, description: '来源' },
      sourceNote: { type: 'string', description: '来源备注' },
      keywords: { type: 'string', description: '关键词' },
      assignedTo: { type: 'string', description: '指派给（账号或姓名）' },
      reviewer: { type: 'array', items: { type: 'string' }, description: '评审人列表（账号或姓名）' },
      needNotReview: { type: 'boolean', description: '不需要评审' },
      module: { type: 'string', description: '所属模块（id 或名称）' },
      plan: { type: 'string', description: '所属计划（id 或名称）' },
      mailto: { type: 'array', items: { type: 'string' }, description: '抄送列表（账号或姓名）' },
    },
    output: { schema: { description: '禅道研发需求草稿（不写入）' }, render: renderJson },
    async execute(args) {
      if (toolBudgetExceeded()) throw new Error('禅道工具调用超出本小时限额，请稍后再试');
      const result = await runAction('draftStory', args);
      if (!result.ok) throw new Error(result.message);
      return result;
    },
    presentCall: presentCall('Draft ZenTao story'),
    isConcurrencySafe: () => true,
  }), 'zentao-panel: tool zentao_draft_story');

  ctx.effect(() => ctx.tools.register({
    name: 'zentao_create_story',
    description: '在禅道创建一条研发需求（真实写入，需要用户在审批卡中确认后才会执行）。需要 productId 与 title；可选字段同 zentao_draft_story，另支持 draft（保存为草稿）与 branch（多分支产品 id）。仅在面板连接设置开启「允许写操作」后可用；创建后回读校验。字段取值不确定时先调 zentao_draft_story。',
    parameters: {
      productId: { type: 'integer', description: '产品 ID，来自 zentao_products', required: true },
      title: { type: 'string', description: '研发需求名称', required: true },
      spec: { type: 'string', description: '需求描述（纯文本，按段落保存）' },
      verify: { type: 'string', description: '验收标准（纯文本）' },
      category: { type: 'string', enum: STORY_CATEGORIES, description: '类别，默认 feature' },
      pri: { type: 'string', enum: STORY_PRIORITIES, description: '优先级 1-4，默认 3' },
      estimate: { type: 'number', description: '预计工时' },
      source: { type: 'string', enum: STORY_SOURCES, description: '来源' },
      sourceNote: { type: 'string', description: '来源备注' },
      keywords: { type: 'string', description: '关键词' },
      assignedTo: { type: 'string', description: '指派给（账号或姓名）' },
      reviewer: { type: 'array', items: { type: 'string' }, description: '评审人列表（账号或姓名）' },
      needNotReview: { type: 'boolean', description: '不需要评审' },
      module: { type: 'string', description: '所属模块（id 或名称）' },
      plan: { type: 'string', description: '所属计划（id 或名称）' },
      branch: { type: 'integer', description: '所属分支 id（多分支产品）' },
      mailto: { type: 'array', items: { type: 'string' }, description: '抄送列表（账号或姓名）' },
      draft: { type: 'boolean', description: '保存为草稿（status=draft）' },
    },
    output: { schema: { description: '禅道研发需求创建结果' }, render: renderJson },
    async execute(args, exec) {
      if (toolBudgetExceeded()) throw new Error('禅道工具调用超出本小时限额，请稍后再试');
      if (!client.configured) throw new Error('尚未配置禅道连接：请在面板设置中填写地址、账号和密码');
      if (!config.allowWrites) throw new Error('写操作未启用：请在面板连接设置中开启「允许写操作」后保存');
      if (!exec?.agent || !exec?.callId) throw new Error('请在 Work 会话中发起创建请求并确认');
      const title = String(args.title ?? '').trim();
      if (!title) throw new Error('需求名称不能为空');
      const productId = Number(args.productId);
      if (!Number.isInteger(productId) || productId <= 0) throw new Error('productId 必须是正整数');
      let productName = `#${productId}`;
      try { productName = (await client.productMeta(productId, exec.signal)).name || productName; } catch { /* keep id */ }
      const summary = `${productName} · ${title}`;
      const decision = await ctx.approval.request({
        agent: exec.agent,
        callId: exec.rootCallId ?? exec.callId,
        toolName: 'zentao_create_story',
        reason: '确认在禅道创建研发需求 · ' + summary,
        displayReason: { zh: '确认在禅道创建研发需求 · ' + summary, en: 'Create a ZenTao story · ' + summary },
        signal: exec.signal,
      });
      if (decision !== 'allowed-once') throw new Error('这次创建未获确认，需求未提交');
      exec.signal?.throwIfAborted();
      const result = await runAction('createStory', args);
      if (!result.ok) throw new Error(result.message);
      return result;
    },
    presentCall: () => ({ card: 'generic', title: 'Create ZenTao story', kind: 'execute' }),
    isConcurrencySafe: () => false,
  }), 'zentao-panel: tool zentao_create_story');
}

export { name, inject, apply, Config };
