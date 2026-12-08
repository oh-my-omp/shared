// 担心：提示开头、工具批次、中断、分支切换、本地或服务端压缩与多个插件写启用工具交错时，
// 插件改写了同一代请求已经发出的前缀（REQ-1），来源在请求里的有效提醒与插件想要的状态不一致（REQ-2），
// 或压缩之后的第一代请求丢了某个插件登记的交接（REQ-3）。
// 盒子：使用者 user、宿主代理循环 host、插件 plugin、交接协调 coordinator、模型服务 provider，
// 契约盒子 omomp_extensions_deltaStream、omomp_extensions_activeTools、omomp_extensions_compactRegistry；
// 一轮提示是一串顺接的步骤（prompt → startTurn → pluginAtPrompt 与 registryAtStart → handoffAtPrompt → sendPrompt），
// 工具批次是 respond → toolResult → sendBatch。每个 var 是一条带延迟的线；先后只来自线上有没有值，不记“走到哪一步”。
// gen 是请求前缀的代次：压缩、分支切换与启用工具集合变化都是声明过的前缀重置，让它加一。
module cachePrefix {
  import contract.* from "../.gen/contract"
  import Vdm.* from "../.gen/contract"
  import omomp_extensions_deltaStream as Delta from "../.gen/contract"
  import omomp_extensions_activeTools as Tools from "../.gen/contract"
  import omomp_extensions_compactRegistry as Registry from "../.gen/contract"

  pure val TEXTS = Set("p1", "p2")
  pure val SOURCES = Set("todo")
  pure val WANTS: Set[Opt[Delta::Body]] = Set(Nil, Some("b1"), Some("b2"))
  pure val HANDOFF_OF = Map("pTodo" -> "todo/handoff", "pTerm" -> "term/handoff")
  pure val HANDOFF_BODY = "handoff"
  pure val TOOL_SETS = Set(Set("read", "todo"), Set("read", "todo", "term"))
  pure val TOOL_CALLS = Set("t1", "t2")
  pure val COMPACTIONS = Set("c1", "c2", "c3")
  pure val RETRACT = "retract"
  pure val ABORTED = "aborted"
  pure val SUMMARY = "summary"
  pure val REMOTE_SUMMARY = "remote-summary"
  pure val ASSISTANT_TEXT = "assistant-text"
  pure val ASSISTANT_TOOLS = "assistant-tools"

  // 会话分支里的一条消息：source 为空的是用户、助手、工具或压缩消息，否则是该来源投递的提醒块。
  type Msg = { source: str, body: str }
  // 模型服务收到的一次请求：前缀代次、工具序列、消息，以及组装它时每个来源想要的状态。
  type Req = { gen: int, tools: List[Tools::ToolName], msgs: List[Msg], wanted: Delta::Source -> Opt[Delta::Body] }
  pure val NO_REQ: Req = { gen: -1, tools: List(), msgs: List(), wanted: Map() }

  var delta: Delta::Batches
  var tools: Tools::Layout
  var registry: Registry::Handoffs
  // 宿主持久化的当前会话分支。
  var history: List[Msg]
  // 前缀代次，以及最近一次压缩之后的代次（没有压缩时为 -1）。
  var gen: int
  var compactGen: int
  // 插件为自己的来源决定的正文（Nil 为不要提醒）。
  var wanted: Delta::Source -> Opt[Delta::Body]
  // 一轮提示各步之间的传递线（宿主进程内）。
  var promptIn: Set[str]
  var toPrompt: Set[Delta::Source]
  var toRegistry: Set[str]
  var toHandoff: Set[Delta::Source]
  var draft: List[Msg]
  // 本轮投回的交接来源。
  var turnHandoffs: Set[Delta::Source]
  // 已发出、等待回复的请求。
  var awaitingReply: Set[str]
  // 工具批次：待执行的工具调用，以及已产出、尚未写进会话的工具结果与附带提醒。
  var toolsToRun: Set[str]
  var pending: List[Msg]
  // 模型服务看到的最近两次请求。
  var sent: { prev: Req, last: Req }
  var lastCall: Call

  pure def emitFor(seen: Opt[Delta::Body], want: Opt[Delta::Body]): Delta::Emit =
    if (seen == want) Delta::Emit_Silent
    else match want {
      | Nil => Delta::Emit_Retract
      | Some(b) => Delta::Emit_Body(b)
    }

  pure def emitted(s: Delta::Source, e: Delta::Emit): List[Msg] = match e {
    | Emit_Silent => List()
    | Emit_Retract => List({ source: s, body: RETRACT })
    | Emit_Body(b) => List({ source: s, body: b })
  }

