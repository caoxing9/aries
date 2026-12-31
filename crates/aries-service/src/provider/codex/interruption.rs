use serde_json::Value;

#[derive(Default)]
pub(super) struct Interruption {
    warning: Option<String>,
    denial: Option<String>,
}

fn text(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

impl Interruption {
    pub(super) fn warning(&mut self, message: &Value) {
        if let Some(message) = text(message) {
            self.warning = Some(message.to_owned());
        }
    }

    pub(super) fn reviewed(&mut self, review: &Value) {
        if review["status"] == "denied" {
            self.denial = text(&review["rationale"]).map(str::to_owned);
        } else {
            *self = Self::default();
        }
    }

    pub(super) fn message(&self, error: &Value) -> Option<String> {
        let message = text(&error["message"]);
        let repeated = error["codexErrorInfo"] == "tooManyDenials";
        if let Some(message) = message
            && !repeated
        {
            return Some(message.to_owned());
        }
        let summary = message.or(self.warning.as_deref()).or_else(|| {
            (repeated || self.denial.is_some())
                .then_some("Codex stopped after an automatic approval denial.")
        })?;
        match self.denial.as_deref() {
            Some(reason) if !summary.contains(reason) => Some(format!("{summary}\n{reason}")),
            _ => Some(summary.to_owned()),
        }
    }
}
