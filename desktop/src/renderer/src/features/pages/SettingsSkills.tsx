// Settings › Skills: the skills every agent has, whatever its provider (the
// service's `skills.rs`), as a catalog after Orca's: a search and an agent
// filter over one dense list, a note when some are not shared yet; each row its name, what it
// is for, which agents have it and when it changed, its actions on hover and
// the rest in its details. Global ones are kept in `~/.agents/skills`,
// which Codex and the Gemini CLI read, and linked for Claude (and so Grok)
// and Antigravity. One kept by a single agent is shared from here: moved
// there, linked back where needed, other versions moved aside, never deleted.
// In its details each agent's mark turns it on or off for that agent: its
// link taken out, and remembered, so it is not linked again.

import {
  ClipboardCopy,
  Download,
  FilePlus2,
  Filter,
  FolderOpen,
  Info,
  MoreHorizontal,
  Pencil,
  Plus,
  Share2,
  Sparkles,
  Store,
  Trash2,
  X,
} from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  Badge,
  Confirm,
  Empty,
  ErrorLine,
  Modal,
  SearchField,
  Spinner,
} from "@/components/blocks";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { isZh, t, tf } from "@/i18n";
import { cn } from "@/lib/utils";
import { client, failed, notify } from "@/store/app";
import { ProviderMark } from "../ProviderMark";
import { SCard } from "./settingsKit";
import { InstallSkills, NewSkill } from "./SkillsAdd";
import { SkillsMarket } from "./SkillsMarket";

export interface SkillCopy {
  place: string;
  path: string;
  /** The path, `~/` for the home folder. */
  shown: string;
  /** What this copy's `SKILL.md` says it is for. */
  description: string;
  updated?: number | null;
  link: boolean;
  /** Which version it is: copies with one number hold the same files. */
  version: number;
}

export interface Skill {
  name: string;
  description: string;
  updated?: number | null;
  global: boolean;
  agents: Record<string, boolean>;
  copies: SkillCopy[];
  versions: number;
  /** Kept by magpie (usemagpie.ai), which puts it back as it was: left to it here. */
  magpie?: boolean;
  /** The agents it is turned off for, on purpose: not "not shared". */
  off?: string[];
  /** Where it was added from, from the market. */
  source?: { repo: string; dir?: string; commit?: string; added?: number };
}

const AGENTS: [string, string][] = [
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["gemini", "Gemini"],
  ["antigravity", "Antigravity"],
  ["grok", "Grok"],
];

const PLACES: Record<string, string> = {
  agents: "~/.agents/skills",
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  antigravity: "Antigravity",
  "antigravity-cli": "Antigravity CLI",
  grok: "Grok",
};

/** The copy shown in Finder: the global one, else one that is not a link. */
export const mainCopy = (s: Skill): SkillCopy | undefined =>
  s.copies.find((c) => c.place === "agents") ??
  s.copies.find((c) => !c.link) ??
  s.copies[0];

/** One copy of each version, the one that is not a link first. */
export function versionsOf(s: Skill): SkillCopy[] {
  const picked = new Map<number, SkillCopy>();
  for (const c of s.copies) {
    const had = picked.get(c.version);
    if (!had || (had.link && !c.link)) picked.set(c.version, c);
  }
  return [...picked.values()].sort((a, b) => a.version - b.version);
}

/** The copy shared when several are at once: the version changed last. */
export function newestCopy(s: Skill): SkillCopy | undefined {
  return versionsOf(s).reduce<SkillCopy | undefined>(
    (best, c) => (!best || (c.updated ?? 0) > (best.updated ?? 0) ? c : best),
    undefined,
  );
}

/** One Aries can share: not every agent's yet, nor kept from some on purpose, and not magpie's. */
export const unshared = (s: Skill): boolean =>
  !s.global && !s.magpie && !s.off?.length;