  pure def seenIn(msgs: List[Msg], s: Delta::Source): Opt[Delta::Body] =
    msgs.foldl(Nil, (acc, m) =>
      if (m.source != s) acc
      else if (m.body == RETRACT) Nil
      else Some(m.body))

  pure def batchBase(b: Delta::Batches, s: Delta::Source, seen: Opt[Delta::Body]): Opt[Delta::Body] =
    if (s.in(b.shown.keys())) Some(b.shown.get(s)) else if (s.in(b.cleared)) Nil else seen

  pure def isPrefix(a: List[Msg], b: List[Msg]): bool =
    a.length() <= b.length() and b.slice(0, a.length()) == a

  pure def orderOf(names: Set[Tools::ToolName]): List[Tools::ToolName] =
    names.fold(List(), (acc, n) => acc.append(n))

  // ---------- 契约盒子的反馈线按 VDM post 前进 ----------
  pure def deltaAfter(s: Delta::Batches, call: Call): Delta::Batches = match call {
    | omomp_extensions_deltaStream(op) => match op {
        | atPrompt(_) => s
        | afterTools(a) => match a.result {
            | Emit_Silent => s
            | Emit_Retract => { shown: s.shown.keys().exclude(Set(a.src)).mapBy(k => s.shown.get(k)), cleared: s.cleared.union(Set(a.src)) }
            | Emit_Body(b) => { shown: s.shown.put(a.src, b), cleared: s.cleared.exclude(Set(a.src)) }
          }
        | turnStarted => { shown: Map(), cleared: Set() }
      }
    | _ => s
  }

  pure def toolsAfter(s: Tools::Layout, call: Call): Tools::Layout = match call {
    | omomp_extensions_activeTools(op) => match op {
        | setActive(a) => if (a.names == s.active) s else { active: a.names, order: orderOf(a.names) }
      }
    | _ => s
  }

  pure def registryAfter(s: Registry::Handoffs, call: Call): Registry::Handoffs = match call {
    | omomp_extensions_compactRegistry(op) => match op {
        | register(a) => { ...s, sources: s.sources.put(a.p, a.src) }
        | sessionCompact(a) => if (a.c.in(s.delivered)) s else { ...s, armed: Set(a.c) }
        | beforeAgentStart(_) => { ...s, armed: Set(), delivered: s.delivered.union(s.armed) }
      }
    | _ => s
  }

  action commit(call: Call): bool = all {
    lastCall' = call,
    delta' = deltaAfter(delta, call),
    tools' = toolsAfter(tools, call),
    registry' = registryAfter(registry, call),
  }

  def idle: bool = and {
    promptIn == Set(), toPrompt == Set(), toRegistry == Set(), toHandoff == Set(), draft == List(),
    awaitingReply == Set(), toolsToRun == Set(), pending == List(),
  }

  def requestOf(msgs: List[Msg]): Req = {
    gen: gen,
    tools: tools.order,
    msgs: msgs,
    wanted: turnHandoffs.fold(wanted, (m, h) => m.put(h, Some(HANDOFF_BODY))),
  }

  action turnWiresUnchanged = all {
    promptIn' = promptIn, toPrompt' = toPrompt, toRegistry' = toRegistry, toHandoff' = toHandoff,
    draft' = draft, turnHandoffs' = turnHandoffs,
  }

  action batchWiresUnchanged = all {
    awaitingReply' = awaitingReply, toolsToRun' = toolsToRun, pending' = pending,
  }

  action init = all {
    delta' = Delta::initial,
    tools' = Tools::initial,
    registry' = Registry::initial,
    history' = List(),
    gen' = 0,
    compactGen' = -1,
    wanted' = Map(),
    promptIn' = Set(), toPrompt' = Set(), toRegistry' = Set(), toHandoff' = Set(), draft' = List(),
    turnHandoffs' = Set(),
    awaitingReply' = Set(), toolsToRun' = Set(), pending' = List(),
    sent' = { prev: NO_REQ, last: NO_REQ },
    lastCall' = NoCall,
  }

  // ---------- 使用者 ----------
  action prompt(t: str): bool = all {
    idle,
    promptIn' = Set(t),
    toPrompt' = toPrompt, toRegistry' = toRegistry, toHandoff' = toHandoff, draft' = draft, turnHandoffs' = turnHandoffs,
    batchWiresUnchanged,
    history' = history, gen' = gen, compactGen' = compactGen, wanted' = wanted, sent' = sent,
    commit(NoCall),
  }

