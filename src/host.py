"""One request on stdin. The same helper runs on the project host over SSH."""
import json
import os
import pathlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile

Path = pathlib.Path
LIMIT = 2 * 1024 * 1024


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def project_path(root, relative):
    path = (root / relative).resolve(strict=True)
    require(path == root or root in path.parents, "Outside project directory")
    return path


def read_text(path):
    require(path.is_file(), "Expected a regular file")
    with path.open("rb") as f:
        data = f.read(LIMIT + 1)
    require(len(data) <= LIMIT and b"\0" not in data, "Binary file or larger than 2 MiB")
    return data.decode("utf8")


def save(path, expected, text):
    data = text.encode("utf8")
    require(len(data) <= LIMIT, "File larger than 2 MiB")
    mode = stat.S_IMODE(path.stat().st_mode) & 0o777
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
            require(read_text(path) == expected, "File changed on disk. Reload before saving.")
            os.chmod(tmp, mode)
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def git(root, *args, allowed=(0,)):
    # A pre-push hook can run the full test suite and build a release.
    timeout = 1800 if args[0] == "push" else 45
    result = subprocess.run(
        ["git", "--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false", *args],
        cwd=root, capture_output=True, timeout=timeout, stdin=subprocess.DEVNULL,
        env=dict(os.environ, GIT_TERMINAL_PROMPT="0"),
    )
    require(result.returncode in allowed, result.stderr.decode(errors="replace")[:1200] or "Git failed")
    require(len(result.stdout) <= LIMIT, "Git output exceeds 2 MiB")
    return result.stdout.decode(errors="replace")


def changes(root):
    prefix = git(root, "rev-parse", "--show-prefix").rstrip("\n")
    rows = git(root, "status", "--porcelain=v1", "-z", "--untracked-files=all",
               "--no-renames", "--", ".").split("\0")
    files = []
    for row in filter(None, rows):
        code, path = row[:2], row[3:]
        require(path.startswith(prefix) and "\ufffd" not in path, "Invalid Git path")
        path = path[len(prefix):]
        conflict = "U" in code or code in ("AA", "DD")
        item = dict(path=path, index=code[0] if code[0] not in " ?" else "",
                    work=code[1].strip(), conflict=conflict)
        if item["work"] and not conflict:
            try:
                meta = (root / path).lstat()
                item["stamp"] = f"{meta.st_ino}:{meta.st_mtime_ns}:{meta.st_size}"
            except FileNotFoundError:
                item["stamp"] = "deleted"
        files.append(item)
    return files


def worktrees(root):
    # Paths can contain spaces and newlines. Detached checkouts have no local ref.
    for index, record in enumerate(git(root, "worktree", "list", "--porcelain", "-z").split("\0\0")):
        if not record:
            continue
        fields = dict(item.partition(" ")[::2] for item in record.split("\0"))
        if "bare" in fields or "prunable" in fields:
            continue
        path = fields["worktree"]
        branch = fields.get("branch", "")[len("refs/heads/"):]
        name = branch or f'{Path(path).name} @ {fields["HEAD"][:8]}'
        # Git lists its main checkout first, even when ADE opened a linked one.
        yield dict(name=name, worktree=path, detached=not branch, head=fields["HEAD"],
                   removable=index > 0 and path != str(root))


def repository(root):
    branch = git(root, "symbolic-ref", "-q", "--short", "HEAD", allowed=(0, 1)).strip()
    head = git(root, "rev-parse", "--revs-only", "HEAD").strip()
    remote = target = ""
    if branch and head:
        remote, target = git(root, "for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)",
                             "refs/heads/" + branch).strip().split("\0")
        if not remote and "origin" in git(root, "remote").splitlines():
            remote, target = "origin", "refs/heads/" + branch
    return dict(branch=branch, head=head, remote=remote, target=target)


def commit_base(url):
    # Only public forge URL shapes. Never forward Git userinfo, query or raw remotes.
    match = re.fullmatch(r"(?:git@|ssh://git@|https?://(?:[^/@\s]+@)?)"
                         r"(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)[:/]"
                         r"([\w.-]+(?:/[\w.-]+)+?)(?:\.git)?/?", url.strip())
    if not match:
        return ""
    host, path = match.groups()
    path = path.removesuffix(".git")
    if any(part in ("", ".", "..") for part in path.split("/")):
        return ""
    route = {"gitlab.com": "-/commit", "bitbucket.org": "commits"}.get(host, "commit")
    return f"https://{host}/{path}/{route}/"


