mod evidence;
mod live;
mod matcher;
mod model;
mod project;
mod settled;
#[cfg(test)]
mod tests;

#[cfg(test)]
pub(crate) use model::{
    DockCrownMode, LiveSubagentsProjection, TurnSubagent, TurnSubagentKind, TurnSubagentOrigin,
    TurnSubagentStatus, TurnSubagentsGroup,
};
pub(crate) use model::{SubagentDockPhase, TurnSubagentsSnapshot};
pub(crate) use project::{
    filter_snapshot_for_seq_range, has_turn_subagents_signal, project_turn_subagents,
};