  // 中断进行中的工具批次：尚未写进会话的工具结果与附带提醒一并丢弃，会话只留下中断标记。
  action abort: bool = all {
    toolsToRun != Set() or pending != List(),
    history' = history.append({ source: "", body: ABORTED }),
    toolsToRun' = Set(), pending' = List(), awaitingReply' = awaitingReply,
    turnWiresUnchanged,
    gen' = gen, compactGen' = compactGen, wanted' = wanted, sent' = sent,
    commit(NoCall),
  }

  // 回到会话树里更早的一点继续：之后的请求前缀声明为重置。
  action branchSwitch(k: int): bool = all {
    idle,
    k < history.length(),
    history' = history.slice(0, k),
    gen' = gen + 1,
    turnWiresUnchanged, batchWiresUnchanged,
    compactGen' = compactGen, wanted' = wanted, sent' = sent,
    commit(NoCall),
  }

  // REQ-3：本地压缩把会话换成摘要，并通知登记处这次压缩。
  action localCompact(c: Registry::CompactionId): bool = all {
    idle,
    history != List(),
    not(c.in(registry.delivered.union(registry.armed))),
    history' = List({ source: "", body: SUMMARY }),
    gen' = gen + 1,
    compactGen' = gen + 1,
    turnWiresUnchanged, batchWiresUnchanged,
    wanted' = wanted, sent' = sent,
    commit(omomp_extensions_compactRegistry(Registry::sessionCompact({ c: c }))),
  }

  // ---------- 宿主代理循环 ----------
  action startTurn(t: str): bool = all {
    t.in(promptIn),
    promptIn' = Set(),
    draft' = List({ source: "", body: t }),
    toPrompt' = SOURCES,
    toRegistry' = Set("start"),
    toHandoff' = Set(),
    turnHandoffs' = Set(),
    batchWiresUnchanged,
    history' = history, gen' = gen, compactGen' = compactGen, wanted' = wanted, sent' = sent,
    commit(omomp_extensions_deltaStream(Delta::turnStarted)),
  }

  action sendPrompt: bool = all {
    draft != List(),
    promptIn == Set(), toPrompt == Set(), toRegistry == Set(), toHandoff == Set(),
    val msgs = history.concat(draft)
    all {
      history' = msgs,
      sent' = { prev: sent.last, last: requestOf(msgs) },
    },
    draft' = List(),
    awaitingReply' = Set("reply"),
    promptIn' = promptIn, toPrompt' = toPrompt, toRegistry' = toRegistry, toHandoff' = toHandoff, turnHandoffs' = turnHandoffs,
    toolsToRun' = toolsToRun, pending' = pending,
    gen' = gen, compactGen' = compactGen, wanted' = wanted,
    commit(NoCall),
  }

  action sendBatch: bool = all {
    toolsToRun == Set(),
    pending != List(),
    val msgs = history.concat(pending)
    all {
      history' = msgs,
      sent' = { prev: sent.last, last: requestOf(msgs) },
    },
    pending' = List(),
    awaitingReply' = Set("reply"),
    toolsToRun' = toolsToRun,
    turnWiresUnchanged,
    gen' = gen, compactGen' = compactGen, wanted' = wanted,
    commit(NoCall),
  }

  // ---------- 插件 ----------
  // REQ-2：提示开头，插件按分支投影里的有效块决定是否投递。
  action pluginAtPrompt(s: Delta::Source, w: Opt[Delta::Body]): bool = all {
    s.in(toPrompt),
    val seen = seenIn(history, s)
    val e = emitFor(seen, w)
    all {
      draft' = draft.concat(emitted(s, e)),
      commit(omomp_extensions_deltaStream(Delta::atPrompt({ seen: seen, wanted: w, result: e }))),
    },
    toPrompt' = toPrompt.exclude(Set(s)),
    wanted' = wanted.put(s, w),
    promptIn' = promptIn, toRegistry' = toRegistry, toHandoff' = toHandoff, turnHandoffs' = turnHandoffs,
    batchWiresUnchanged,
    history' = history, gen' = gen, compactGen' = compactGen, sent' = sent,
  }

  // REQ-2：工具结果之后，插件按本批已投递的块或分支投影决定是否把提醒附在工具结果上。
  action toolResult(call: str, s: Delta::Source, w: Opt[Delta::Body]): bool = all {
    call.in(toolsToRun),
    val seen = seenIn(history, s)
    val e = emitFor(batchBase(delta, s, seen), w)
    all {
      pending' = pending.append({ source: "", body: call }).concat(emitted(s, e)),
      commit(omomp_extensions_deltaStream(Delta::afterTools({ src: s, seen: seen, wanted: w, result: e }))),
    },
    toolsToRun' = toolsToRun.exclude(Set(call)),
    wanted' = wanted.put(s, w),
    awaitingReply' = awaitingReply,
    turnWiresUnchanged,
    history' = history, gen' = gen, compactGen' = compactGen, sent' = sent,
  }