def review(root, files, repo):
    by_path = {item["path"]: item for item in files}
    for area, flags in (("work", []), ("index", ["--cached"])):
        if not any(f[area] and f[area] != "?" for f in files):
            continue
        stats = git(root, "diff", *flags, "--numstat", "-z", "--relative", "--no-renames",
                    "--no-ext-diff", "--no-textconv", "--", ".")
        for row in filter(None, stats.split("\0")):
            added, removed, path = row.split("\t", 2)
            if path in by_path and added.isdigit() and removed.isdigit():
                by_path[path][area + "Stats"] = [int(added), int(removed)]
    if not repo["head"]:
        return []
    log = git(root, "log", "-10", "--format=%H%x00%s", "--", ".")
    remote = repo["remote"] or "origin"
    url = git(root, "remote", "get-url", "--", remote, allowed=(0, 2, 128))
    base = commit_base(url)
    rows = []
    for line in log.split("\n"):
        if "\0" in line:
            sha, subject = line.split("\0", 1)
            rows.append([sha[:8], subject, base + sha if base else ""])
    return rows


def source_control(root, q):
    op = q["op"]
    files = changes(root)
    path = q.get("path")
    item = next((f for f in files if f["path"] == path), None)
    if op == "diff":
        if not item or not item["index" if q.get("staged") else "work"]:
            return ""
        flags = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--relative"]
        if q.get("ignoreSpace"):
            flags.append("--ignore-all-space")
        if item["work"] == "?":
            require(not path.endswith("/"), "Nested repository")
            if not (root / path).is_symlink():
                file = project_path(root, path)
                require(file.is_file() and file.stat().st_size <= LIMIT, "Not a file or larger than 2 MiB")
            return git(root, "diff", *flags, "--no-index", "--", "/dev/null", path, allowed=(0, 1))
        return git(root, "diff", *flags, *(["--cached"] if q.get("staged") else []), "--", path)

    repo = repository(root)
    if op == "git":
        result = dict(files=files, repo=repo, top=git(root, "rev-parse", "--show-prefix") == "\n")
        if q.get("review"):
            try:
                result["recent"] = review(root, files, repo)
            except (ValueError, subprocess.TimeoutExpired):
                pass  # Optional statistics must not block staging or conflict resolution.
        return result
    require(q.get("confirmed") is True, "Confirmation required")
    require(q.get("repo") == repo, "Branch changed. Refresh and retry.")
    if op in ("stage", "unstage", "discard"):
        if path is not None:
            require(item and not path.endswith("/") and not item["conflict"], "Refresh changes first")
        else:
            require(op != "discard" and not any(f["conflict"] for f in files), "Choose a file")
            area = "work" if op == "stage" else "index"
            require(q.get("paths") == [f["path"] for f in files if f[area]], "Files changed. Refresh first.")
        if op == "stage":
            return git(root, "add", "--", path or ".")
        if op == "unstage":
            if not repo["head"]:
                return git(root, "rm", "--cached", "-r", "--", path or ".")
            return git(root, "restore", "--staged", "--", path or ".")
        require(item["work"] in ("M", "D", "T") and item["stamp"] == q.get("stamp"),
                "File changed. Refresh and review before discarding.")
        return git(root, "restore", "--worktree", "--", path)
    if op == "commit":
        require(git(root, "rev-parse", "--show-prefix") == "\n", "Commit from the repository root")
        require(q.get("paths") == [f["path"] for f in files if f["index"]], "Staged files changed")
        message = q["message"].strip()
        require(message and len(message) <= 4096, "Enter a commit message")
        return git(root, "commit", "-m", message)
    if op == "push":
        require(repo["remote"] not in ("", ".") and repo["target"].startswith("refs/heads/"),
                "Configure a remote branch first")
        return git(root, "push", "--", repo["remote"], repo["head"] + ":" + repo["target"])
    raise ValueError("Unknown Git action")


SERVE_PORT = "8443"


