import { REWORK_REASONS } from "../core/ledger.ts";
import { THREAD_ROLES } from "../core/roles.ts";
import { adapters } from "./views.ts";

const ADAPTERS = adapters.map(({ id }) => id).join("|");

export const help = `TP (Tern Project)

tp init <slug> [--name NAME] [--goal GOAL] [--repo PATH ...]
    [--coordinator-profile NAME] [--thread-profile NAME]
tp help
tp skill
tp open <slug> [--frontend ID] [--profile NAME] [--fresh] [--coordinator-only] [--no-ticker] [--json]
tp recover <slug> [--json]
tp list [--all] [--json]
tp context [<slug>] [--frontend ID] [--json]
tp context [<slug>] --active [--frontend ID]
tp context <slug> --brief
tp chat <slug> [--title TITLE] [--repo PATH] [--profile NAME] [--no-quiet] [--frontend tern] [--json]
tp claim <slug> --repo PATH_OR_ID [--branch NAME] --note TEXT [--owner NAME] [--json]
tp unclaim <slug> <id> [--json]
tp claims <slug> [--json]
tp submit-pr <slug> <PR_URL> [--note TEXT] [--author-family codex|claude|gemini] [--json]
tp board <slug> [--frontend ID] [--json]
tp dashboard [<slug>] [--frontend TERN_ID] --json
tp dashboard install [<slug>] [--frontend ID]
tp view list <slug> [<id>|coordinator] [--frontend ID] [--launch-id ID] [--json]
tp view close <slug> <id|coordinator> [--frontend ID] [--launch-id ID] [--json]
tp view snapshot <slug> <id|coordinator> [--json]
tp quota --json
tp profile choose <slug> <name> [name ...]
tp coordinator attach <slug> [--frontend ID] [--launch-id ID] [--json]
tp coordinator restart <slug> [--profile NAME] [--fresh] [--frontend ID] [--json]
tp coordinator prompt <slug> (--text TEXT | --text-file FILE) [--launch-id ID] [--request-id ID] [--json]
tp coordinator stop <slug> [--launch-id ID] [--turn TURN] [--json]
tp dispatcher start <slug> [--profile NAME] [--fresh] [--json]
tp dispatcher stop <slug> [--json]
tp dispatcher restart <slug> [--profile NAME] [--fresh] [--json]
tp dispatcher status <slug> [--json]
tp dispatcher prompt <slug> (--text TEXT | --text-file PATH) [--request-id ID] [--json]
tp dispatcher attach <slug> [--frontend tern] [--json]
tp set <slug> KEY VALUE [--json]
tp set <slug> frontend ID|default
tp set <slug> branch_owner OWNER|""
tp set <slug> repos.replace OLD_PATH NEW_PATH [--json]
tp pause|resume|archive|unarchive <slug>
tp thread start <slug> --title TITLE --task-file FILE [--repo PATH] [--base REF]
    [--kind worktree|tab|checkout] [--profile NAME] [--role ${THREAD_ROLES.join("|")}] [--from-task TITLE] [--reviews URL] [--request-id ID]
    [--track TRACK/BATCH[/STAGE]] [--quiet | --no-quiet] [--frontend ID] [--json]
tp thread list <slug> [--frontend ID] [--json]
tp thread show <slug> <id> [--frontend ID] [--json]
tp thread focus <slug> <id> [--frontend ID] [--launch-id ID]
tp thread stop <slug> <id> [--launch-id ID] [--turn TURN] [--json]
tp thread attach <slug> <id> [--frontend ID] [--launch-id ID] [--cursor CURSOR] [--json]
tp thread events <slug> <id> [--frontend ID] [--cursor CURSOR] [--json]
tp thread delivery <slug> <id> [--request-id ID] [--json]
tp thread restart <slug> <id> [--profile NAME] [--role ${THREAD_ROLES.join("|")}] [--fresh] [--quiet | --no-quiet] [--revoke] [--frontend ID] [--json]
tp thread defer <slug> <id> [--github URL] [--base REF] [--text TEXT | --text-file FILE] [--json]
tp thread recheck <slug> <id> --ref REF [--fresh] [--json]
tp thread ack <slug> <id>
tp thread resolve <slug> <id> [--json]
tp thread cleanup <slug> <id> [--dry-run] [--ignore-keep]
tp gc <slug> [--dry-run] [--ignore-keep] [--json]
tp thread prompt <slug> <id> (--text TEXT | --text-file FILE) [--launch-id ID] [--request-id ID] [--json]
    [--reason ${REWORK_REASONS.join("|")}]
tp review record <slug> <id> [--round N] [--verdict PASS|APPROVE|BLOCK] [--score N]
    [--counts P0,P1,P2,P3] [--head SHA] [--json]
tp interaction answer <slug> <interaction-id> (--option ID | --text TEXT) [--launch-id ID] [--json]
tp interaction show <slug> <interaction-id> [--json]
tp thread next <slug> <id> [--add TEXT] [--line N [--launch-id ID] [--request-id ID]]
tp report --thread <slug>/<id> --percent N --activity TEXT [--waiting] [--waiting-seconds N]
tp activity list <slug>
tp activity show <slug> <id>
tp activity note|ask|decide <slug> <id> (--text TEXT | --text-file FILE) [--request-id ID] [--json]
tp activity pin <slug> <id> [--text FOCUS | --text-file FILE] [--json]
tp activity unpin <slug> <id> [--json]
tp inbox list <slug>
tp inbox done <slug> [id ... | --all] [--json]
tp gate add <slug> --kind dispatch|merge|decision --title TITLE [--summary SUMMARY]
    [--behavior TEXT] [--architecture TEXT] [--risks TEXT] [--ref REF] [--track TRACK[/BATCH[/STAGE]]] [--option TEXT ...] [--json]
tp gate list <slug> [--all] [--json]
tp gate resolve <slug> <id> --action approve|reject|defer|close [--choice TEXT] [--note TEXT] [--json]
tp track add <slug> --title TITLE [--source THREAD] [--goal TEXT] [--json]
tp track batch <slug> <track>/<batch> [--title TITLE] [--after BATCH,BATCH] [--thread THREAD] [--pr URL]
    [--stages-file FILE] [--done TEXT | --hold TEXT | --resume] [--json]
tp track stage <slug> <track>/<batch>/<stage> [--status pending|running|done|failed|skipped]
    [--thread ID] [--gate ID] [--note TEXT] [--advance] [--json]
tp track shelve <slug> <track> --reason TEXT --revisit TEXT [--json]
tp track resume <slug> <track> [--json]
tp track list <slug> [--all] [--json]
tp routine list <slug>
tp routine approve <slug> <name>
tp ticker start|status|stop|run
tp ticker tick <slug>
tp frontend list [--json]
tp frontend add <id> --adapter ${ADAPTERS} [--settings JSON] [--update]
tp frontend enable|disable <id>
tp doctor [slug] [--profile NAME]

Run tp context from a project directory to omit the slug. context --active folds
resolved threads into a count and keeps every other section. list --all includes
archived projects. Use --root PATH to select a TP root.
Use --task-file - or --text-file - to read multiline text from standard input.
project.local.toml overrides local settings and may replace the entire repo
list. tp set branch_owner writes to project.local.toml and creates it if needed.
An empty owner uses the usual branch prefix even if project.toml sets an owner.
Other tp set commands edit the file supplying the key or repo list, using
project.toml for a new key or list.
gate add takes --summary or at least one of --behavior, --architecture and --risks.
track batch adds a batch (--title required) or updates an existing one. The
state of a batch comes from its thread, gates and PR. --pr, and --thread with a
resolved thread, ask GitHub once whether the PR merged; run it again to refresh.
--stages-file reads an ordered JSON array of stage definitions. Each needs an
id and title. Optional gate.kind takes decision, dispatch or merge and requires
approval before entering the stage. --advance checks the batch now; the ticker
also checks it. Approval makes the stage ready in the Inbox. Start it explicitly
with thread start --track TRACK/BATCH/STAGE. It takes title, role, profile, repo
and taskFile or prompt defaults from the stage. Relative taskFile paths start at
the project directory. An explicit --gate must identify a gate for that stage.
A track finishes when all its batches are done; list hides it without --all.
thread prompt and next --line start a turn when idle and require steering
support during an active turn. Check pending input with thread show or attach
and submit a decision with interaction answer. Use --launch-id to guard an
action against a replaced launch. view list and close can target old launch IDs
when an owner is supplied. thread stop interrupts the active turn (or checks
the specified --turn). The launch keeps its session for the next prompt.
thread prompt --reason enters in the ledger why the thread goes on; without it the
reason is prompt. Before a reviewer's next round TP keeps its report.md as
report-r<n>.md beside it.
A reviewer's verdict enters the ledger once its turn ends, read from the
conclusion in its report. review record enters one that was missed, from the
current report or the kept one that closes round --round; options replace or
supply what it does not say. A round whose report is gone needs --verdict. The
same report and round are entered once: to correct a verdict, correct the
report first. The command fails when the ledger cannot be written.
thread restart --profile switches an open thread to another allowed profile
in place (same thread, worktree, branch, scratch, library and report). The same
client resumes its session with the new model, thinking setting and mode (those
the profile leaves out return to what the client reports a new session starts
with; when it cannot tell, use --fresh); another
client (or routing) needs --fresh. A running turn needs --revoke to end it now.
thread restart --role changes the role and resumes the existing session.
New Triager threads default to --quiet. Use --no-quiet to enable notifications.
report --waiting is for a client that a background task wakes: declare it before
ending the turn, and the stopped-without-report alert is held for 900 seconds, or
--waiting-seconds (1..3600). A later report without it, a new turn or an exit ends
the wait. A client that starts no turn of its own waits in the foreground instead.
Without a declaration an idle thread is reported after idle_grace_seconds (45).
coordinator restart gracefully closes an idle runner and reopens its session.
While a turn is active, finish it before retrying.
--fresh or a different --profile starts a new session.
thread cleanup and gc preview without writing files when given --dry-run.
--ignore-keep overrides cleanup.json retention; all other safety checks apply.
Each Worker and coordinator has a local execution process. Multiple frontends
can attach to the same launch. Closing a view leaves its runner and pending
input in place. New roots prefer cli. Use --frontend ID to select a registered
frontend. Otherwise TP uses the project preference, then the root default. Set the project preference to default to inherit again.
An explicit unavailable endpoint fails before dispatch. open can fall back to
cli when the preferred endpoint is unavailable.
thread start requires its selected or preferred frontend. frontend list shows
the operations the probed endpoint supports.`;
