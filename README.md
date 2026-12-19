<p align="center">
  <img src="assets/orca-mascot.png" width="144" height="144" alt="Pod Control orca wearing a Git cap">
</p>
<h1 align="center">Pod Control — Git for Orca</h1>

Open a parent folder in Orca to review changes across all its Git repositories. Work directly on the current branches of `api/`, `web/`, and `docs/` from one sidebar. Each repository starts expanded, and you can collapse the ones you want to hide.

Click a changed file to preview its diff in the main editor. Double-click to keep it in a separate tab.

## Install on Windows

Version 0.3.0 uses a local folder install. It expects Orca’s CLI at `%LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe` and opens diffs with the local plugin ID `local.workspace-changes`.

Use Orca Desktop 1.4.274 or newer with `orca` and Git available in PowerShell. Tested with Orca 1.4.313 and Git for Windows 2.55.

```powershell
git clone https://github.com/katsuotz/pod-control.git
Set-Location pod-control
orca plugin install .
```

Review the permissions Orca displays. If you trust the code, run the approval command Orca prints. The plugin runs a Node.js worker with your account’s file and Git access. It can open files and workspaces, read agent status, save its settings, and launch an agent when you choose **Generate Commit Message**.

Open your parent folder in Orca, then select **Pod Control** in the sidebar. You can also open the panel from PowerShell.

```powershell
orca plugin open local.workspace-changes --panel scm
```

## Review changes

- **Find a file.** Filter by repository or path. Switch between a flat list and a folder tree using the sidebar toolbar. Orca remembers your choice.
- **Read a diff.** Choose **Split** or **Unified**. Highlights show exactly which text changed within a line. Expand a gap for more context or choose **Show full file** to read the surrounding code in the diff.
- **Compare images.** PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, and SVG files open in preview mode. Modified images appear side by side. Choose **Swipe** and drag the divider to compare them, or **100%** to inspect pixels at their original size. For SVGs, **Code** opens the text diff. Each version can be up to 12 MiB and 40 megapixels.
- **Stage selected lines.** Click the `+` or `−` beside a change. Shift-click another sign to select a range in the same hunk. Select both the removed and added lines to stage a replacement together. Use the button above the hunk to stage or unstage the selection.
- **Stage a whole hunk.** With no lines selected, use **Stage hunk** or **Unstage hunk**. **Discard** asks for confirmation before removing an unstaged hunk. These actions require a complete text diff for a modified, tracked file.
- **Resolve conflicts.** Open a text file under **Merge Changes**. For each conflict, accept the current side, the incoming side, or both. Choose **Edit Result** to write your own resolution. Each choice updates the working file. Stage it separately after reviewing the result.

## Explore commit history

The **Commits** pane follows the repository you select. Click a file or focus a commit message box to switch repositories. Drag the divider above **Commits** to resize the pane. Orca saves the height. Double-click the divider to reset it to 40%.

- **Browse branches.** Choose **Current Branch** or **All Branches** to see the commit graph. Scroll down to load older commits.
- **Check what will sync.** **Incoming** shows commits on the upstream branch that you’re missing. **Outgoing** shows local commits the upstream branch lacks. Both use the last fetched state. Fetch first for the latest comparison.
- **Find a commit.** Click the search icon and choose message, author, hash prefix, or date. Dates use your local calendar and the commit timestamp. Enter them as `YYYY-MM-DD`.
- **Review a commit.** Right-click a commit and choose **Open Changes**. Use **Changed files** to filter and jump between read-only diffs in the same tab. Merge commits are compared with their first parent.
- **Trace one file.** Choose **File History** on a tracked file to see its previous changes.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Alt+↓` / `Alt+↑` | Next / previous visible changed file |
| `Ctrl+F` | Search diff hunks, including offscreen changes |
| `Enter` / `Shift+Enter` | Next / previous result in diff search |
| `F7` / `Shift+F7` | Next / previous hunk or conflict |
| `Esc` | Cancel a focused discard confirmation |

## Settings and local files

Choose **GitHub**, **VS Code**, **Catppuccin**, or **Off** in the diff’s syntax menu. Red and green change backgrounds stay visible with syntax highlighting off.

The repository scan depth defaults to three levels. Adjust it in the plugin settings, or use **Refresh** after adding a repository. Automatic fetching is off by default.

Orca needs a file for each custom editor tab. Pod Control creates small `.orcadiff` files in `.orca-workspace-changes/` under the folder you opened. Each file contains only a tab ID. The worker reads the diff from Git.

## License and credits

[MIT](LICENSE). Based on [Git Source Control](https://github.com/rekanara/git-source-control-orca-plugin) by Rekanara Digital Labs. Syntax highlighting uses a bundled copy of [PrismJS](editor/syntax/README.md) under its [MIT license](editor/syntax/LICENSE).