/** The skills a search and an agent filter leave, only those not shared yet if asked. */
export function filterSkills(
  skills: Skill[],
  onlyUnshared: boolean,
  query: string,
  agent: string,
): Skill[] {
  const needle = query.trim().toLowerCase();
  return skills.filter(
    (s) =>
      (!onlyUnshared || unshared(s)) &&
      (agent === "all" || s.agents[agent] === true) &&
      (!needle ||
        s.name.toLowerCase().includes(needle) ||
        s.description.toLowerCase().includes(needle)),
  );
}

const day = (ms: number | null | undefined): string =>
  ms
    ? new Date(ms).toLocaleDateString(isZh() ? "zh-CN" : "en-US", {
        month: "short",
        day: "numeric",
      })
    : "";

/** Which agents have it: their marks, faint for those that do not. */
function AgentMarks({ skill, size = 14 }: { skill: Skill; size?: number }) {
  return (
    <span className="flex items-center gap-1">
      {AGENTS.map(([id, label]) => {
        const has = skill.agents[id] === true;
        return (
          <span
            key={id}
            title={
              has ? tf("{} has it", label) : tf("{} does not have it", label)
            }
            className={cn("flex", !has && "opacity-25 grayscale")}
          >
            <ProviderMark family={id} size={size} />
          </span>
        );
      })}
    </span>
  );
}

function copyPath(path: string): void {
  void navigator.clipboard.writeText(path).then(() => notify(t("Path copied")));
}

/** Said of what magpie keeps: it is changed there, not here. */
export function MagpieBadge() {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex">
          <Badge tone="primary">Magpie</Badge>
        </span>
      </TooltipTrigger>
      <TooltipContent>{t("Kept by Magpie: change it there")}</TooltipContent>
    </Tooltip>
  );
}

