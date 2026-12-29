mod evidence;
mod live;
mod matcher;
mod model;
mod project;
mod settled;
#[cfg(test)]
mod tests;

pub(crate) use model::{
    DockCrownMode, LiveSubagentsProjection, SubagentDockPhase, TurnSubagent, TurnSubagentKind,
    TurnSubagentOrigin, TurnSubagentStatus, TurnSubagentsGroup, TurnSubagentsSnapshot,
};
pub(crate) use project::{
    filter_snapshot_for_seq_range, has_turn_subagents_signal, project_turn_subagents,
};