  // REQ-1：任一插件写入启用工具集合；集合不变时前缀不变，集合变化是声明过的前缀重置。
  action setActiveTools(names: Set[Tools::ToolName]): bool = all {
    idle,
    gen' = if (names == tools.active) gen else gen + 1,
    turnWiresUnchanged, batchWiresUnchanged,
    history' = history, compactGen' = compactGen, wanted' = wanted, sent' = sent,
    commit(omomp_extensions_activeTools(Tools::setActive({ names: names }))),
  }

  // 插件加载时登记自己的压缩交接来源。
  action registerHandoff(p: Registry::PluginId): bool = all {
    sent.last.gen == -1,
    not(p.in(registry.sources.keys())),
    turnWiresUnchanged, batchWiresUnchanged,
    history' = history, gen' = gen, compactGen' = compactGen, wanted' = wanted, sent' = sent,
    commit(omomp_extensions_compactRegistry(Registry::register({ p: p, src: HANDOFF_OF.get(p) }))),
  }

  // ---------- 交接协调 ----------
  // REQ-3：提示开始时，登记处交出这次压缩之后要投回的全部交接来源。
  action registryAtStart: bool = all {
    "start".in(toRegistry),
    val r = if (registry.armed == Set()) Set() else registry.sources.keys().map(p => registry.sources.get(p))
    all {
      toHandoff' = r,
      commit(omomp_extensions_compactRegistry(Registry::beforeAgentStart({ result: r }))),
    },
    toRegistry' = Set(),
    promptIn' = promptIn, toPrompt' = toPrompt, draft' = draft, turnHandoffs' = turnHandoffs,
    batchWiresUnchanged,
    history' = history, gen' = gen, compactGen' = compactGen, wanted' = wanted, sent' = sent,
  }

  // REQ-3：每个交接来源经差分流投回交接内容。
  action handoffAtPrompt(h: Delta::Source): bool = all {
    h.in(toHandoff),
    val seen = seenIn(history, h)
    val w = Some(HANDOFF_BODY)
    val e = emitFor(seen, w)
    all {
      draft' = draft.concat(emitted(h, e)),
      commit(omomp_extensions_deltaStream(Delta::atPrompt({ seen: seen, wanted: w, result: e }))),
    },
    toHandoff' = toHandoff.exclude(Set(h)),
    turnHandoffs' = turnHandoffs.union(Set(h)),
    promptIn' = promptIn, toPrompt' = toPrompt, toRegistry' = toRegistry,
    batchWiresUnchanged,
    history' = history, gen' = gen, compactGen' = compactGen, wanted' = wanted, sent' = sent,
  }

  // ---------- 模型服务 ----------
  action respond(withTools: bool): bool = all {
    "reply".in(awaitingReply),
    awaitingReply' = Set(),
    history' = history.append({ source: "", body: if (withTools) ASSISTANT_TOOLS else ASSISTANT_TEXT }),
    toolsToRun' = if (withTools) TOOL_CALLS else Set(),
    pending' = pending,
    turnWiresUnchanged,
    gen' = gen, compactGen' = compactGen, wanted' = wanted, sent' = sent,
    commit(NoCall),
  }

  // REQ-3：服务端压缩把会话换成服务端摘要，可能保留旧的提醒块，并通知登记处这次压缩。
  action remoteCompact(c: Registry::CompactionId, keep: bool): bool = all {
    idle,
    history != List(),
    not(c.in(registry.delivered.union(registry.armed))),
    history' = List({ source: "", body: REMOTE_SUMMARY }).concat(if (keep) history.select(m => m.source != "") else List()),
    gen' = gen + 1,
    compactGen' = gen + 1,
    turnWiresUnchanged, batchWiresUnchanged,
    wanted' = wanted, sent' = sent,
    commit(omomp_extensions_compactRegistry(Registry::sessionCompact({ c: c }))),
  }

  // ---------- 参与者 ----------
  // 使用者
  pure val participant_user = Set("prompt", "abort", "branchSwitch", "localCompact")
  // 宿主代理循环
  pure val participant_host = Set("startTurn", "sendPrompt", "sendBatch")
  // 插件
  pure val participant_plugin = Set("pluginAtPrompt", "toolResult", "setActiveTools", "registerHandoff")
  // 交接协调
  pure val participant_coordinator = Set("registryAtStart", "handoffAtPrompt")
  // 模型服务
  pure val participant_provider = Set("respond", "remoteCompact")

