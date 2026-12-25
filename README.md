<p align="center">
  <img src="assets/orca-mascot.png" width="144" height="144" alt="Pod Control orca wearing a Git cap">
</p>
<h1 align="center">Pod Control — Git for Orca</h1>

Open one parent folder in Orca and review its Git repositories together. Work directly on each repository’s current branch, stage individual lines, and explore commit history from one sidebar.

![Split code diff, repository changes and commit graph in the Trail Atlas sample workspace](assets/screenshots/code-review.png)

## Install

Use Orca Desktop 1.4.274 or newer with its CLI enabled and Git 2.47 or newer on your PATH. Pod Control works with local repositories and paired Orca servers on Windows, macOS, and Linux. On Linux, **Open Commit in Browser** uses `xdg-open`.

**Windows and macOS**

```sh
orca plugin install katsuotz/pod-control
```

**Linux**

```sh
orca-ide plugin install katsuotz/pod-control
```

To install from a mirror, replace `katsuotz/pod-control` with its HTTPS or SSH Git URL. To install from a local checkout, run the same command with `.` from the plugin directory.

Review the permissions and run the approval command Orca prints if you trust the plugin. Pod Control runs a Node.js worker with your account’s file and Git access. It can open files and workspaces, read agent status, and save settings. Commit message generation and commit chat actions can send Git context to the agent you select.

Open the folder containing your repositories and select **Pod Control** in the sidebar. Click a file in **Changes** or **Staged Changes** to preview its diff. Each click reuses the workspace’s **Changes** tab. Double-click a file to keep its diff in a separate tab.

### Paired Orca servers

Install Pod Control on the computer where you open the sidebar. On the paired computer that holds the repositories, use Orca 1.4.321 or newer with the same Pod Control source. From the project root, run `orca plugin dev load ./worker` (`orca-ide` on Linux). Review the access Orca lists for **Pod Control Host** and follow its approval prompt. Use a trusted folder: Orca reloads changes to approved development code automatically. The host worker runs alongside the desktop plugin without adding another sidebar.

Open the paired workspace and click **Refresh**. The sidebar shows the host alongside the workspace name. Git, credentials, hooks and preview files stay on the host. The sidebar sends actions through Orca's paired CLI and opens the results on the viewing computer. The CLI passes request data, including commit messages, as process arguments. Use only trusted computers.

## Review changes

- **Find a file.** Filter by repository or path. Switch between a flat list and a folder tree using the sidebar toolbar. Orca remembers your choice.
- **Read a diff.** Choose **Split** or **Unified**. Highlights show exactly which text changed within a line. Expand a gap for more context or choose **Show full file** to read the surrounding code in the diff.
- **Compare images.** PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, and SVG files open in preview mode. Modified images appear side by side. Choose **Swipe** and drag the divider to compare them, or **100%** to inspect pixels at their original size. For SVGs, **Code** opens the text diff. Each version can be up to 12 MiB and 40 megapixels.
- **Stage selected lines.** Click the `+` or `−` beside a change. Shift-click another sign to select a range in the same hunk. Select both the removed and added lines to stage a replacement together. Use the button above the hunk to stage or unstage the selection.
- **Stage a whole hunk.** With no lines selected, use **Stage hunk** or **Unstage hunk**. **Discard** asks for confirmation before removing an unstaged hunk. These actions require a complete text diff for a modified, tracked file.
- **Resolve conflicts.** Open a text file under **Merge Changes**. For each conflict, accept the current side, the incoming side, or both. Choose **Edit Result** to write your own resolution. Each choice updates the working file. Stage it separately after reviewing the result.
- **Commit and sync.** Local changes take priority. Once the working tree is clean, the main button shows **Pull** for incoming commits, **Push** for outgoing commits, or **Sync** for both. The counts show incoming (↓) and outgoing (↑) commits. Pull only fast-forwards. Sync asks for confirmation before pulling and pushing. A conflict stops the push.

![Swipe comparison of two SVG trail maps in the sample workspace](assets/screenshots/image-review.png)

## Explore commit history

The **Commits** pane follows the repository you select. Click a file or focus a commit message box to switch repositories. Drag the divider above **Commits** to resize the pane. Orca saves the height. Double-click the divider to reset it to 40%.

- **Browse branches.** Choose **Current Branch** or **All Branches** to see the commit graph. Scroll down to load older commits.
- **Check what will sync.** **Incoming** shows commits on the upstream branch that you’re missing. **Outgoing** shows local commits the upstream branch lacks. Both use the last fetched state. Fetch first for the latest comparison.
- **Find a commit.** Click the search icon and choose message, author, hash prefix, or date. Dates use your local calendar and the commit timestamp. Enter them as `YYYY-MM-DD`.
- **Review a commit.** Right-click a commit and choose **Open Changes**. Use **Changed files** to filter and jump between read-only diffs in the same tab. Merge commits are compared with their first parent.
- **Trace one file.** Choose **File History** on a tracked file to see its previous changes.

### Open a commit on your Git host

Right-click a pushed commit and choose **Open Commit in Browser**. Pod Control recognizes GitHub, GitLab.com, Bitbucket Cloud, Azure DevOps (`dev.azure.com`), Codeberg, and Gitea.com. It prefers the `origin` fetch URL, then the first supported fetch remote. Links use HTTPS and omit Git credentials.

For self-hosted servers, enter comma-separated domain mappings in **Pod Control → Commit hosts**. For example, `git.example.org=gitlab,code.example.org=forgejo`. Choose `github`, `gitlab`, `bitbucket` (Data Center), `gitea`, or `forgejo`. The Git and web hostnames must match. Local review, staging, commits, and Git sync work independently of these mappings.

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

## Development

Clone the repository and run these commands from its root with Node.js 22 or 24. On Linux, use `orca-ide` in place of `orca`.

```sh
node --test "tests/*.test.mjs"
orca plugin check .
orca plugin install .
```

Orca treats local and GitHub installs as separate plugins. Disable the other copy before testing to avoid duplicate panels and competing diff editors.

## License and credits

[MIT](LICENSE). Based on [Git Source Control](https://github.com/rekanara/git-source-control-orca-plugin) by Rekanara Digital Labs. See [third-party notices](THIRD_PARTY_NOTICES.txt) for licenses and credits.
