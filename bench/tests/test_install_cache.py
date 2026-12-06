"""Tests for the install cache: the lock, building and checking it, the stand-in curl, the command
rewrites, and (with Harbor importable) the adapters' staging around an install."""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from invbench import install_cache  # noqa: E402

try:
    from invbench.agents import cached_install
except ImportError as exc:
    cached_install = None
    SKIP = f"Harbor not importable: {exc}"
else:
    SKIP = ""

# Harbor 0.28.0's install commands, verbatim (harbor/agents/installed/node_install.py and goose.py).
HARBOR_NVM_SNIPPET = (
    "curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh | env -u NODE_VERSION bash && "
    'export NVM_DIR="$HOME/.nvm" && '
    '\\. "$NVM_DIR/nvm.sh" || true && '
    "command -v nvm &>/dev/null || { echo 'Error: NVM failed to load' >&2; exit 1; } && "
    "nvm install 22 && nvm alias default 22 && npm -v"
)
HARBOR_GOOSE_INSTALL = (
    "set -euo pipefail; "
    "curl -fsSL https://github.com/block/goose/releases/download/v1.61.1/download_cli.sh | bash && "
    'export PATH="$HOME/.local/bin:$PATH" && '
    "goose --version"
)


def write_lock(directory: Path, files: dict[str, tuple[str, bytes]]) -> Path:
    """A lock for {path: (url, content)}."""
    lock = directory / "install-cache.json"
    lock.write_text(json.dumps({
        "schema": install_cache.SCHEMA,
        "files": [{"path": p, "url": u, "sha256": hashlib.sha256(c).hexdigest()}
                  for p, (u, c) in files.items()],
    }))
    return lock


def fake_opener(content_by_url: dict[str, bytes]):
    def opener(url, timeout=None):
        return io.BytesIO(content_by_url[url])
    return opener


