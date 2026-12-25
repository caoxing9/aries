# Skills and MCP

What one agent can do, every agent can do. Aries puts skills and MCP servers where each agent looks for them.

## Skills

A skill is a folder of instructions an agent reads when a task calls for it.

![Settings, Skills: which agents have which skills](shot:skills)

*Settings › Skills* shows the skills each agent has and how often they are used.

- **Share** a skill, and every agent has it. Shared skills are kept in `~/.agents/skills`.
- **Add** one from GitHub, from a folder, or from the market, which lists what vendors publish and what is on skills.sh.
- **Clean up** finds copies and skills nobody uses.

A change reaches a conversation with its next message. Type `/` in the box to use a skill by name.

> [!NOTE]
> A skill can tell an agent to run commands. Add those from people you trust, and read them first.

## MCP servers

An MCP server gives agents a tool or a service, such as your issue tracker or a database.

![Settings, MCP: which agents have which servers](shot:mcp)

*Settings › MCP* lists the servers found in every agent's settings. Share one, and Aries writes it into the other agents' own files, each in its own format. A copy of each file is kept before it changes.

New conversations have the change. One that is already open keeps the servers it started with.

### Keys in a server's settings

Do not paste a key into a server's settings. Save it in *Settings › Environment* and write its name instead:

```json
{ "Authorization": "Bearer ${LINEAR_API_KEY}" }
```

See [Secrets and variables](secrets.md).