  action step = {
    nondet t = TEXTS.oneOf()
    nondet s = SOURCES.oneOf()
    nondet w = WANTS.oneOf()
    nondet h = HANDOFF_OF.keys().map(p => HANDOFF_OF.get(p)).oneOf()
    nondet call = TOOL_CALLS.oneOf()
    nondet k = 0.to(5).oneOf()
    nondet c = COMPACTIONS.oneOf()
    nondet keep = Set(true, false).oneOf()
    nondet names = TOOL_SETS.oneOf()
    nondet p = HANDOFF_OF.keys().oneOf()
    nondet withTools = Set(true, false).oneOf()
    nondet roll = 1.to(6).oneOf()
    any {
      prompt(t), startTurn(t), pluginAtPrompt(s, w), registryAtStart, handoffAtPrompt(h), sendPrompt,
      respond(withTools), toolResult(call, s, w), sendBatch,
      setActiveTools(names), registerHandoff(p),
      all { roll == 1, abort },
      all { roll == 2, branchSwitch(k) },
      all { roll == 3, localCompact(c) },
      all { roll == 4, remoteCompact(c, keep) },
    }
  }

  // ---------- 性质：写在模型服务收到的请求上 ----------
  // REQ-1：同一代的相邻两次请求，工具序列相同，前一次的消息是后一次的前缀。
  val PrefixMonotonic =
    (sent.prev.gen >= 0 and sent.prev.gen == sent.last.gen) implies
      (sent.prev.tools == sent.last.tools and isPrefix(sent.prev.msgs, sent.last.msgs))
  // REQ-2：最近一次请求里，每个来源的有效提醒与组装请求时想要的状态一致。
  val EffectiveStateAgreement =
    sent.last.wanted.keys().forall(s => seenIn(sent.last.msgs, s) == sent.last.wanted.get(s))
  // REQ-3：压缩之后同一代的请求里，每个登记的交接来源都带着交接内容。
  val HandoffConservation =
    (compactGen >= 0 and sent.last.gen == compactGen) implies
      registry.sources.keys().forall(p => seenIn(sent.last.msgs, registry.sources.get(p)) == Some(HANDOFF_BODY))
  val safety = PrefixMonotonic and EffectiveStateAgreement and HandoffConservation

  // ---------- 覆盖目标 ----------
  // REQ-2：工具批次被中断、附带的提醒随之丢失之后，下一轮提示的请求已经发出。
  val witnessToolBatchAbortNextPrompt =
    sent.last.msgs.select(m => m.body == ABORTED).length() > 0 and
    sent.last.wanted.keys().exists(s => sent.last.wanted.get(s) != Nil)
  pure val maxSteps_witnessToolBatchAbortNextPrompt = 60
  // REQ-3：两个插件都登记了交接，本地压缩之后恢复的请求带着插件提醒与交接。
  val witnessMultiDeltaLocalCompactResume =
    compactGen >= 0 and sent.last.gen == compactGen and sent.last.msgs.length() > 0 and
    sent.last.msgs[0].body == SUMMARY and registry.sources.keys().size() == 2 and
    SOURCES.exists(s => seenIn(sent.last.msgs, s) != Nil)
  pure val maxSteps_witnessMultiDeltaLocalCompactResume = 60
  // REQ-3：服务端压缩保留了旧提醒块之后恢复的请求。
  val witnessRemoteCompactResume =
    compactGen >= 0 and sent.last.gen == compactGen and sent.last.msgs.length() > 1 and
    sent.last.msgs[0].body == REMOTE_SUMMARY and registry.sources.keys().size() > 0
  pure val maxSteps_witnessRemoteCompactResume = 60
  // REQ-1：启用工具集合写入之后，同一代里接连发出两次请求。
  val witnessSetActiveToolsMultiTurn =
    sent.prev.gen >= 0 and sent.prev.gen == sent.last.gen and sent.last.tools.length() == 3 and
    sent.prev.msgs.length() < sent.last.msgs.length()
  pure val maxSteps_witnessSetActiveToolsMultiTurn = 40
  // REQ-1：切换到更早的分支之后继续发出的请求。
  val witnessBranchSwitchResume =
    sent.prev.gen >= 0 and sent.last.gen > sent.prev.gen and sent.last.msgs.length() > 0 and
    sent.last.msgs[0].body.in(TEXTS) and sent.last.msgs.length() < sent.prev.msgs.length()
  pure val maxSteps_witnessBranchSwitchResume = 60
}