def tailnet(origin):
    cli = shutil.which("tailscale") or "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
    info = dict(origin=origin, state="missing", serve="unknown")
    if not Path(cli).is_file():
        return info

    def query(*args):
        result = subprocess.run([cli, *args, "status", "--json"], capture_output=True,
                                env=dict(os.environ, TAILSCALE_BE_CLI="1"),
                                stdin=subprocess.DEVNULL, timeout=5, check=True)
        return json.loads(result.stdout) or {}

    info.update(state="unknown", cli=cli)
    try:
        status = query()
        node = status.get("Self") or {}
        dns = node.get("DNSName", "").rstrip(".").lower()
        info.update(state=status.get("BackendState", "unknown"),
                    network=(status.get("CurrentTailnet") or {}).get("Name"),
                    machine=node.get("HostName"), ips=status.get("TailscaleIPs") or [])
        if not dns.endswith(".ts.net") or info["state"] != "Running":
            return info
        info["url"] = f"https://{dns}:{SERVE_PORT}"
        config = query("serve")
        web = config.get("Web") or {}
        tcp = config.get("TCP") or {}
        if any((config.get("AllowFunnel") or {}).values()):
            info["serve"] = "public"
        elif not web and not tcp and not config.get("Foreground"):
            info["serve"] = "off"
        else:
            info["serve"] = "other"
            # A local web server can intercept this Mac's own port 443.
            # Prefer ADE's dedicated port, while recognizing existing routes.
            for port in (SERVE_PORT, "443"):
                handlers = (web.get(f"{dns}:{port}") or {}).get("Handlers") or {}
                if ((tcp.get(port) or {}).get("HTTPS") and list(handlers) == ["/"] and
                        handlers["/"].get("Proxy", "").rstrip("/") == origin):
                    if port == "443":
                        info["legacyUrl"] = "https://" + dns
                        if info["serve"] != "ready":
                            info["url"] = info["legacyUrl"]
                    info["serve"] = "ready"
    except (OSError, subprocess.SubprocessError, ValueError):
        pass
    return info


def project_files(root):
    try:
        tracked = git(root, "rev-parse", "--is-inside-work-tree", allowed=(0, 128)).strip() == "true"
    except FileNotFoundError:
        tracked = False
    if tracked:
        paths = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ".")
        candidates = dict.fromkeys(paths.split("\0"))
    else:
        def walk():
            for directory, dirs, files in os.walk(root):
                dirs[:] = [d for d in dirs if d not in (".git", "node_modules", "target", "__pycache__")]
                for name in files:
                    yield str((Path(directory) / name).relative_to(root))
        candidates = walk()
    return candidates


def find_files(root, query):
    query = query.strip().casefold()
    require(query, "Enter a file name")
    matches = []
    for i, path in enumerate(project_files(root)):
        if i >= 50000 or len(matches) >= 100:
            return dict(matches=matches, limited=True)
        if query not in path.casefold() or ".git" in Path(path).parts:
            continue
        file = root / path
        if not file.is_symlink() and file.is_file() and file.resolve() == file:
            matches.append(path)
    return dict(matches=matches, limited=False)


