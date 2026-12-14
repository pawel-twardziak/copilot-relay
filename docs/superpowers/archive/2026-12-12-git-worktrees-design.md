# Git worktrees for Copilot Sessions

> **Archived 2026-12-14, not implemented.** Dropped for now: worktree skills cover most of the need. A parent can create
> a worktree itself and pass its path as `folder` in `create_session`; the child then starts there, and the user approves
> the folder on the card. Reconsider if agents often skip the worktree, work gets lost on resume, or abandoned worktrees
> become a problem. The text was revised after a review against 5053eec, but the revision was not reviewed again.

Proposal for the Electron desktop app, based on 5053eec. The first release lets two children edit the same tracked file independently and resume their own edits after a restart. The user can find both branches and inspect both diffs before integrating either one.

Revised 2026-12-12 after a review against the code and git 2.53. The decisions taken then are marked **(decided)**.

## Product decisions

Both New session and the delegation approval card show the same Workspace selector. An agent may propose a folder. The user controls the mode and confirms it with Start or Approve.

| Mode | Who chooses isolation | Startup behavior |
| --- | --- | --- |
| Auto (Agent managed) | Agent and its skills | Start in the selected folder. Relay leaves workspace decisions to the normal agent workflow. |
| Shared | User | Start in the selected folder. Tell the agent to stay there and skip creation of another worktree. This grants no read-only protection. |
| Isolated | Relay | Create one new branch and linked checkout before starting the SDK session. The agent uses that checkout for this task. |

Default manual starts to Auto. Default delegated starts to Isolated when eligible, including when the parent is itself in a worktree. A reviewer can use Shared to see pending edits. Do not infer roles from free text. For unavailable isolation, show the reason and require an explicit Auto or Shared choice on the card. Never silently downgrade a worktree request.

Isolation is unavailable for: no Git or a Git older than 2.36, a folder outside a repository, no commits, a bare repository, a source that is itself a submodule, a subfolder that is not in the source commit, and a folder Git cannot read. Each has its own reason. A linked worktree of a bare repository is eligible. A repository that contains submodules is eligible, with a warning that their folders start empty.

Show the selected folder and mode before confirmation. For Isolated, show the source revision and explain where Relay will create the checkout. The following rules apply to Isolated starts.

- Show the source branch (or detached HEAD), short commit and relative subfolder. Always explain that only committed files at that revision are included. Highlight staged, unstaged and untracked work with an acknowledgement before isolated start. Ignored files such as local secrets and installed dependencies stay behind, and so do untracked agent definitions, which the card may still offer from the parent's list. Relay performs no automatic installs, commits, stashes or copying. Agent setup remains subject to normal permissions. Reconfirm if source identity, revision or dirty flag changes.
- Use the selected checkout's HEAD, including when delegating from a linked worktree. Preserve the relative working directory inside the checkout. Reject an absent or escaping subfolder before anything is created. A separate checkout isolates ordinary file edits and the Git index. Agents still share Git references, machine resources, permissions, ports and access to other paths.

### When Relay inspects a folder

`git status` runs clean filters configured in the repository, also with fsmonitor switched off. The folder of a card is written by an agent, so:

- The card inspects automatically only a local folder in the parent's own repository (the same checkout root). For any other folder it shows **Check this folder**, and nothing but path and revision lookups, which run no configured program, happens before the click.
- A network folder is not touched at all before the click. The click permits its inspection.
- Picking Isolated, or picking a folder in the native picker while Isolated is selected, counts as that click. New session starts in Auto, so it inspects nothing until Isolated is picked.

### Form behavior

| Selected mode | Inspection | Start / Approve |
| --- | --- | --- |
| Auto or Shared | any state, also none | enabled |
| Isolated | running | disabled; Auto and Shared stay selectable |
| Isolated | eligible, clean | enabled |
| Isolated | eligible, uncommitted work | disabled until acknowledged |
| Isolated | waiting for a click | disabled, with **Check this folder** |
| none ("Choose…") | isolation unavailable, reason shown | disabled until Auto or Shared is picked |

A folder change drops the inspection and the acknowledgement. A mode the user picked stays, and a default the user did not touch is worked out again. If the source changed between the inspection and the start, nothing is created, the form shows the new state and asks again.

### What the window shows

- Session header: mode, branch (Isolated only) and absolute path with a copy action. A checkout that is on another branch than the recorded one shows a warning with both names.
- Sidebar: a managed checkout's group is titled with the repository folder name and its branch, so two isolated sessions of one repository can be told apart. Keep parent/child navigation across folder groups.
- Changes follow the actual checkout.
- A history fork of an Isolated session shares the original checkout and asks for confirmation that says so. Other forks ask nothing, as today.
- Adopting or releasing a session changes no files.

## Creating the checkout

