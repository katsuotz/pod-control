# Workspace Changes for Orca

Open one folder in Orca and review Git changes across all the repositories inside it. The sidebar shows each repository’s branch and changed files. Click a file to open its diff in the main editor, or double-click to keep it in a separate tab.

You can work directly on your current branches. For example, open a folder containing `api/`, `web/`, and `docs/` and review all three repositories without creating worktrees.

## Install on Windows

Version 0.3.0 uses a local folder install. It expects Orca’s CLI at `%LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe` and opens diffs with the local plugin ID `local.workspace-changes`.

Use Orca Desktop 1.4.274 or newer with `orca` and Git available in PowerShell. Tested with Orca 1.4.313 and Git for Windows 2.55.

```powershell
git clone https://github.com/katsuotz/orca-workspace-changes.git
Set-Location orca-workspace-changes
orca plugin install .
```

Review the permissions Orca displays. If you trust the code, run the approval command Orca prints. The plugin runs a Node.js worker with your account’s file and Git access. It can open files and workspaces, read agent status, save its settings, and launch an agent when you choose **Generate Commit Message**.

Open your parent folder in Orca, then select **Workspace Changes** in the sidebar. You can also open the panel from PowerShell.

```powershell
orca plugin open local.workspace-changes --panel scm
```

## Review changes

- **Find a file.** Filter by repository or path. Switch between a flat list and a folder tree using the sidebar toolbar. Orca remembers your choice.
- **Read a diff.** Choose **Split** or **Unified**. Highlights show exactly which text changed within a line. Expand a gap for more context or choose **Show full file** to read the surrounding code in the diff.
- **Stage part of a file.** Use **Stage hunk** or **Unstage hunk** above a block of changes. For unstaged changes, **Discard** asks for confirmation before permanently removing that block. Hunk actions require a complete text diff for a modified, tracked file.
- **Review history.** Choose **Show Commit History** on a repository or **File History** on a tracked file. Select a historical change to open a read-only diff in the main editor. Merge commits are compared with their first parent.

| Shortcut | Action |
| --- | --- |
| `Alt+↓` / `Alt+↑` | Next / previous visible changed file |
| `F7` / `Shift+F7` | Next / previous hunk in the diff |
| `Esc` | Cancel a focused discard confirmation |

## Settings and local files

Choose **GitHub**, **VS Code**, **Catppuccin**, or **Off** in the diff’s syntax menu. Red and green change backgrounds stay visible with syntax highlighting off.

The repository scan depth defaults to three levels. Adjust it in the plugin settings, or use **Refresh** after adding a repository. Automatic fetching is off by default.

Orca needs a file for each custom editor tab. Workspace Changes creates small `.orcadiff` files in `.orca-workspace-changes/` under the folder you opened. Each file contains only a tab ID. The worker reads the diff from Git.

## License and credits

[MIT](LICENSE). Based on [Git Source Control](https://github.com/rekanara/git-source-control-orca-plugin) by Rekanara Digital Labs. Syntax highlighting uses a bundled copy of [PrismJS](editor/syntax/README.md) under its [MIT license](editor/syntax/LICENSE).