class LockTest(unittest.TestCase):
    def test_the_rigs_lock(self):
        entries = install_cache.load_lock()
        self.assertEqual({e.group for e in entries}, {"nvm/v0.40.2", "goose/v1.61.1"})
        self.assertEqual(len(entries), 6)
        self.assertRegex(install_cache.lock_hash(), r"^[0-9a-f]{16}$")

    def test_rejects_bad_entries(self):
        good = {"path": "a/v1/f", "url": "https://example.org/f", "sha256": "0" * 64}
        bad = [
            {**good, "path": "../v1/f"},
            {**good, "path": "/a/v1/f"},
            {**good, "path": "a/f"},
            {**good, "url": "http://example.org/f"},
            {**good, "url": "https://example.org/f'; rm -rf /"},
            {**good, "sha256": "xyz"},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            lock = Path(tmp) / "lock.json"
            for item in bad:
                lock.write_text(json.dumps({"schema": install_cache.SCHEMA, "files": [item]}))
                with self.assertRaises(ValueError, msg=item):
                    install_cache.load_lock(lock)
            lock.write_text(json.dumps({"schema": install_cache.SCHEMA, "files": [good, good]}))
            with self.assertRaises(ValueError):
                install_cache.load_lock(lock)


class BuildVerifyTest(unittest.TestCase):
    def test_build_checks_and_skips(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            files = {"t/v1/a.sh": ("https://example.org/a.sh", b"echo a\n"),
                     "t/v1/b.tar": ("https://example.org/b.tar", b"\x00" * 3000)}
            entries = install_cache.load_lock(write_lock(tmp, files))
            opener = fake_opener({u: c for u, c in files.values()})
            cache = tmp / "cache"
            self.assertEqual(install_cache.build(cache, entries, opener=opener), ["t/v1/a.sh", "t/v1/b.tar"])
            self.assertEqual(install_cache.verify(cache, entries), [])
            self.assertEqual(install_cache.build(cache, entries, opener=opener), [])   # nothing to do
            (cache / "t/v1/a.sh").write_text("echo changed\n")
            self.assertEqual(install_cache.verify(cache, entries), ["changed: t/v1/a.sh (SHA-256 differs from the pin)"])
            (cache / "t/v1/b.tar").unlink()
            self.assertIn("missing: t/v1/b.tar", install_cache.verify(cache, entries))

    def test_build_refuses_a_mismatch_and_leaves_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            entries = install_cache.load_lock(write_lock(tmp, {"t/v1/a.sh": ("https://example.org/a.sh", b"pinned")}))
            cache = tmp / "cache"
            with self.assertRaisesRegex(RuntimeError, "does not match the pin"):
                install_cache.build(cache, entries, opener=fake_opener({"https://example.org/a.sh": b"other"}))
            self.assertEqual(list((cache / "t/v1").iterdir()), [])

    def test_checked_entries_names_the_problem(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            lock = write_lock(tmp, {"t/v1/a.sh": ("https://example.org/a.sh", b"x")})
            with self.assertRaisesRegex(RuntimeError, "missing: t/v1/a.sh"):
                install_cache.checked_entries(tmp / "cache", ["t/v1"], lock)
            with self.assertRaisesRegex(RuntimeError, "nothing for t/v2"):
                install_cache.checked_entries(tmp / "cache", ["t/v2"], lock)


class ShimTest(unittest.TestCase):
    """The stand-in curl, run with /bin/sh as the installers would run it."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.entries = [install_cache.Entry("nvm/v0.40.2/nvm.sh", "https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/nvm.sh", "0" * 64),
                        install_cache.Entry("goose/v1/g.tar.bz2", "https://github.com/x/y/releases/download/v1/g.tar.bz2", "0" * 64)]
        for e in self.entries:
            (self.root / e.path).parent.mkdir(parents=True, exist_ok=True)
            (self.root / e.path).write_text(f"content of {e.path}\n")
        self.shim = self.root / install_cache.SHIM_PATH
        self.shim.parent.mkdir(parents=True)
        self.shim.write_text(install_cache.shim_script(self.entries, str(self.root)))
        self.shim.chmod(self.shim.stat().st_mode | stat.S_IXUSR)

    def tearDown(self):
        self._tmp.cleanup()

    def curl(self, *args):
        return subprocess.run([str(self.shim), *args], capture_output=True, text=True, cwd=self.root)

    def test_nvm_installer_style(self):   # nvm_download: curl --fail --compressed -q -s URL -o DEST
        out = self.root / "out-nvm.sh"
        r = self.curl("--fail", "--compressed", "-q", "-s", self.entries[0].url, "-o", str(out))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(out.read_text(), "content of nvm/v0.40.2/nvm.sh\n")

    def test_goose_installer_style(self):   # download_cli.sh: curl -sLf URL --output FILE
        r = self.curl("-sLf", self.entries[1].url, "--output", "g.tar.bz2")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.root / "g.tar.bz2").read_text(), "content of goose/v1/g.tar.bz2\n")

    def test_stdout_forms(self):
        for args in (("-o-", self.entries[0].url), ("-o", "-", self.entries[0].url), (self.entries[0].url,)):
            r = self.curl(*args)
            self.assertEqual((r.returncode, r.stdout), (0, "content of nvm/v0.40.2/nvm.sh\n"), args)

    def test_combined_short_options(self):
        r = self.curl("-sLo", "x.out", self.entries[0].url)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue((self.root / "x.out").is_file())

    def test_refuses_anything_else(self):
        for url in ("https://github.com/nvm-sh/nvm.git", "https://api.github.com/repos/aaif-goose/goose/releases/latest",
                    "https://nodejs.org/dist/index.tab", self.entries[0].url + "?x"):
            r = self.curl("-fsSL", url, "-o", "nope")
            self.assertEqual(r.returncode, 22, url)
            self.assertIn("not cached, not fetching", r.stderr)
            self.assertFalse((self.root / "nope").exists())


class RewriteTest(unittest.TestCase):
    def test_nvm(self):
        command = "set -euo pipefail; " + HARBOR_NVM_SNIPPET + " && npm install -g x"
        self.assertTrue(install_cache.github_urls(command))
        out, n = install_cache.rewrite_nvm(command, "v0.40.2", "/c")
        self.assertEqual(n, 1)
        self.assertEqual(install_cache.github_urls(out), [])
        self.assertIn('cat /c/nvm/v0.40.2/install.sh | env -u NODE_VERSION PATH="/c/bin:$PATH" METHOD=script bash && ', out)
        self.assertTrue(out.endswith("nvm install 22 && nvm alias default 22 && npm -v && npm install -g x"))

    def test_goose(self):
        out, n = install_cache.rewrite_goose(HARBOR_GOOSE_INSTALL, "v1.61.1", "/c")
        self.assertEqual(n, 1)
        self.assertEqual(install_cache.github_urls(out), [])
        self.assertIn('cat /c/goose/v1.61.1/download_cli.sh | env PATH="/c/bin:$PATH" GOOSE_VERSION=v1.61.1 bash && ', out)

    def test_other_versions_are_left_alone(self):
        out, n = install_cache.rewrite_nvm(HARBOR_NVM_SNIPPET, "v0.39.0", "/c")
        self.assertEqual((out, n), (HARBOR_NVM_SNIPPET, 0))
        self.assertTrue(install_cache.github_urls(out))

    def test_github_urls(self):
        self.assertEqual(install_cache.github_urls("curl https://notgithub.com/x; git clone https://example.org/github.com"), [])
        self.assertEqual(install_cache.github_urls("x https://objects.githubusercontent.com/a/b y"),
                         ["https://objects.githubusercontent.com/a/b"])


@unittest.skipIf(cached_install is None, SKIP)
class HarborSnippetTest(unittest.TestCase):
    def test_harbors_snippet_is_the_one_rewritten(self):
        from harbor.agents.installed.node_install import nvm_node_install_snippet
        self.assertEqual(nvm_node_install_snippet(22), HARBOR_NVM_SNIPPET)
        out, n = install_cache.rewrite_nvm(nvm_node_install_snippet(22), cached_install.NVM_VERSION)
        self.assertEqual((n, install_cache.github_urls(out)), (1, []))


class FakeEnvironment:
    def __init__(self, had_installed_agent=False):
        self.calls = []
        self.had = had_installed_agent

    async def exec(self, command, user=None, **kwargs):
        self.calls.append(("exec", user, command))
        return SimpleNamespace(return_code=0, stdout="had=1\n" if self.had else "had=0\n", stderr="")

    async def upload_file(self, source, target):
        self.calls.append(("upload", str(source), target))


@unittest.skipIf(cached_install is None, SKIP)
class MixinTest(unittest.TestCase):
    def make_agent(self, install_command):
        class Base:
            async def install(self, environment):
                await self.exec_as_agent(environment, install_command)

            async def exec_as_agent(self, environment, command, env=None, cwd=None, timeout_sec=None):
                self.ran.append(command)

            async def exec_as_root(self, environment, command, env=None, cwd=None, timeout_sec=None):
                self.ran.append(command)

        class Agent(cached_install.NvmFromCache, Base):
            pass

        agent = Agent()
        agent.ran = []
        return agent

    def cache(self, tmp: Path):
        files = {f"nvm/{cached_install.NVM_VERSION}/{n}": (f"https://raw.githubusercontent.com/nvm-sh/nvm/{cached_install.NVM_VERSION}/{n}", n.encode())
                 for n in ("install.sh", "nvm.sh", "nvm-exec", "bash_completion")}
        lock = write_lock(tmp, files)
        install_cache.build(tmp / "cache", install_cache.load_lock(lock),
                            opener=fake_opener({u: c for u, c in files.values()}))
        return lock

    def test_off_by_default(self):
        agent = self.make_agent(HARBOR_NVM_SNIPPET)
        env = FakeEnvironment()
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(install_cache.ENV_DIR, None)
            asyncio.run(agent.install(env))
        self.assertEqual(agent.ran, [HARBOR_NVM_SNIPPET])
        self.assertEqual(env.calls, [])

    def test_stages_rewrites_and_cleans_up(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            lock = self.cache(tmp)
            agent = self.make_agent(HARBOR_NVM_SNIPPET)
            env = FakeEnvironment(had_installed_agent=False)
            with mock.patch.object(install_cache, "LOCK", lock), \
                 mock.patch.dict(os.environ, {install_cache.ENV_DIR: str(tmp / "cache")}):
                asyncio.run(agent.install(env))
            self.assertEqual(len(agent.ran), 1)
            self.assertIn(f"cat {install_cache.REMOTE_ROOT}/nvm/{cached_install.NVM_VERSION}/install.sh", agent.ran[0])
            self.assertEqual(install_cache.github_urls(agent.ran[0]), [])
            uploads = [c[2] for c in env.calls if c[0] == "upload"]
            self.assertIn(f"{install_cache.REMOTE_ROOT}/nvm/{cached_install.NVM_VERSION}/nvm.sh", uploads)
            self.assertIn(f"{install_cache.REMOTE_ROOT}/{install_cache.SHIM_PATH}", uploads)
            last = env.calls[-1]
            self.assertEqual(last[:2], ("exec", "root"))
            self.assertIn(f"rm -rf {install_cache.REMOTE_ROOT}", last[2])
            self.assertIn("rmdir /installed-agent", last[2])   # it did not exist before
            ctx = SimpleNamespace(metadata=None)
            agent.record_install_cache(ctx)
            self.assertEqual(ctx.metadata["install_cache"]["groups"], [f"nvm/{cached_install.NVM_VERSION}"])
            self.assertEqual(ctx.metadata["install_cache"]["commands_rewritten"], 1)

    def test_a_leftover_github_fetch_fails_the_install_and_still_cleans_up(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            lock = self.cache(tmp)
            agent = self.make_agent("curl -fsSL https://github.com/someone/tool/releases/download/v1/t.sh | bash")
            env = FakeEnvironment(had_installed_agent=True)
            with mock.patch.object(install_cache, "LOCK", lock), \
                 mock.patch.dict(os.environ, {install_cache.ENV_DIR: str(tmp / "cache")}):
                with self.assertRaisesRegex(RuntimeError, "would still fetch from GitHub"):
                    asyncio.run(agent.install(env))
            self.assertEqual(agent.ran, [])
            self.assertIn(f"rm -rf {install_cache.REMOTE_ROOT}", env.calls[-1][2])
            self.assertNotIn("rmdir", env.calls[-1][2])   # /installed-agent was there before

    def test_a_changed_cache_file_stops_before_staging(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            lock = self.cache(tmp)
            (tmp / "cache" / f"nvm/{cached_install.NVM_VERSION}/nvm.sh").write_text("tampered")
            agent = self.make_agent(HARBOR_NVM_SNIPPET)
            env = FakeEnvironment()
            with mock.patch.object(install_cache, "LOCK", lock), \
                 mock.patch.dict(os.environ, {install_cache.ENV_DIR: str(tmp / "cache")}):
                with self.assertRaisesRegex(RuntimeError, "changed: nvm/"):
                    asyncio.run(agent.install(env))
            self.assertEqual(env.calls, [])


class RecordingEnvironment:
    """Answers every command with success and empty output, and records it."""

    def __init__(self):
        self.commands = []
        self.uploads = []

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None, **kwargs):
        self.commands.append(command)
        return SimpleNamespace(return_code=0, stdout="", stderr="")

    async def upload_file(self, source, target):
        self.uploads.append(target)


@unittest.skipIf(cached_install is None, SKIP)
class HarborInstallsThroughTheCacheTest(unittest.TestCase):
    """Harbor's own install methods (OpenCode 2, Goose) and the Invincible-agent adapter, with the
    cache on: what they run reads the cached installers, and nothing names GitHub."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        tmp = Path(self._tmp.name)
        names = {f"nvm/{cached_install.NVM_VERSION}/{n}": f"https://raw.githubusercontent.com/nvm-sh/nvm/{cached_install.NVM_VERSION}/{n}"
                 for n in ("install.sh", "nvm.sh", "nvm-exec", "bash_completion")}
        names["goose/v1.61.1/download_cli.sh"] = "https://github.com/block/goose/releases/download/v1.61.1/download_cli.sh"
        names["goose/v1.61.1/goose-x86_64-unknown-linux-gnu.tar.bz2"] = (
            "https://github.com/aaif-goose/goose/releases/download/v1.61.1/goose-x86_64-unknown-linux-gnu.tar.bz2")
        files = {p: (u, p.encode()) for p, u in names.items()}
        self.lock = write_lock(tmp, files)
        self.cache = tmp / "cache"
        install_cache.build(self.cache, install_cache.load_lock(self.lock),
                            opener=fake_opener({u: c for u, c in files.values()}))
        self.logs = tmp / "logs"
        self.logs.mkdir()
        self.package = tmp / "invincible-agent-0.1.0.tgz"
        self.package.write_bytes(b"tgz")
        patches = [mock.patch.object(install_cache, "LOCK", self.lock),
                   mock.patch.dict(os.environ, {install_cache.ENV_DIR: str(self.cache),
                                                "OPENAI_API_KEY": "test", "OPENAI_BASE_URL": "http://localhost:1"})]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def tearDown(self):
        self._tmp.cleanup()

    def install(self, agent):
        env = RecordingEnvironment()
        asyncio.run(agent.install(env))
        joined = "\n".join(env.commands)
        self.assertEqual(install_cache.github_urls(joined), [], joined)
        self.assertIn(f"rm -rf {install_cache.REMOTE_ROOT}", env.commands[-1])
        return env, joined

    def test_opencode(self):
        from invbench.agents.opencode import OpenCode
        agent = OpenCode(logs_dir=self.logs, model_name="deepseek/deepseek-flash", version="2.4.5")
        env, joined = self.install(agent)
        self.assertIn(f"cat {install_cache.REMOTE_ROOT}/nvm/{cached_install.NVM_VERSION}/install.sh", joined)
        self.assertIn("@opencode/cli@2.4.5", joined)
        self.assertEqual(agent._install_cache_used["commands_rewritten"], 1)

    def test_goose(self):
        from invbench.agents.goose import Goose
        agent = Goose(logs_dir=self.logs, model_name="deepseek/deepseek-flash", version="v1.61.1")
        env, joined = self.install(agent)
        self.assertIn(f"cat {install_cache.REMOTE_ROOT}/goose/v1.61.1/download_cli.sh", joined)
        self.assertIn("GOOSE_VERSION=v1.61.1", joined)
        self.assertIn(f"{install_cache.REMOTE_ROOT}/goose/v1.61.1/goose-x86_64-unknown-linux-gnu.tar.bz2", env.uploads)
        self.assertEqual(agent._install_cache_used["groups"], ["goose/v1.61.1"])

    def test_invincible_agent(self):
        from invbench.agents.invincible import InvincibleAgent
        agent = InvincibleAgent(logs_dir=self.logs, model_name="deepseek/deepseek-flash", package=str(self.package))
        env, joined = self.install(agent)
        self.assertIn(f"cat {install_cache.REMOTE_ROOT}/nvm/{cached_install.NVM_VERSION}/install.sh", joined)
        self.assertIn("npm install -g --no-audit --no-fund /installed-agent/invincible-agent.tgz", joined)

    def test_off_means_harbors_commands(self):
        from invbench.agents.goose import Goose
        os.environ.pop(install_cache.ENV_DIR)
        env = RecordingEnvironment()
        asyncio.run(Goose(logs_dir=self.logs, model_name="deepseek/deepseek-flash", version="v1.61.1").install(env))
        self.assertIn("curl -fsSL https://github.com/block/goose/releases/download/v1.61.1/download_cli.sh | bash",
                      "\n".join(env.commands))
        self.assertEqual(env.uploads, [])


if __name__ == "__main__":
    unittest.main()