- **Location (decided).** `<checkouts root>/<id>/<repository folder name>`, branch `relay/<id>`, where id is 12 hexadecimal digits of a random UUID. The root is `%LOCALAPPDATA%\CopilotSessions\checkouts` on Windows, because userData is in the roaming profile there and long paths are a problem, and `userData/relay-checkouts` elsewhere. Reject any canonical ancestor named `.worktrees` or `worktrees`, because the installed Copilot finishing skill uses those names to infer cleanup ownership. A repository folder with such a name is replaced by `repo` in the path.
- **Hooks are off (decided).** Repository hooks do not run during Relay's `worktree add`. A `post-checkout` hook could install dependencies, and its failure makes Git report a failed add for a complete checkout. Filters, including LFS, do run, as the files would be wrong without them. Hooks work normally for the agent afterwards.
- An existing branch named `relay` makes every `relay/<id>` branch impossible. Say that instead of showing Git's message.
- Creation may take minutes on a large repository. Show that it is running. The child's setup deadline starts after it.
- **Retry (decided).** When the checkout was created but the session did not start (a wrong command, an agent or model that is not offered), the next attempt from the same form reuses that checkout, if no session is bound to it, the source is unchanged and it is still untouched. Otherwise the form shows the earlier path and asks for a fresh confirmation for a new checkout.

## Superpowers and session instructions

Keep installed skills unchanged. Relay works with and without Superpowers. Assign a workspace once per approved session. Creating a distinct checkout for an approved child is intentional, even when its parent is isolated.

- **Auto** leaves the agent's usual instructions intact. Relay neither provisions nor adopts a checkout the agent creates later. Changing directory in a shell does not update the SDK session's working directory.
- **Shared** records the user's explicit preference to work in place. Tell the agent to skip worktree creation, including when using `superpowers:using-git-worktrees`. If the selected folder is already linked, preserve it and its branch.
- **Isolated** passes the verified working directory to the SDK before the first prompt. Tell the agent to run Step 0 of `superpowers:using-git-worktrees` when using that skill. Distinct canonical Git and common directories with no superproject mean it should skip creation and proceed to project setup. If the checkout's identity differs, stop and report the mismatch. Never create a replacement, switch to the parent or request isolation again for this session.
- **Paths in an Isolated task.** Parents are told to name the relevant files, so a task often holds absolute paths in the parent's checkout. Give the agent both roots and the rule: a path under the source root means the same relative path under its own root, and nothing under the source root is edited. This is guidance, not a sandbox.
- **Result of an Isolated child.** Its report names its branch, its commits and whether uncommitted changes remain. The parent is told the branch together with the folder when the child is created.
- For Shared and Isolated, tell the agent to preserve the assigned checkout and branch when finishing. With `superpowers:finishing-a-development-branch`, keep the work as-is and report results. Do not merge locally, which would switch branches in the main checkout. Do not run checkout removal, pruning, branch deletion or an exit tool that destroys the workspace. Children still use `report_result` once. The user handles integration and cleanup separately.
- This location convention and the prompt guidance cannot guarantee that arbitrary shell commands or future skill versions will comply. Relay controls provisioning, verification and its own cleanup behavior.
- Regenerate workspace instructions on create, resume, restart and prompt edits. Keep them separate from user-editable settings.
- The first child message keeps `[folder …]` with the parent's folder as its second line, because the app and the broker use that format to resolve links. The child's working directory, mode and manager follow on lines of their own, and the text says that the parent's folder is context only. The app hides all these lines in the transcript, search and fork prefill. Preserve the sender's folder in relay metadata.

## Lifetime and recovery

Keep checkouts and branches on close, delete, restart and failed setup. The delete dialog explains what remains. Offer a local list of managed worktrees, including incomplete creates and sessions since deleted, with branch, location, state and copyable recovery information. After a failed create, record what actually exists: folder, worktree registration, branch. Persist each mode across restarts. A history fork inherits the same mode and checkout without provisioning. Existing sessions without metadata retain their current behavior.

Reopening an Isolated session checks the recorded checkout's identity: root, Git directory, common directory and linked registration. A missing or replaced checkout blocks resume with an actionable diagnostic. Newer commits are allowed. **Another branch or a detached HEAD does not block (decided):** a rebase in progress detaches HEAD, and agents rename branches. The session opens with a visible warning, and its instructions name the recorded and the current branch. A Setup or context window change that restarts Copilot makes the same check before it closes the running session.

For v1 cleanup is manual. Close users of the checkout, inspect status including ignored files, preserve needed files and commits, integrate the branch separately, then use ordinary git worktree remove on the exact checkout if appropriate. Git refuses to remove a checkout with initialized submodules without force. Retain the branch. Never remove an arbitrary folder or force removal. No automated merges, sandbox, read-only mode, broker API change or worktree creation for web/CLI clients in this release.

## Open before implementation

Copilot has a list of trusted folders, and a new checkout is a folder it has not seen. It is not known whether MCP servers, hooks, custom agents and saved per-location approvals behave there as in the source folder. Task 0 of the plan probes this. If something is lost, this section is replaced by a decision before Task 4 starts.

## Acceptance

- Manual Auto leaves the agent free to manage isolation. Shared creates no checkout and conveys the explicit preference even when Git is unavailable.
- With Superpowers enabled, verify that Step 0 recognizes the linked checkout, setup runs there and finishing leaves the branch and directory intact. Repeat without the plugin. A managed session creates exactly one checkout across start, resume, prompt edit and fork.
- Start two isolated children from the same commit, edit one file differently in all three directories, and verify separate staging and Changes views. After restart each child resumes its own copy. A failed or rejected request never starts an agent in the parent directory. Closing or deleting one session leaves the other sessions and all files intact.
- A child given an absolute path in the parent's checkout edits its own copy.
- A session whose checkout is in the middle of a rebase, or whose branch was renamed, reopens with a warning.
- A card that proposes a folder outside the parent's repository runs no program configured there before the user's click.
- A failed save of the session's workspace record leaves no running session, and the next Approve makes one child.
