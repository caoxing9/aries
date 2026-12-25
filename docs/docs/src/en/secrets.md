# Secrets and variables

Give agents the keys they need without pasting them into a conversation.

![Settings, Environment: secrets kept as 1Password references](shot:secrets)

*Settings › Environment* has two lists. Every agent gets both as environment variables:

- **Secrets**, such as API keys. Aries does not show the value again once it is saved.
- **Variables**, for settings that are not secret. They are shown as they are.

Agents are told the names of the secrets, never the values. An agent can write `curl -H "Authorization: Bearer $STRIPE_KEY"` without knowing what the key is.

> [!WARNING]
> The variable is still set where the agent runs commands, so a command could print it. Give agents keys with the least access that does the job.

## 1Password

A secret can be a reference instead of a value, so that the key itself stays in 1Password:

```text
op://Work/Stripe/credential
```

Aries reads it when an agent starts, in one of two ways:

- **The 1Password app** and its `op` command, which asks for your approval on the Mac.
- **A service account**, for a Mac nobody is sitting at.

## Bring in what you have

If keys are already written in the agents' own settings, *Import* offers to turn them into secrets or variables here.