def handle(q):
    op = q["op"]
    if op == "tailnet":
        return tailnet(q["origin"])
    if op == "setupServe":
        origin = q["origin"]
        info = tailnet(origin)
        require(info.get("url") == q["url"] and info["serve"] == "off",
                "Tailscale configuration changed. Refresh and try again.")
        try:
            subprocess.run([info["cli"], "serve", "--bg", f"--https={SERVE_PORT}", origin], check=True,
                           stdin=subprocess.DEVNULL, capture_output=True, timeout=15,
                           env=dict(os.environ, TAILSCALE_BE_CLI="1"))
        except (OSError, subprocess.SubprocessError):
            raise ValueError("Check Tailscale HTTPS and MagicDNS, then refresh.")
        return tailnet(origin)
    if op in ("profiles", "validate"):
        exe = shutil.which(os.path.expanduser(q["exe"]))
        require(exe, "Hermes executable not found")
        result = subprocess.run([exe, "profile", "list"], capture_output=True,
                                text=True, timeout=20, env=dict(os.environ, NO_COLOR="1"))
        require(result.returncode == 0, "Hermes profile list failed")
        names = []
        models = {}
        for line in result.stdout.splitlines():
            label = line.strip().lstrip("◆◇*● ")
            # Hermes renders a display name as "Name (canonical-id)".
            fields = re.sub(r"^.* \(([\w-]+)\)\s+", r"\1 ", label).split()
            if len(fields) >= 2 and fields[0] != "Profile" and fields[0].isascii() and fields[0][0].isalnum():
                names.append(fields[0])
                models[fields[0]] = fields[1]
        require(names, "No Hermes profiles found")
        info = dict(exe=exe, profiles=list(dict.fromkeys(names)), home=str(Path.home()))
        if op == "validate":
            profile = q.get("profile", "default")
            require(profile in names, "Unknown Hermes profile")
            version = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=15)
            require(version.returncode == 0 and "hermes" in version.stdout.lower(), "Cannot identify Hermes Agent")
            check = subprocess.run([exe, "-p", profile, "acp", "--check"],
                                   capture_output=True, text=True, timeout=30)
            require(check.returncode == 0, "Hermes ACP check failed. Run hermes -p <profile> acp --check on the project host.")
            info.update(version=version.stdout.splitlines()[0][:160], model=models.get(profile))
        return info
    root = Path(q["root"]).expanduser()
    require(root.is_absolute(), "Use an absolute directory")
    root = root.resolve(strict=True)
    require(root.is_dir(), "Directory not found")
    if op == "directory":
        return str(root)
    if op == "directories":
        folders = [child.name for child in root.iterdir() if child.is_dir()]
        folders.sort(key=lambda name: (name.startswith("."), name.casefold()))
        return dict(path=str(root), parent=str(root.parent), folders=folders)
    if op == "removeWorktree" or (op == "openWorktree" and q.get("worktree")):
        path = q["worktree"]
        row = next((item for item in worktrees(root) if item["worktree"] == path), None)
        require(row and row["name"] == q["branch"], "Worktree changed. Refresh the project and try again.")
        require(Path(path).resolve(strict=True) == Path(path) and (Path(path) / ".git").exists(),
                "Worktree unavailable")
        if op == "removeWorktree":
            require(q.get("confirmed") is True and row["removable"] and (root / ".git").exists(),
                    "Cannot remove the project or main worktree")
            require(row["head"] == q.get("head"), "Worktree changed. Refresh the project and try again.")
            require(Path(path) not in root.parents and (Path(path) / ".git").is_file()
                    and not (Path(path) / ".git").is_symlink(),
                    "Cannot remove the project directory")
            require(git(path, "rev-parse", "--path-format=absolute", "--git-common-dir") ==
                    git(root, "rev-parse", "--path-format=absolute", "--git-common-dir"),
                    "Worktree belongs to another repository")
            # Git alone silently deletes ignored files (including .env).
            require(not git(path, "status", "--porcelain=v1", "-z", "--ignored",
                            "--untracked-files=normal", "--ignore-submodules=none"),
                    "Worktree has changes, untracked or ignored files. Move or save them first.")
            if row["detached"]:
                require(git(root, "for-each-ref", "--count=1", "--contains", row["head"],
                            "refs/heads", "refs/tags", "refs/remotes").strip(),
                        "Create a branch for this detached commit before removing the worktree.")
            git(root, "worktree", "remove", "--", path)
        return path
    if op in ("worktree", "openWorktree"):
        dest = Path(q["dest"]).expanduser()
        require(dest.is_absolute() and not dest.exists() and not dest.is_symlink(),
                "Choose a new absolute worktree path")
        branch = q["branch"]
        git(root, "check-ref-format", "--branch", branch)
        if op == "openWorktree" and not q.get("createBranch"):
            git(root, "show-ref", "--verify", "--quiet", "refs/heads/" + branch)
            git(root, "worktree", "add", "--", str(dest), branch)
        else:
            git(root, "worktree", "add", "-b", branch, "--", str(dest), "HEAD")
        return str(dest.resolve(strict=True))
    if op == "branch":
        return git(root, "symbolic-ref", "--short", "HEAD").strip()
    if op == "branches":
        # A folder opened inside another project does not own the enclosing repo's refs.
        if not (root / ".git").exists():
            return []
        rows = list(worktrees(root))
        attached = {row["name"] for row in rows if not row["detached"]}
        refs = git(root, "for-each-ref", "--sort=-committerdate",
                   "--format=%(refname:lstrip=2)", "refs/heads/")
        rows.extend(dict(name=name, worktree="") for name in refs.splitlines() if name not in attached)
        return rows
    if op in ("git", "diff", "stage", "unstage", "discard", "commit", "push"):
        return source_control(root, q)
    path = project_path(root, q.get("path", ""))
    if op == "fileReferences":
        # Hints for Markdown only. Reads still resolve the path inside the project.
        names = set()
        for i, name in enumerate(project_files(root)):
            if i >= 50000:
                break
            if name:
                names.add(name.rsplit("/", 1)[-1])
        return list(names)
    if op == "files":
        if q.get("query"):
            return find_files(root, q["query"])
        rows = []
        status = {}
        if q.get("decorate"):
            try:
                for item in changes(path):
                    name, slash, _ = item["path"].partition("/")
                    status[name] = "•" if slash else item["work"] or item["index"]
            except (FileNotFoundError, ValueError, subprocess.TimeoutExpired):
                pass
        for child in path.iterdir():
            if child.name == ".git" or child.is_symlink():
                continue
            if child.is_file() or child.is_dir():
                row = dict(name=child.name, directory=child.is_dir())
                if child.name in status:
                    row["status"] = status[child.name]
                rows.append(row)
        return sorted(rows, key=lambda row: (not row["directory"], row["name"].casefold()))
    if op == "read":
        return read_text(path)
    if op == "write":
        return save(path, q["original"], q["text"])
    raise ValueError("Unknown host action")


if __name__ == "__main__":
    try:
        print(json.dumps(handle(json.load(sys.stdin))))
    except Exception as exc:
        sys.exit(str(exc))
