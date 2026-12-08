// 由 ssot gen 从 contract/*.vdmsl 生成；只读，不要手改。
module Vdm {
  type Opt[a] = | Nil | Some(a)
}
module omomp_extensions_activeTools {
  type ToolName = str
  type Layout = { active: Set[ToolName], order: List[ToolName] }
  pure val initial: Layout = { active: Set(), order: List() }
  type Call =
    | setActive({ names: Set[ToolName] })
}
module omomp_extensions_deltaStream {
  import Vdm as Vdm
  type Source = str
  type Body = str
  type Emit = | Emit_Retract | Emit_Silent | Emit_Body(Body)
  type Batches = { shown: Source -> Body, cleared: Set[Source] }
  pure val initial: Batches = { shown: Map(), cleared: Set() }
  type Call =
    | atPrompt({ seen: Vdm::Opt[Body], wanted: Vdm::Opt[Body], result: Emit })
    | afterTools({ src: Source, seen: Vdm::Opt[Body], wanted: Vdm::Opt[Body], result: Emit })
    | turnStarted
}
module omomp_extensions_compactRegistry {
  import omomp_extensions_deltaStream as omomp_extensions_deltaStream
  type PluginId = str
  type CompactionId = str
  type Handoffs = { sources: PluginId -> omomp_extensions_deltaStream::Source, armed: Set[CompactionId], delivered: Set[CompactionId] }
  pure val initial: Handoffs = { sources: Map(), armed: Set(), delivered: Set() }
  type Call =
    | register({ p: PluginId, src: omomp_extensions_deltaStream::Source })
    | sessionCompact({ c: CompactionId })
    | beforeAgentStart({ result: Set[omomp_extensions_deltaStream::Source] })
}
module contract {
  import omomp_extensions_activeTools as omomp_extensions_activeTools
  import omomp_extensions_compactRegistry as omomp_extensions_compactRegistry
  import omomp_extensions_deltaStream as omomp_extensions_deltaStream
  type Call =
    | NoCall
    | omomp_extensions_activeTools(omomp_extensions_activeTools::Call)
    | omomp_extensions_compactRegistry(omomp_extensions_compactRegistry::Call)
    | omomp_extensions_deltaStream(omomp_extensions_deltaStream::Call)
}
