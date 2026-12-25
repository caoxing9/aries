# Agents and providers

Which agents Aries runs, what each one needs, and how to add another account or API.

## Agents

| Agent | Needs | Sign in |
|---|---|---|
| Claude Code | The `claude` command | Its own, in a terminal |
| Codex | The `codex` command | From *Settings › Providers*, or its own |
| Gemini CLI | The `gemini` command, Node.js 20 or later | Its own |
| Antigravity | The `agy` command, 1.5.1 or later, below 2 | Google, from *Settings › Providers* |
| Grok Build | Version 2 of its command | `grok login` |
| DeepSeek Harness (preview) | The `dsh` command, 0.3.0-rc.3 or later, Node.js 24 | An API key |

*Settings › Providers* says what is installed, and installs and updates what it can. An agent uses the settings it has in the terminal: your `CLAUDE.md`, `AGENTS.md`, hooks and configuration all apply.

### Antigravity

Press sign in, and Google's page opens in your browser. Copy the code it shows and paste it back into Aries.

### Grok Build

Install the [Grok Build 2.x command](https://docs.grok.com/build/overview) and run `grok login`. If you still have 1.x, see its [upgrade guide](https://docs.grok.com/build/whats-new).

### DeepSeek Harness

Install it from *Settings › Providers*, or by hand:

```sh
npm install -g @deepseek-ai/dsh
```

Then enter your API key on the same page. Leave the base URL empty to use DeepSeek's own API.

## Add an account or an API

*Settings › Providers › Add provider* adds:

- **Another account** of an agent you already use, for example one for work and one for yourself. Each keeps its own sign-in.
- **An API endpoint** that an agent runs on. There are presets for DeepSeek, Z.AI and others that only need your key. DeepSeek's models then run in Claude Code.

An added provider appears in the model picker beside the others. Aries uses the one you choose and never moves you to another by itself.

## Models

Press the model's name under the message box to change the model, its thinking effort, or the agent. Star the ones you use. *Settings › Providers* sets their order, hides those you do not want, and picks the default for new conversations.