function SkillRow({
  skill,
  selecting,
  selected,
  onToggle,
  onOpen,
  onShare,
  onRemove,
}: {
  skill: Skill;
  /** Some are picked: a click ticks it rather than opening it. */
  selecting: boolean;
  selected: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onShare: () => void;
  onRemove: () => void;
}) {
  const main = mainCopy(skill);
  const activate = selecting ? onToggle : onOpen;
  return (
    <div
      role="button"
      tabIndex={0}
      data-skill={skill.name}
      aria-pressed={selected}
      onClick={activate}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          activate();
        }
      }}
      className={cn(
        "group relative flex cursor-pointer items-center gap-2.5 border-b border-border/50 py-2.5 pr-4 pl-3 transition-colors last:border-b-0 hover:bg-accent/50 focus-visible:bg-accent/50 focus-visible:outline-none",
        selected && "bg-accent/70",
      )}
    >
      {/* Always in its place, seen on hover or once some are picked: nothing moves. */}
      <span
        className={cn(
          "flex shrink-0 transition-opacity",
          selecting
            ? "opacity-100"
            : "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
        )}
        onClick={(e) => e.stopPropagation()}
      >
        <Checkbox
          checked={selected}
          disabled={skill.magpie}
          onCheckedChange={onToggle}
          aria-label={tf("Select {}", skill.name)}
        />
      </span>
      <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-medium">{skill.name}</span>
          {skill.magpie ? (
            <MagpieBadge />
          ) : (
            unshared(skill) && <Badge>{t("Not shared")}</Badge>
          )}
          {skill.versions > 1 && (
            <Badge tone="warning">{tf("{} versions", skill.versions)}</Badge>
          )}
        </div>
        <AgentMarks skill={skill} />
        <p className="col-start-1 truncate text-[12px] leading-5 text-muted-foreground">
          {skill.description || t("No description")}
        </p>
        <span className="text-right text-[11px] text-muted-foreground tabular-nums">
          {day(skill.updated)}
        </span>
      </div>
      {/* Its actions, on hover or focus. */}
      <div
        hidden={selecting}
        className="pointer-events-none absolute top-1/2 right-3 flex -translate-y-1/2 items-center gap-1 rounded-lg border bg-popover p-0.5 opacity-0 shadow-sm transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {unshared(skill) && (
          <Button size="sm" variant="ghost" className="h-7" onClick={onShare}>
            <Share2 />
            {t("Share it")}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon"
              variant="ghost"
              className="size-7"
              aria-label={tf("Actions for {}", skill.name)}
            >
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={onOpen}>
              <Info />
              {t("View details")}
            </DropdownMenuItem>
            {unshared(skill) && (
              <DropdownMenuItem onSelect={onShare}>
                <Share2 />
                {t("Share with every agent")}
              </DropdownMenuItem>
            )}
            {main && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() => void window.aries.revealPath(main.path)}
                >
                  <FolderOpen />
                  {t("Show in Finder")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() =>
                    void window.aries.openInEditor?.(
                      `${main.path}/SKILL.md`,
                      "finder",
                    )
                  }
                >
                  <Pencil />
                  {t("Open SKILL.md")}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => copyPath(main.path)}>
                  <ClipboardCopy />
                  {t("Copy path")}
                </DropdownMenuItem>
              </>
            )}
            {!skill.magpie && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={onRemove}>
                  <Trash2 />
                  {t("Remove…")}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

function SkillDetail({
  skill,
  busy,
  onClose,
  onShare,
  onAgent,
}: {
  skill: Skill | null;
  busy: boolean;
  onClose: () => void;
  onShare: () => void;
  /** Turns it on or off for an agent. */
  onAgent: (agent: string, on: boolean) => void;
}) {
  const main = skill ? mainCopy(skill) : undefined;
  return (
    <Modal
      open={skill !== null}
      onOpenChange={(open) => !open && onClose()}
      width={600}
      title={skill?.name ?? ""}
      footer={
        <>
          {main && (
            <Button
              variant="ghost"
              onClick={() => void window.aries.revealPath(main.path)}
            >
              <FolderOpen />
              {t("Show in Finder")}
            </Button>
          )}
          <span className="flex-1" />
          {skill?.magpie && (
            <span className="text-[12px] text-muted-foreground">
              {t("Kept by Magpie: change it there")}
            </span>
          )}
          {skill && unshared(skill) ? (
            <Button onClick={onShare}>
              <Share2 />
              {t("Share with every agent")}
            </Button>
          ) : (
            <Button variant="secondary" onClick={onClose}>
              {t("Close")}
            </Button>
          )}
        </>
      }
    >
      {skill && (
        <div className="flex flex-col gap-4 pb-3">
          <p className="text-[13px] leading-6 whitespace-pre-wrap">
            {skill.description || t("No description")}
          </p>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2.5 border-t pt-4 text-[12px]">
            <Detail label={t("Agents that have it")}>
              <span className="flex flex-col gap-1">
                <span className="-mx-1.5 -my-0.5 flex flex-wrap gap-0.5">
                  {AGENTS.map(([id, label]) => {
                    const has = skill.agents[id] === true;
                    return (
                      <button
                        key={id}
                        type="button"
                        role="switch"
                        aria-checked={has}
                        disabled={busy || skill.magpie}
                        title={
                          has
                            ? tf("Turn off for {}", label)
                            : tf("Turn on for {}", label)
                        }
                        onClick={() => onAgent(id, !has)}
                        className={cn(
                          "flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-colors enabled:hover:bg-accent disabled:cursor-default",
                          !has &&
                            "text-muted-foreground/60 line-through decoration-muted-foreground/40",
                          busy && "opacity-60",
                        )}
                      >
                        <span
                          className={cn("flex", !has && "opacity-30 grayscale")}
                        >
                          <ProviderMark family={id} size={13} />
                        </span>
                        {label}
                      </button>
                    );
                  })}
                </span>
                {!skill.magpie && (
                  <span className="text-[11px] text-muted-foreground">
                    {t(
                      "Click an agent to turn it on or off for it: its link is added or taken out.",
                    )}
                  </span>
                )}
              </span>
            </Detail>
            <Detail label={t("Kept in")}>
              <span className="flex flex-col gap-1.5">
                {skill.copies.map((c) => (
                  <span key={c.path} className="flex min-w-0 flex-col">
                    <span className="flex items-center gap-1.5">
                      {PLACES[c.place] ?? c.place}
                      {c.link && (
                        <span className="text-muted-foreground">
                          · {t("link")}
                        </span>
                      )}
                      {skill.versions > 1 && (
                        <span className="text-muted-foreground">
                          · {tf("version {}", c.version + 1)}
                        </span>
                      )}
                    </span>
                    <button
                      type="button"
                      className="truncate text-left font-mono text-[11px] text-muted-foreground hover:text-foreground"
                      title={t("Copy path")}
                      onClick={() => copyPath(c.path)}
                    >
                      {c.shown}
                    </button>
                  </span>
                ))}
              </span>
            </Detail>
            {skill.source && (
              <Detail label={t("From")}>
                <button
                  type="button"
                  className="text-left font-mono text-[12px] text-muted-foreground hover:text-foreground"
                  onClick={() =>
                    void window.aries.openExternal(
                      `https://github.com/${skill.source?.repo}${skill.source?.dir ? `/tree/HEAD/${skill.source.dir}` : ""}`,
                    )
                  }
                >
                  {skill.source.repo}
                </button>
              </Detail>
            )}
            {skill.updated ? (
              <Detail label={t("Updated")}>
                {new Date(skill.updated).toLocaleString(
                  isZh() ? "zh-CN" : "en-US",
                )}
              </Detail>
            ) : null}
          </dl>
        </div>
      )}
    </Modal>
  );
}

export function SkillsSection() {
  const [skills, setSkills] = useState<Skill[] | null>(null);
  const [error, setError] = useState<string>();
  const [onlyUnshared, setOnlyUnshared] = useState(false);
  const [query, setQuery] = useState("");
  const [agent, setAgent] = useState("all");
  const [open, setOpen] = useState<Skill | null>(null);
  const [sharing, setSharing] = useState<Skill | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [removing, setRemoving] = useState<string[] | null>(null);
  const [sharingMany, setSharingMany] = useState<Skill[] | null>(null);
  const [adding, setAdding] = useState<"market" | "install" | "new" | null>(
    null,
  );
  const load = (): void => {
    setError(undefined);
    client
      .request("skills/list", {}, 30_000)
      .then((p) => setSkills((p.skills as unknown as Skill[]) ?? []))
      .catch((e: Error) => setError(e.message));
  };
  useEffect(load, []);
  const notShared = useMemo(() => (skills ?? []).filter(unshared), [skills]);
  // Only those not shared, while there are any.
  const narrowed = onlyUnshared && notShared.length > 0;
  const shown = useMemo(
    () => filterSkills(skills ?? [], narrowed, query, agent),
    [skills, narrowed, query, agent],
  );
  const share = (skill: Skill, copy: SkillCopy): void => {
    setBusy(true);
    client
      .request("skills/share", { name: skill.name, path: copy.path }, 30_000)
      .then((p) => {
        setSkills((p.skills as unknown as Skill[]) ?? []);
        setSharing(null);
        notify(tf("Every agent has {} now", skill.name));
      })
      .catch(failed(t("Could not share the skill")))
      .finally(() => setBusy(false));
  };
  const turnAgent = (skill: Skill, id: string, on: boolean): void => {
    const label = AGENTS.find(([a]) => a === id)?.[1] ?? id;
    setBusy(true);
    client
      .request("skills/agents", { name: skill.name, agent: id, on }, 30_000)
      .then((p) => {
        const next = (p.skills as unknown as Skill[]) ?? [];
        setSkills(next);
        setOpen(next.find((s) => s.name === skill.name) ?? null);
        notify(
          on
            ? tf("{} has {} now", label, skill.name)
            : tf("{} no longer has {}", label, skill.name),
        );
      })
      .catch(failed(t("Could not change which agents have it")))
      .finally(() => setBusy(false));
  };
  const selecting = selected.size > 0;
  const stopSelecting = (): void => setSelected(new Set());
  const listRef = useRef<HTMLDivElement>(null);
  // The picked ones' actions float over the list, centred on it.
  const [barAt, setBarAt] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!selecting) return;
    const place = (): void => {
      const r = listRef.current?.getBoundingClientRect();
      setBarAt(r ? r.left + r.width / 2 : null);
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [selecting]);
  const dialogOpen = !!(open || sharing || removing || sharingMany || adding);
  useEffect(() => {
    if (!selecting || dialogOpen) return;
    const key = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setSelected(new Set());
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [selecting, dialogOpen]);
  const shareMany = (many: Skill[]): void => {
    setBusy(true);
    const items = many.flatMap((s) => {
      const copy = newestCopy(s);
      return copy ? [{ name: s.name, path: copy.path }] : [];
    });
    client
      .request("skills/share", { items }, 60_000)
      .then((p) => {
        setSkills((p.skills as unknown as Skill[]) ?? []);
        setSharingMany(null);
        stopSelecting();
        const failedOnes =
          (p.failed as unknown as { name: string; error: string }[]) ?? [];
        if (failedOnes.length)
          notify(
            tf(
              "Could not share {}: {}",
              failedOnes[0].name,
              failedOnes[0].error,
            ),
            "error",
          );
        else notify(tf("Every agent has {} more skills now", items.length));
      })
      .catch(failed(t("Could not share the skills")))
      .finally(() => setBusy(false));
  };
  const remove = (names: string[]): void => {
    setBusy(true);
    client
      .request("skills/remove", { names }, 60_000)
      .then((p) => {
        setSkills((p.skills as unknown as Skill[]) ?? []);
        setRemoving(null);
        stopSelecting();
        const backup = typeof p.backup === "string" ? p.backup : null;
        notify(
          names.length === 1
            ? tf("Removed {}", names[0])
            : tf("Removed {} skills", names.length),
          "info",
          backup
            ? {
                label: t("Show backup"),
                run: () => void window.aries.revealPath(backup),
              }
            : undefined,
        );
      })
      .catch(failed(t("Could not remove the skills")))
      .finally(() => setBusy(false));
  };
  if (error) return <ErrorLine message={error} onRetry={load} />;
  if (!skills)
    return (
      <SCard>
        <div className="flex p-4">
          <Spinner />
        </div>
      </SCard>
    );
  const choices = sharing ? versionsOf(sharing) : [];
  const agentLabel = AGENTS.find(([id]) => id === agent)?.[1];
  return (
    <>
      <div className="flex items-center gap-2">
        <SearchField
          value={query}
          onChange={setQuery}
          placeholder={t("Search skills")}
          className="flex-1"
        />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="sm"
              variant={agent === "all" ? "ghost" : "secondary"}
              className="h-8"
            >
              <Filter />
              {agentLabel ?? t("All agents")}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>{t("Filter by agent")}</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={agent} onValueChange={setAgent}>
              <DropdownMenuRadioItem value="all">
                {t("All agents")}
              </DropdownMenuRadioItem>
              {AGENTS.map(([id, name]) => (
                <DropdownMenuRadioItem key={id} value={id}>
                  <ProviderMark family={id} size={13} />
                  {name}
                  <span className="ml-auto pl-3 text-muted-foreground tabular-nums">
                    {skills.filter((s) => s.agents[id]).length}
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" className="h-8">
              <Plus />
              {t("Add")}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => setAdding("market")}>
              <Store />
              {t("From the skills market…")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setAdding("install")}>
              <Download />
              {t("From GitHub or a folder…")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setAdding("new")}>
              <FilePlus2 />
              {t("New skill…")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {notShared.length > 0 && (
        <div className="flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/8 py-1.5 pr-1.5 pl-3 text-[12.5px]">
          <Share2 className="size-3.5 shrink-0 text-warning" />
          <span className="flex-1">
            {notShared.length === 1
              ? t("1 skill is not shared with every agent")
              : tf(
                  "{} skills are not shared with every agent",
                  notShared.length,
                )}
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setOnlyUnshared(!narrowed)}
          >
            {narrowed ? t("Show all") : t("Show only these")}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => setSharingMany(notShared)}
          >
            {t("Share them all")}
          </Button>
        </div>
      )}
      <div ref={listRef}>
        <SCard id="setting-skills-global">
          {skills.length === 0 ? (
            <div className="p-4">
              <Empty icon={<Sparkles />} title={t("No skills yet")}>
                {t(
                  "Skills an agent keeps, in ~/.claude/skills, ~/.codex/skills or ~/.agents/skills, show here",
                )}
              </Empty>
            </div>
          ) : shown.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-8 text-[12.5px] text-muted-foreground">
              {t("No skills match")}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setQuery("");
                  setAgent("all");
                  setOnlyUnshared(false);
                }}
              >
                {t("Clear filters")}
              </Button>
            </div>
          ) : (
            shown.map((s) => (
              <SkillRow
                key={s.name}
                skill={s}
                selecting={selecting}
                selected={selected.has(s.name)}
                onToggle={() =>
                  setSelected((all) => {
                    const next = new Set(all);
                    if (next.has(s.name)) next.delete(s.name);
                    else next.add(s.name);
                    return next;
                  })
                }
                onOpen={() => setOpen(s)}
                onShare={() => setSharing(s)}
                onRemove={() => setRemoving([s.name])}
              />
            ))
          )}
        </SCard>
      </div>
      {selecting &&
        barAt !== null &&
        createPortal(
          <div
            role="toolbar"
            aria-label={t("Picked skills")}
            style={{ left: barAt }}
            className="fixed bottom-6 z-40 flex whitespace-nowrap -translate-x-1/2 animate-in items-center gap-1 rounded-xl border bg-popover p-1.5 text-[12.5px] text-popover-foreground shadow-lg duration-150 fade-in-0 slide-in-from-bottom-2"
          >
            <Button
              size="icon"
              variant="ghost"
              className="size-7"
              onClick={stopSelecting}
              aria-label={t("Clear selection")}
            >
              <X />
            </Button>
            <span className="px-1 whitespace-nowrap tabular-nums" role="status">
              {tf("{} selected", selected.size)}
            </span>
            {!shown.every((s) => s.magpie || selected.has(s.name)) && (
              <Button
                size="sm"
                variant="link"
                className="h-7 px-1 text-[12.5px]"
                onClick={() =>
                  setSelected(
                    new Set([
                      ...selected,
                      ...shown.filter((s) => !s.magpie).map((s) => s.name),
                    ]),
                  )
                }
              >
                {t("Select all")}
              </Button>
            )}
            <span className="mx-1 h-4 w-px bg-border" aria-hidden />
            <Button
              size="sm"
              variant="ghost"
              className="h-7"
              disabled={
                busy || !skills.some((s) => selected.has(s.name) && unshared(s))
              }
              onClick={() =>
                setSharingMany(
                  skills.filter((s) => selected.has(s.name) && unshared(s)),
                )
              }
            >
              <Share2 />
              {t("Share with every agent")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 text-destructive hover:text-destructive"
              disabled={busy}
              onClick={() => setRemoving([...selected])}
            >
              <Trash2 />
              {t("Remove")}
            </Button>
          </div>,
          document.body,
        )}
      <p className="px-1 text-[12px] leading-snug text-muted-foreground">
        {t(
          "Shared skills are kept in ~/.agents/skills, which Codex and the Gemini CLI read; Aries links them for Claude, Grok and Antigravity, in Aries and out of it. Agents have a change from their next message.",
        )}
      </p>
      <SkillDetail
        skill={open}
        busy={busy}
        onAgent={(id, on) => open && turnAgent(open, id, on)}
        onClose={() => setOpen(null)}
        onShare={() => {
          setSharing(open);
          setOpen(null);
        }}
      />
      <Modal
        open={sharing !== null}
        onOpenChange={(o) => !o && setSharing(null)}
        width={520}
        title={tf("Share {} with every agent?", sharing?.name ?? "")}
        about={
          choices.length > 1
            ? t(
                "There are versions of it that differ. Pick the one to keep; the others are moved aside, not deleted.",
              )
            : t(
                "It moves to ~/.agents/skills, and every agent reads it from there, the one it was kept for too.",
              )
        }
        footer={
          <>
            <Button variant="ghost" onClick={() => setSharing(null)}>
              {t("Cancel")}
            </Button>
            {choices.length === 1 && sharing && (
              <Button
                disabled={busy}
                onClick={() => share(sharing, choices[0])}
              >
                {busy && <Spinner className="size-3.5" />}
                {t("Share it")}
              </Button>
            )}
          </>
        }
      >
        {choices.length > 1 && sharing && (
          <div className="flex flex-col gap-1 pb-3">
            {choices.map((c) => {
              const places = sharing.copies
                .filter((o) => o.version === c.version)
                .map((o) => PLACES[o.place] ?? o.place);
              return (
                <div
                  key={c.path}
                  className="flex items-center gap-2 rounded-lg border pr-2 hover:bg-accent"
                >
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => share(sharing, c)}
                    className="flex min-w-0 flex-1 flex-col px-3 py-2.5 text-left disabled:opacity-60"
                  >
                    <span className="flex items-center gap-2 text-[13px]">
                      {tf("The one in {}", places.join(", "))}
                      {c.updated ? (
                        <span className="text-[11px] text-muted-foreground">
                          {day(c.updated)}
                        </span>
                      ) : null}
                    </span>
                    {c.description && (
                      <span className="line-clamp-2 text-[12px] text-muted-foreground">
                        {c.description}
                      </span>
                    )}
                    <span className="truncate font-mono text-[11px] text-muted-foreground/80">
                      {c.shown}
                    </span>
                  </button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-7 shrink-0"
                    aria-label={t("Show in Finder")}
                    title={t("Show in Finder")}
                    onClick={() => void window.aries.revealPath(c.path)}
                  >
                    <FolderOpen className="size-3.5" />
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </Modal>
      <Confirm
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={
          removing?.length === 1
            ? tf("Remove {}?", removing[0])
            : tf("Remove {} skills?", removing?.length ?? 0)
        }
        about={t(
          "No agent will have it from its next message. Its folders are moved to the backup folder of Aries, not deleted; a link to a folder another tool keeps is only taken out.",
        )}
        confirm={t("Remove")}
        onConfirm={() => removing && remove(removing)}
      />
      <Modal
        open={sharingMany !== null}
        onOpenChange={(o) => !o && setSharingMany(null)}
        width={480}
        title={tf(
          "Share {} skills with every agent?",
          sharingMany?.length ?? 0,
        )}
        about={
          (sharingMany ?? []).some((s) => s.versions > 1)
            ? t(
                "Some have versions that differ: the one changed last is kept, the others are moved aside, not deleted.",
              )
            : t(
                "They move to ~/.agents/skills, and every agent reads them from there.",
              )
        }
        footer={
          <>
            <Button variant="ghost" onClick={() => setSharingMany(null)}>
              {t("Cancel")}
            </Button>
            <Button
              disabled={busy}
              onClick={() => sharingMany && shareMany(sharingMany)}
            >
              {busy && <Spinner className="size-3.5" />}
              {t("Share it")}
            </Button>
          </>
        }
      >
        <div className="flex flex-wrap gap-1.5 pb-3">
          {(sharingMany ?? []).map((s) => (
            <Badge key={s.name} tone={s.versions > 1 ? "warning" : "muted"}>
              {s.name}
            </Badge>
          ))}
        </div>
      </Modal>
      <SkillsMarket
        open={adding === "market"}
        onOpenChange={(o) => !o && setAdding(null)}
        onDone={setSkills}
      />
      <InstallSkills
        open={adding === "install"}
        onOpenChange={(o) => !o && setAdding(null)}
        onDone={setSkills}
      />
      <NewSkill
        open={adding === "new"}
        onOpenChange={(o) => !o && setAdding(null)}
        onDone={setSkills}
      />
    </>
  );
}
