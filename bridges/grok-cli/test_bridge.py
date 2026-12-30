"""Offline tests for the Grok Build CLI bridge. No network, no real grok."""
import argparse
import asyncio
import importlib.util
import json
import os
import struct
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch


SPEC = importlib.util.spec_from_file_location("grok_bridge", Path(__file__).with_name("bridge.py"))
bridge = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(bridge)

SID = "01a2c64b-08d6-7e20-a759-67a3703649eb"
SID2 = "01a2c64c-93ce-7de1-8dce-a00493d6dafa"


def write_login(home: Path, email: str = "someone@example.com") -> Path:
    home.mkdir(parents=True, exist_ok=True)
    (home / "auth.json").write_text(json.dumps({
        "https://auth.x.ai::client": {"email": email, "key": "SECRET-KEY", "refresh_token": "SECRET-R"},
    }))
    return home


def make_args(tmp: Path, **overrides) -> argparse.Namespace:
    values = dict(
        token="t", url="ws://127.0.0.1:4470", agent_id="grok-cli", agent_name="Grok",
        agent_avatar="", env_file=str(tmp / ".env"), agent_bin="/bin/echo", agent_args="",
        mode="agent", allow_force=False, model="", effort="", import_compat=False,
        fallback=False, tldr=False, tldr_min_chars=1500, timeout=30, history=False,
        sessions=10, allowed_roots=str(tmp), max_file_mb=10, auto_worktree=False,
        accounts="", state_file=str(tmp / "state.json"), schedules=False,
        context_buffer=50, bot_loop_limit=None, peer_agents="", peer_commands="",
    )
    values.update(overrides)
    return argparse.Namespace(**values)


class BridgeCase(unittest.TestCase):
    """A real Bridge over temporary GROK_HOMEs with two signed-in accounts."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name).resolve()
        self.work = write_login(self.tmp / "grok-work", "work@example.com")
        self.personal = write_login(self.tmp / "grok-personal", "me@example.com")
        self.env = patch.dict(os.environ, {"GROK_HOME": str(self.work)}, clear=False)
        self.env.start()
        os.environ.pop("XAI_API_KEY", None)

    def tearDown(self):
        self.env.stop()
        self._tmp.cleanup()

    def make(self, **overrides) -> "bridge.Bridge":
        overrides.setdefault("accounts", f"work:{self.work},personal:{self.personal}")
        b = bridge.Bridge(make_args(self.tmp, **overrides))
        b.post = Mock()
        b.progress = Mock()
        b.set_reaction = Mock()
        b.clear_reaction = Mock()
        return b

    def sent(self, b, kind):
        frames = []
        while not b.outbox.empty():
            frames.append(b.outbox.get_nowait())
        return [f for f in frames if f.get("type") == kind]


# ------------------------------------------------------------------ helpers


def event_lines(*events):
    return [json.dumps(e) for e in events]


def init(sid=SID):
    return {"type": "system", "subtype": "init", "session_id": sid, "model": "grok-4.7"}


def assistant_text(text):
    return {"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}


def tool_use(name, **params):
    return {"type": "assistant", "message": {"content": [
        {"type": "tool_use", "id": "t1", "name": name, "input": params}]}}


def result(text="done", subtype="success", stop="end_turn", sid=SID, errors=None, usage=None, cost=0.0):
    event = {"type": "result", "subtype": subtype, "is_error": subtype != "success",
             "result": text, "stop_reason": stop, "session_id": sid,
             "usage": usage or {"input_tokens": 0, "output_tokens": 0},
             "total_cost_usd": cost}
    if errors is not None:
        event["errors"] = errors
    return event


def fake_proc(lines, stderr=b"", returncode=0):
    stdout = asyncio.StreamReader()
    for line in lines:
        stdout.feed_data(line.encode() + b"\n")
    stdout.feed_eof()
    err = asyncio.StreamReader()
    if stderr:
        err.feed_data(stderr)
    err.feed_eof()
    proc = Mock()
    proc.stdout, proc.stderr = stdout, err
    proc.stdin = Mock()
    proc.stdin.write = Mock()
    proc.stdin.drain = AsyncMock()
    proc.stdin.close = Mock()
    proc.wait = AsyncMock(return_value=returncode)
    proc.kill = Mock()
    proc.terminate = Mock()
    proc.returncode = returncode
    return proc


def run_turns(b, scripts, binding, key="c1", text="hi", frame=None):
    """Drive run_agent against scripted grok children, one per spawn."""
    calls = []

    async def main():
        procs = [fake_proc(*script) if isinstance(script, tuple) else fake_proc(script)
                 for script in scripts]

        async def fake_exec(*argv, **kwargs):
            proc = procs[len(calls)]
            calls.append({"argv": list(argv), "env": kwargs.get("env"), "proc": proc,
                          "cwd": kwargs.get("cwd")})
            return proc

        with patch.object(bridge.asyncio, "create_subprocess_exec", fake_exec), \
                patch.object(bridge.asyncio, "sleep", AsyncMock()):
            reply = await b.run_agent(key, frame or {"channel_id": "c1"}, binding, text)
        for call in calls:
            call["stdin"] = b"".join(c.args[0] for c in call["proc"].stdin.write.call_args_list).decode()
        return reply

    return asyncio.run(main()), calls


# --------------------------------------------------------------- pure units


class AccountParsingTests(unittest.TestCase):
    def test_default_is_single_implicit_account(self):
        with patch.dict(os.environ, {"GROK_HOME": "/tmp/somewhere"}):
            self.assertEqual(bridge.parse_accounts(""), {"default": Path("/tmp/somewhere").resolve()})
        with patch.dict(os.environ, {"GROK_HOME": ""}):
            self.assertEqual(bridge.parse_accounts(""), {"default": Path.home() / ".grok"})

    def test_ordered_names_and_errors(self):
        accounts = bridge.parse_accounts("Work:/tmp/a, personal:/tmp/b")
        self.assertEqual(list(accounts), ["work", "personal"])
        for bad in ("work", "work:", "bad name:/x", "a:/x,a:/y", "-x:/y"):
            with self.assertRaises(ValueError):
                bridge.parse_accounts(bad)


class AuthFileTests(unittest.TestCase):
    def test_reads_only_email_and_reports_problems(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            with patch.dict(os.environ, {}, clear=False):
                os.environ.pop("XAI_API_KEY", None)
                self.assertIn("not signed in", bridge.account_login_problem(home))
                (home / "auth.json").write_text(json.dumps({"k": {}}))
                self.assertIn("no login recorded", bridge.account_login_problem(home))
                # A login entry without an email still counts as signed in.
                (home / "auth.json").write_text(json.dumps({"k": {"key": "SECRET"}}))
                self.assertIsNone(bridge.account_email(home))
                self.assertIsNone(bridge.account_login_problem(home))
                write_login(home, "a@b.c")
                self.assertEqual(bridge.account_email(home), "a@b.c")
                self.assertIsNone(bridge.account_login_problem(home))
                self.assertIn("does not exist", bridge.account_login_problem(home / "nope"))
            with patch.dict(os.environ, {"XAI_API_KEY": "x"}):
                self.assertIsNone(bridge.account_login_problem(home / "nope"))

    def test_api_key_only_stands_in_for_the_single_implicit_account(self):
        """PR #285 review: one key must not mark every configured home healthy."""
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            with patch.dict(os.environ, {"XAI_API_KEY": "x"}):
                self.assertIsNone(bridge.account_login_problem(home / "nope"))
                self.assertIn("does not exist", bridge.account_login_problem(home / "nope", api_key_ok=False))
                self.assertIn("not signed in", bridge.account_login_problem(home, api_key_ok=False))

    def test_duplicate_account_paths_are_rejected(self):
        """PR #285 review: two names on one GROK_HOME are one login."""
        with self.assertRaises(ValueError):
            bridge.parse_accounts("a:/tmp/grok-same,b:/tmp/grok-same/")

    def test_corrupt_auth_file_is_not_signed_in(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "auth.json").write_text("{not json")
            self.assertIsNone(bridge.account_email(Path(tmp)))


class CompatEnvTests(unittest.TestCase):
    def test_every_vendor_cell_is_disabled(self):
        env = bridge.compat_env()
        self.assertEqual(len(env), 18)
        self.assertEqual(set(env.values()), {"0"})
        self.assertIn("GROK_CLAUDE_HOOKS_ENABLED", env)
        self.assertIn("GROK_CURSOR_MCPS_ENABLED", env)
        self.assertIn("GROK_CODEX_SESSIONS_ENABLED", env)


class FailureClassifierTests(unittest.TestCase):
    def test_limits_rates_logins_and_outages(self):
        c = bridge.classify_failure
        self.assertEqual(c("error: usage_pool_exhausted"), "limit")
        self.assertEqual(c("You hit your weekly limit."), "limit")
        self.assertEqual(c("You've hit the credit limit for your plan."), "limit")
        self.assertEqual(c("You've reached your free Grok Build usage limit for now"), "limit")
        self.assertEqual(c("rate_limited: slow down"), "rate")
        self.assertEqual(c("concurrency_limit"), "rate")
        self.assertEqual(c("Not signed in. Run `grok login`"), "login")
        self.assertEqual(c("Grok is temporarily overloaded"), "temporary")

    def test_bare_402_and_403_never_fail_over(self):
        self.assertIsNone(bridge.classify_failure("HTTP 402 Payment Required"))
        self.assertIsNone(bridge.classify_failure("HTTP 403 Forbidden"))
        self.assertIsNone(bridge.classify_failure("something else broke"))

    def test_reset_only_when_grok_states_one(self):
        now = time.time()
        self.assertEqual(bridge.limit_reset_at('{"retry_after_ms": 90000}', now), now + 90)
        self.assertEqual(bridge.limit_reset_at('{"retryAfterMs": 60000}', now), now + 60)
        self.assertEqual(bridge.limit_reset_at("Retry-After-Ms: 30000", now), now + 30)
        self.assertEqual(bridge.limit_reset_at("retry after 30 seconds", now), now + 30)
        stamp = bridge.limit_reset_at("limit resets at 2099-01-01T00:00:00Z", now)
        self.assertGreater(stamp, now)
        self.assertIsNone(bridge.limit_reset_at("resets 2000-01-01T00:00:00Z", now))
        self.assertIsNone(bridge.limit_reset_at("You hit your weekly limit.", now))
        self.assertIsNone(bridge.limit_reset_at("reset 2099-01-01T00:00:00", now))  # no zone

    def test_session_and_model_errors(self):
        self.assertTrue(bridge.is_session_unavailable(
            "No saved copy of session 0000 was found remotely."))
        self.assertFalse(bridge.is_session_unavailable("file not found"))
        self.assertTrue(bridge.is_unknown_model_error(
            "Couldn't set model 'x': Invalid params: \"unknown model id\""))


class ModeTests(unittest.TestCase):
    def test_verified_headless_mapping(self):
        self.assertEqual(bridge.mode_args("ask"), ["--permission-mode", "default"])
        self.assertEqual(bridge.mode_args("agent"), ["--permission-mode", "auto"])
        self.assertEqual(bridge.mode_args("plan"), ["--permission-mode", "plan"])
        self.assertEqual(bridge.mode_args("force"), ["--permission-mode", "bypassPermissions"])
        self.assertNotIn("acceptEdits", json.dumps([bridge.mode_args(m) for m in bridge.MODE_RANK]))


class ModelCacheTests(unittest.TestCase):
    def test_cache_efforts_and_static_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            self.assertEqual(bridge.model_efforts(home, "grok-4.5"), ("low", "medium", "high"))
            self.assertEqual(bridge.model_efforts(home, None), ("low", "medium", "high", "xhigh"))
            (home / "models_cache.json").write_text(json.dumps({"models": {
                "grok-9": {"info": {"supports_reasoning_effort": True, "reasoning_effort": "high",
                                     "reasoning_efforts": [{"id": "high"}, {"id": "low"}, {"id": "BAD!"}]}},
                "plain": {"info": {"supports_reasoning_effort": False}},
                "bad id;rm": {"info": {}},
            }}))
            cache = bridge.load_models_cache(home)
            self.assertEqual(cache["grok-9"]["efforts"], ("low", "high"))
            self.assertEqual(cache["grok-9"]["default"], "high")
            self.assertEqual(cache["plain"]["efforts"], ())
            self.assertNotIn("bad id;rm", cache)
            self.assertEqual(bridge.model_efforts(home, "plain"), ())

    def test_aliases(self):
        self.assertEqual(bridge.resolve_model("fast"), "grok-4.7-build-fast")
        self.assertEqual(bridge.resolve_model("4.5"), "grok-4.5")
        self.assertIsNone(bridge.resolve_model("x; rm -rf /"))


class ImageSizeTests(unittest.TestCase):
    def test_png_gif_jpeg(self):
        with tempfile.TemporaryDirectory() as tmp:
            png = Path(tmp) / "a.png"
            png.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\0\0\0\rIHDR" + struct.pack(">II", 300, 200) + b"\0" * 8)
            self.assertEqual(bridge.image_size(png), (300, 200))
            gif = Path(tmp) / "a.gif"
            gif.write_bytes(b"GIF89a" + struct.pack("<HH", 640, 480) + b"\0" * 8)
            self.assertEqual(bridge.image_size(gif), (640, 480))
            jpg = Path(tmp) / "a.jpg"
            jpg.write_bytes(b"\xff\xd8" + b"\xff\xe0" + struct.pack(">H", 4) + b"\0\0"
                            + b"\xff\xc0" + struct.pack(">H", 11) + b"\x08" + struct.pack(">HH", 120, 90) + b"\0" * 8)
            self.assertEqual(bridge.image_size(jpg), (90, 120))
            junk = Path(tmp) / "junk"
            junk.write_bytes(b"hello")
            self.assertIsNone(bridge.image_size(junk))


class SessionScanTests(unittest.TestCase):
    def write(self, home, cwd, sid, title, when, parent=""):
        folder = home / "sessions" / cwd.replace("/", "%2F") / sid
        folder.mkdir(parents=True)
        (folder / "summary.json").write_text(json.dumps({
            "info": {"id": sid, "cwd": cwd}, "generated_title": title,
            "last_active_at": when, "parent_session_id": parent, "num_messages": 3}))

    def test_recent_sessions_hide_forks_and_sort(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            self.write(home, "/r/a", SID, "older", "2026-12-01T00:00:00Z")
            self.write(home, "/r/b", SID2, "newer", "2026-12-02T00:00:00Z")
            self.write(home, "/r/b", "01a2c600-0000-7000-8000-000000000001", "fork",
                       "2026-12-03T00:00:00Z", parent=SID2)
            rows = bridge.recent_sessions(10, home)
            self.assertEqual([r["title"] for r in rows], ["newer", "older"])
            self.assertEqual(bridge.find_session(SID, home)["cwd"], "/r/a")
            self.assertIsNone(bridge.find_session("../etc", home))
            self.assertIn('b — "newer"', bridge.format_sessions(rows))

    def test_missing_home_is_empty(self):
        self.assertEqual(bridge.recent_sessions(5, Path("/nonexistent/grok")), [])


class UsageEstimateTests(unittest.TestCase):
    def test_zero_usage_is_unknown(self):
        self.assertIsNone(bridge.usage_estimate(result()))
        self.assertIsNone(bridge.usage_estimate(None))
        estimate = bridge.usage_estimate(result(usage={"input_tokens": 10, "output_tokens": 2}, cost=0.031008))
        self.assertEqual(estimate, {"input_tokens": 10, "output_tokens": 2, "cost_usd": 0.031})


class BinaryTests(unittest.TestCase):
    def test_finds_grok_in_its_installer_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / ".grok" / "bin" / "grok"
            binary.parent.mkdir(parents=True)
            binary.write_text("#!/bin/sh\n")
            binary.chmod(0o755)
            with patch.object(bridge.shutil, "which", return_value=None), \
                    patch.object(bridge.Path, "home", return_value=Path(tmp)):
                self.assertEqual(bridge.resolve_agent_bin("grok"), str(binary.resolve()))
            self.assertIsNone(bridge.resolve_agent_bin(str(Path(tmp) / "missing")))


# ------------------------------------------------------------ bridge pieces


class CommandBuildTests(BridgeCase):
    def test_argv_shape(self):
        b = self.make()
        binding = {"cwd": "/tmp", "model": "grok-4.5", "effort": "xhigh"}
        cmd = b._build_command(binding, "ask", ["--add-dir", "/x"], "work", SID, fork=True)
        self.assertEqual(cmd[:7], ["/bin/echo", "--no-auto-update", "--output-format",
                                   "streaming-messages-json", "--verbatim", "--cwd", "/tmp"])
        self.assertIn("--fork-session", cmd)
        self.assertEqual(cmd[cmd.index("-r") + 1], SID)
        self.assertEqual(cmd[cmd.index("-m") + 1], "grok-4.5")
        self.assertNotIn("--effort", cmd)  # grok-4.5 has no xhigh
        self.assertEqual(cmd[-2:], ["-p", "-"])
        self.assertEqual(cmd[cmd.index("--permission-mode") + 1], "default")
        binding["effort"] = "low"
        self.assertIn("--effort", b._build_command(binding, "agent", [], "work"))

    def test_force_needs_opt_in(self):
        b = self.make()
        self.assertEqual(b._effective_mode({"mode": "force"}), "agent")
        self.assertIn("GROK_ALLOW_FORCE", b._cmd_mode("c1", "force") if b.bindings.setdefault("c1", {"cwd": "/tmp"}) else "")
        b.allow_force = True
        self.assertEqual(b._effective_mode({"mode": "force"}), "force")

    def test_child_env(self):
        b = self.make()
        env = b.child_env("personal")
        self.assertEqual(env["GROK_HOME"], str(self.personal))
        self.assertEqual(env["GROK_CLAUDE_HOOKS_ENABLED"], "0")
        b.import_compat = True
        self.assertNotIn("GROK_CLAUDE_HOOKS_ENABLED", {k for k in b.child_env() if k not in os.environ})
        self.assertEqual(b.child_env()["GROK_HOME"], str(self.work))

    def test_default_avatar_is_the_bundled_logo(self):
        b = self.make()
        self.assertEqual(b.avatar["mime"], "image/png")
        self.assertEqual(b.hello_agent()["id"], "grok-cli")


class StreamTests(BridgeCase):
    def test_success_adopts_session_and_reports_estimate(self):
        b = self.make()
        b.bindings["c1"] = binding = {"cwd": str(self.tmp), "session_id": None}
        reply, calls = run_turns(b, [event_lines(
            init(), tool_use("run_terminal_command", command="ls"),
            assistant_text("partial"),
            result("final answer", usage={"input_tokens": 100, "output_tokens": 5}, cost=0.02))], binding)
        self.assertEqual(reply, "final answer")
        self.assertEqual(binding["session_id"], SID)
        self.assertEqual(binding["session_account"], "work")
        self.assertEqual(calls[0]["env"]["GROK_HOME"], str(self.work))
        self.assertEqual(calls[0]["env"]["GROK_CODEX_MCPS_ENABLED"], "0")
        self.assertIn("hi", calls[0]["stdin"])
        self.assertNotIn("-r", calls[0]["argv"])
        b.progress.assert_any_call({"channel_id": "c1"}, "$ ls")
        self.assertIn("~$0.0200 at API prices", b._cmd_status("c1"))
        self.assertIn("estimate", b._cmd_status("c1"))
        state = json.loads((self.tmp / "state.json").read_text())
        self.assertEqual(state["bindings"]["c1"]["session_id"], SID)

    def test_resume_uses_session_and_zero_usage_records_nothing(self):
        b = self.make()
        b.bindings["c1"] = binding = {"cwd": str(self.tmp), "session_id": SID, "session_account": "work"}
        reply, calls = run_turns(b, [event_lines(init(), result("ok"))], binding)
        self.assertEqual(reply, "ok")
        self.assertEqual(calls[0]["argv"][calls[0]["argv"].index("-r") + 1], SID)
        self.assertNotIn("c1", b.last_turn)

    def test_slash_text_is_never_a_grok_command(self):
        b = self.make()
        binding = {"cwd": str(self.tmp)}
        _, calls = run_turns(b, [event_lines(init(), result("ok"))], binding, text="/logout")
        self.assertTrue(calls[0]["stdin"].startswith("Message from the Agora chat:\n"))

    def test_exit_zero_but_failed_result_is_an_error(self):
        b = self.make()
        binding = {"cwd": str(self.tmp)}
        reply, _ = run_turns(b, [event_lines(init(), result(
            "", subtype="error_during_execution", stop=None, errors=["boom"]))], binding)
        self.assertEqual(reply, "(agent error) boom")

    def test_ask_mode_cancellation_explains_the_denied_tool(self):
        b = self.make()
        binding = {"cwd": str(self.tmp), "mode": "ask"}
        denied = {"type": "user", "message": {"content": [{
            "type": "tool_result", "is_error": True,
            "content": "[{\"type\":\"content\",\"content\":{\"type\":\"text\",\"text\":"
                       "\"User cancelled the execution for tool `write`\"}}]"}]}}
        reply, calls = run_turns(b, [(event_lines(
            init(), tool_use("write", file_path="/tmp/a"), denied,
            result("", subtype="error_during_execution", stop="cancelled", errors=["cancelled"])),
            b"permission required: Write `/tmp/a` was not run, as a headless run cannot ask for approval\n")],
            binding)
        self.assertIn("Write `/tmp/a`", reply)
        self.assertIn("/mode agent", reply)
        self.assertFalse(reply.startswith("(agent error)"))
        self.assertEqual(calls[0]["argv"][calls[0]["argv"].index("--permission-mode") + 1], "default")
        self.assertEqual(binding["session_id"], SID)  # the turn is kept

    def test_plan_mode_returns_plan_with_next_step(self):
        b = self.make()
        binding = {"cwd": str(self.tmp), "mode": "plan"}
        reply, calls = run_turns(b, [event_lines(init(), result("# Plan\n1. do it"))], binding)
        self.assertTrue(reply.startswith("# Plan"))
        # The next-step footer is added when posting, not to the raw reply.
        self.assertNotIn("/mode agent", reply)

    def test_plan_mode_history_ask_is_served_then_footer_added(self):
        """Gate pass 4: the plan footer must not hide a sentinel-only reply."""
        b = self.make()
        b.bindings["c1"] = {"cwd": str(self.tmp), "mode": "plan"}
        ask = bridge.HISTORY_SENTINEL + ' {"scope": "thread", "limit": 50}'
        frame = {"channel_id": "c1", "message_id": "m1", "text": "what did we decide?"}

        async def main():
            with patch.object(b, "run_agent", AsyncMock(return_value=ask)), \
                    patch.object(b, "_serve_asks", AsyncMock(return_value="# Plan\nWe decided X.")) as serve:
                await b.forward_to_agent("c1", frame, "what did we decide?")
                for _ in range(50):
                    if b.post.called:
                        break
                    await asyncio.sleep(0.01)
            return serve

        serve = asyncio.run(main())
        self.assertEqual(serve.call_args.args[3], ask)
        posted = " ".join(str(c.args[1]) for c in b.post.call_args_list)
        self.assertIn("We decided X.", posted)
        self.assertIn("/mode agent", posted)

    def test_unknown_model_falls_back_once(self):
        b = self.make()
        b.bindings["c1"] = binding = {"cwd": str(self.tmp), "model": "grok-old"}
        err = result("", subtype="error_during_execution", stop=None, sid="",
                     errors=["Couldn't set model 'grok-old': Invalid params: \"unknown model id\""])
        reply, calls = run_turns(b, [event_lines(err), event_lines(init(), result("ok"))], binding)
        self.assertEqual(reply, "ok")
        self.assertIn("-m", calls[0]["argv"])
        self.assertNotIn("-m", calls[1]["argv"])
        self.assertNotIn("model", binding)
        self.assertIn("grok-old", b.fallback_notes["c1"])

    def test_unknown_model_tries_the_next_account_before_clearing(self):
        """Gate pass 6: a model only another account offers is kept."""
        b = self.make(fallback=True)
        b.bindings["c1"] = binding = {"cwd": str(self.tmp), "model": "grok-4.7-build-fast"}
        err = result("", subtype="error_during_execution", stop=None, sid="",
                     errors=["Couldn't set model: Invalid params: \"unknown model id\""])
        reply, calls = run_turns(b, [event_lines(err), event_lines(init(), result("ok"))], binding)
        self.assertEqual(reply, "ok")
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]["env"]["GROK_HOME"], str(self.work))
        self.assertEqual(calls[1]["env"]["GROK_HOME"], str(self.personal))
        self.assertIn("-m", calls[1]["argv"])
        self.assertEqual(binding["model"], "grok-4.7-build-fast")

    def test_child_env_drops_shared_auth_overrides_with_several_accounts(self):
        """Gate pass 6: GROK_AUTH* must not merge separate accounts."""
        with patch.dict(os.environ, {"GROK_AUTH_PATH": "/x/auth.json"}):
            self.assertNotIn("GROK_AUTH_PATH", self.make().child_env("work"))
        with patch.dict(os.environ, {"XAI_API_KEY": "k"}):
            self.assertNotIn("XAI_API_KEY", self.make().child_env("work"))
            self.assertEqual(self.make(accounts="").child_env()["XAI_API_KEY"], "k")
            # With several accounts the key does not make a signed-out home usable.
            (self.personal / "auth.json").unlink()
            self.assertEqual(self.make()._account_status("personal"), "unavailable")
        with patch.dict(os.environ, {"GROK_AUTH_PATH": "/x/auth.json"}):
            self.assertIn("GROK_AUTH_PATH", self.make(accounts="").child_env())

    def test_missing_session_restarts_fresh_with_notice(self):
        b = self.make()
        b.bindings["c1"] = binding = {"cwd": str(self.tmp), "session_id": SID, "session_account": "work"}
        missing = (event_lines(result("", subtype="error_during_execution", stop=None, sid="",
                                      errors=[f"No saved copy of session {SID} was found remotely."])),
                   b"", 1)
        reply, calls = run_turns(b, [missing, event_lines(init(SID2), result("fresh", sid=SID2))], binding)
        self.assertEqual(reply, "fresh")
        self.assertNotIn("-r", calls[1]["argv"])
        self.assertEqual(binding["session_id"], SID2)
        self.assertIn("was not found", b.post.call_args.args[1])

    def test_no_result_reports_stderr(self):
        b = self.make()
        binding = {"cwd": str(self.tmp)}
        reply, _ = run_turns(b, [([], b"Error: disk on fire\n", 1)], binding)
        self.assertIn("disk on fire", reply)
        self.assertTrue(reply.startswith("(agent error)"))


class FallbackTests(BridgeCase):
    LIMIT = result("", subtype="error_during_execution", stop=None, sid="",
                   errors=["usage_limit_reached: You hit your weekly limit."])

    def test_off_by_default_reports_the_limit(self):
        b = self.make()
        binding = {"cwd": str(self.tmp)}
        reply, calls = run_turns(b, [event_lines(self.LIMIT)], binding)
        self.assertEqual(len(calls), 1)
        self.assertIn("Account work hit its Grok usage limit", reply)
        self.assertIn("did not say when it resets", reply)
        self.assertEqual(b._account_status("work"), "limited")
        deadline, known = b.limits["work"]
        self.assertFalse(known)
        self.assertAlmostEqual(deadline, time.time() + 900, delta=5)

    def test_limit_moves_to_next_account_in_a_fresh_session(self):
        b = self.make(fallback=True)
        b.bindings["c1"] = binding = {"cwd": str(self.tmp), "session_id": SID, "session_account": "work"}
        reply, calls = run_turns(b, [event_lines(self.LIMIT), event_lines(init(SID2), result("ok", sid=SID2))], binding)
        self.assertEqual(reply, "ok")
        self.assertEqual(calls[1]["env"]["GROK_HOME"], str(self.personal))
        self.assertNotIn("-r", calls[1]["argv"])
        self.assertEqual(binding["session_account"], "personal")
        self.assertIn("retried on personal in a fresh Grok session", b.fallback_notes["c1"])
        # Next turn stays in the live session on personal rather than bouncing back.
        b.limits.clear()
        _, calls = run_turns(b, [event_lines(init(SID2), result("again", sid=SID2))], binding)
        self.assertEqual(calls[0]["env"]["GROK_HOME"], str(self.personal))
        self.assertIn("-r", calls[0]["argv"])

    def test_no_retry_once_grok_started_changing_things(self):
        b = self.make(fallback=True)
        binding = {"cwd": str(self.tmp)}
        lines = event_lines(init(), tool_use("write", file_path="/tmp/x"), self.LIMIT)
        reply, calls = run_turns(b, [lines], binding)
        self.assertEqual(len(calls), 1)
        self.assertIn("did not repeat the turn on personal", b.fallback_notes["c1"])
        self.assertTrue(reply.startswith("(agent error)"))

    def test_bare_403_does_not_fail_over(self):
        b = self.make(fallback=True)
        binding = {"cwd": str(self.tmp)}
        err = result("", subtype="error_during_execution", stop=None, errors=["HTTP 403 Forbidden"])
        reply, calls = run_turns(b, [event_lines(err)], binding)
        self.assertEqual(len(calls), 1)
        self.assertEqual(reply, "(agent error) HTTP 403 Forbidden")
        self.assertNotIn("work", b.limits)

    def test_pinned_chat_stays_unless_its_own_fallback_is_on(self):
        b = self.make(fallback=True)
        binding = {"cwd": str(self.tmp), "account": "work"}
        self.assertEqual(b._fallback_order(binding), ["work"])
        binding["fallback"] = True
        self.assertEqual(b._fallback_order(binding), ["work", "personal"])
        binding["fallback"] = ["personal"]
        self.assertEqual(b._fallback_order(binding), ["work", "personal"])
        # A stored login wins over XAI_API_KEY inside grok, so fallback stays on.
        with patch.dict(os.environ, {"XAI_API_KEY": "k"}):
            self.assertEqual(b._fallback_order(binding), ["work", "personal"])

    def test_outage_does_not_fail_over_to_another_account(self):
        """Round 2 gate: only limit/rate errors move a turn to another account."""
        b = self.make(fallback=True)
        binding = {"cwd": str(self.tmp)}
        outage = result("", subtype="error_during_execution", stop=None, sid="",
                        errors=["service_unavailable: temporarily overloaded"])
        scripts = [event_lines(outage)] * (bridge.TEMPORARY_RETRIES + 1)
        reply, calls = run_turns(b, scripts, binding)
        self.assertTrue(reply.startswith("(agent error)"))
        self.assertTrue(all(c["env"]["GROK_HOME"] == str(self.work) for c in calls))

    def test_known_reset_reaches_the_usage_panel(self):
        b = self.make(fallback=True)
        binding = {"cwd": str(self.tmp)}
        limit = result("", subtype="error_during_execution", stop=None,
                       errors=['rate_limited {"retry_after_ms": 120000}'])
        run_turns(b, [event_lines(limit), event_lines(init(), result("ok"))], binding)
        updates = self.sent(b, "usage_update")
        self.assertTrue(any(u["account"] == "work" and u.get("limited_until") and u["windows"] == []
                            and u["provider"] == "grok" for u in updates))
        routing = b._usage_routing()
        self.assertEqual({a["account"]: a["status"] for a in routing["accounts"]},
                         {"work": "limited", "personal": "usable"})
        self.assertEqual(routing["default_account"], "personal")
        self.assertEqual(routing["default_reason"], "fallback")

    def test_temporary_errors_retry_the_same_account(self):
        b = self.make()
        binding = {"cwd": str(self.tmp)}
        busy = event_lines(result("", subtype="error_during_execution", stop=None,
                                  errors=["Grok is temporarily overloaded"]))
        reply, calls = run_turns(b, [busy, busy, event_lines(init(), result("ok"))], binding)
        self.assertEqual(reply, "ok")
        self.assertEqual(len(calls), 3)

    def test_login_failure_names_the_fix(self):
        b = self.make()
        binding = {"cwd": str(self.tmp)}
        reply, _ = run_turns(b, [(event_lines(result(
            "", subtype="error_during_execution", stop=None, errors=["Not signed in"])), b"", 1)], binding)
        self.assertIn(f"GROK_HOME={self.work} grok login --device-auth", reply)
        self.assertEqual(b._account_status("work"), "unavailable")


class SwitchTests(BridgeCase):
    def test_list_shows_emails_not_tokens(self):
        b = self.make()
        listing = b._cmd_switch("", "c1")
        self.assertIn("work@example.com", listing)
        self.assertNotIn("SECRET", listing)

    def test_bridge_wide_switch_releases_unpinned_sessions(self):
        b = self.make()
        b.bindings = {
            "c1": {"cwd": "/tmp", "session_id": SID, "session_account": "work"},
            "c2": {"cwd": "/tmp", "session_id": SID2, "session_account": "personal", "account": "personal"},
        }
        b.busy = {"c1"}
        self.assertIn("still in flight", b._cmd_switch("personal", "c1"))
        b.busy = set()
        reply = b._cmd_switch("personal", "c1")
        self.assertIn("1 bound session(s) released", reply)
        self.assertEqual(b.account, "personal")
        self.assertIsNone(b.bindings["c1"]["session_id"])
        self.assertEqual(b.bindings["c2"]["session_id"], SID2)
        saved = json.loads((self.tmp / "state.json").read_text())
        self.assertEqual(saved["account"], "personal")

    def test_switch_refuses_a_signed_out_account(self):
        b = self.make()
        (self.personal / "auth.json").unlink()
        reply = b._cmd_switch("personal", "c1")
        self.assertIn("Cannot switch to personal", reply)
        self.assertIn(f"GROK_HOME={self.personal} grok login --device-auth", reply)
        self.assertEqual(b.account, "work")

    def test_switch_here_waits_for_a_threads_first_message(self):
        """Round 2 gate: pinning an unstarted thread would bypass its fork."""
        b = self.make()
        b.bindings["c1"] = {"cwd": "/tmp", "session_id": SID, "session_account": "personal"}
        reply = b._cmd_switch("personal --here", "c1:t1")
        self.assertIn("Send a message in this thread first", reply)
        self.assertNotIn("c1:t1", b.bindings)

    def test_here_pins_and_reset_returns(self):
        b = self.make()
        b.bindings["c1"] = {"cwd": "/tmp", "session_id": SID, "session_account": "work"}
        reply = b._cmd_switch("personal --here", "c1")
        self.assertIn("starts a new Grok session", reply)
        self.assertEqual(b.bindings["c1"]["account"], "personal")
        self.assertIsNone(b.bindings["c1"]["session_id"])
        b.bindings["c1"].update(session_id=SID2, session_account="personal")
        self.assertIn("Already on personal", b._cmd_switch("personal --here", "c1"))
        reply = b._cmd_switch("--here --reset", "c1")
        self.assertNotIn("account", b.bindings["c1"])
        self.assertIsNone(b.bindings["c1"]["session_id"])
        self.assertIn("switched from personal to work", reply)

    def test_fallback_command(self):
        b = self.make()
        self.assertIn("first", b._cmd_fallback("c1", "on --here"))
        b.bindings["c1"] = {"cwd": "/tmp"}
        self.assertIn("work, personal", b._cmd_fallback("c1", "on --here"))
        self.assertIn("Unknown fallback account", b._cmd_fallback("c1", "nope --here"))
        b._cmd_fallback("c1", "off --here")
        self.assertIs(b.bindings["c1"]["fallback"], False)
        b._cmd_fallback("c1", "default --here")
        self.assertNotIn("fallback", b.bindings["c1"])
        self.assertIn("never caps", b._cmd_fallback("c1", ""))
        self.assertIn("Usage", b._cmd_fallback("c1", "cap work 90"))


class StateTests(BridgeCase):
    def test_round_trip_and_moved_accounts(self):
        b = self.make()
        b.account = "personal"
        b.bindings = {
            "c1": {"cwd": "/tmp", "session_id": SID, "session_account": "work", "fallback": ["personal"]},
            "c2": {"cwd": "/tmp", "session_id": SID2, "session_account": "personal", "account": "personal"},
            "c3:9": {"cwd": "/tmp", "session_id": None, "_fork_context": ""},
        }
        b._save_state()
        saved = json.loads((self.tmp / "state.json").read_text())
        self.assertEqual(saved["_v"], 2)
        self.assertNotIn("c3:9", saved["bindings"])
        # Rename the accounts: same homes, new names.
        again = self.make(accounts=f"job:{self.work},home:{self.personal}")
        self.assertEqual(again.account, "home")
        self.assertEqual(again.bindings["c1"]["session_account"], "job")
        self.assertEqual(again.bindings["c1"]["fallback"], ["home"])
        self.assertEqual(again.bindings["c2"]["account"], "home")
        # Drop the personal home: its sessions and pins are released.
        solo = self.make(accounts=f"work:{self.work}")
        self.assertEqual(solo.account, "work")
        self.assertIsNone(solo.bindings["c2"]["session_id"])
        self.assertNotIn("account", solo.bindings["c2"])
        self.assertEqual(solo.bindings["c1"]["session_id"], SID)


class ThreadForkTests(BridgeCase):
    def test_thread_forks_the_main_session(self):
        b = self.make()
        b.bindings["c1"] = {"cwd": str(self.tmp), "session_id": SID, "session_account": "work",
                            "model": "grok-4.6"}
        frame = {"channel_id": "c1", "thread_id": 7, "author": {"type": "user"}}
        self.assertTrue(asyncio.run(b._ensure_thread_fork("c1:7", frame)))
        thread = b.bindings["c1:7"]
        self.assertEqual(thread["_fork_from"], SID)
        self.assertEqual(thread["model"], "grok-4.6")
        thread["_fork_seeded"] = True
        reply, calls = run_turns(b, [event_lines(init(SID2), result("forked", sid=SID2))], thread, key="c1:7")
        self.assertEqual(reply, "forked")
        argv = calls[0]["argv"]
        self.assertEqual(argv[argv.index("-r") + 1], SID)
        self.assertIn("--fork-session", argv)
        self.assertEqual(thread["session_id"], SID2)
        for field in ("_fork_from", "_fork_account", "_fork_context"):
            self.assertNotIn(field, thread)

    def test_fork_init_naming_the_source_is_not_adopted(self):
        """PR #285 review: an init with the main session's id must not bind the thread to it."""
        b = self.make()
        b.bindings["c1"] = {"cwd": str(self.tmp), "session_id": SID, "session_account": "work"}
        thread = {"cwd": str(self.tmp), "session_id": None, "_fork_context": "",
                  "_fork_from": SID, "_fork_account": "work", "_fork_seeded": True}
        b.bindings["c1:7"] = thread
        reply, calls = run_turns(b, [event_lines(init(SID), result("forked", sid=SID2))], thread, key="c1:7")
        self.assertEqual(thread["session_id"], SID2)
        self.assertNotIn("_fork_reused_source", thread)
        self.assertEqual(b.bindings["c1"]["session_id"], SID)

    def test_fork_that_reuses_the_source_drops_the_thread(self):
        """PR #285 review: a --fork-session no-op never shares the main session."""
        b = self.make()
        b.bindings["c1"] = {"cwd": str(self.tmp), "session_id": SID, "session_account": "work"}
        thread = {"cwd": str(self.tmp), "session_id": None, "_fork_context": "",
                  "_fork_from": SID, "_fork_account": "work", "_fork_seeded": True}
        b.bindings["c1:7"] = thread
        reply, calls = run_turns(b, [event_lines(init(SID), result("same", sid=SID))], thread, key="c1:7")
        self.assertIsNone(thread["session_id"])
        self.assertTrue(thread["_fork_reused_source"])

        b2 = self.make()
        b2.bindings["c1"] = {"cwd": str(self.tmp), "session_id": SID, "session_account": "work"}
        frame = {"channel_id": "c1", "thread_id": 7, "message_id": "m1", "author": {"type": "user"}}

        async def fake_run(key, frame, binding, text):
            binding["_fork_reused_source"] = True
            return "answer"

        async def main():
            with patch.object(b2, "run_agent", side_effect=fake_run):
                await b2.forward_to_agent("c1:7", frame, "question")
                for _ in range(50):
                    if b2.post.called:
                        break
                    await asyncio.sleep(0.01)

        asyncio.run(main())
        posted = " ".join(str(c.args[1]) for c in b2.post.call_args_list)
        self.assertIn("didn't create a separate copy", posted)
        self.assertNotIn("c1:7", b2.bindings)
        self.assertEqual(b2.bindings["c1"]["session_id"], SID)

    def test_thread_on_another_account_is_seeded_from_history(self):
        b = self.make()
        b.history_enabled = True
        b._recent_main_history = AsyncMock(return_value="tom: the root message")
        thread = {"cwd": str(self.tmp), "session_id": None, "_fork_context": "",
                  "_fork_from": SID, "_fork_account": "work", "account": "personal",
                  "_fork_seeded": True}
        b.bindings["c1:7"] = thread
        reply, calls = run_turns(b, [event_lines(init(SID2), result("seeded", sid=SID2))], thread, key="c1:7",
                                 frame={"channel_id": "c1", "thread_id": 7})
        self.assertNotIn("-r", calls[0]["argv"])
        self.assertIn("tom: the root message", calls[0]["stdin"])
        self.assertIn("new thread about the root message", calls[0]["stdin"])

    def test_missing_fork_source_falls_back_to_seed(self):
        b = self.make()
        thread = {"cwd": str(self.tmp), "session_id": None, "_fork_context": "",
                  "_fork_from": SID, "_fork_account": "work", "_fork_seeded": True}
        b.bindings["c1:7"] = thread
        missing = (event_lines(result("", subtype="error_during_execution", stop=None, sid="",
                                      errors=[f"No saved copy of session {SID} was found remotely."])), b"", 1)
        reply, calls = run_turns(b, [missing, event_lines(init(SID2), result("ok", sid=SID2))], thread, key="c1:7")
        self.assertEqual(reply, "ok")
        self.assertNotIn("-r", calls[1]["argv"])
        self.assertEqual(thread["session_id"], SID2)


class CommandTests(BridgeCase):
    def test_effort_is_validated_against_the_model(self):
        b = self.make()
        b.bindings["c1"] = {"cwd": "/tmp", "model": "grok-4.5"}
        self.assertIn("Unknown effort", b._cmd_effort("c1", "xhigh"))
        self.assertIn("set to high", b._cmd_effort("c1", "high"))
        b.bindings["c1"]["effort"] = "xhigh"
        self.assertIn("was reset", b._cmd_model("c1", "4.5"))
        self.assertNotIn("effort", b.bindings["c1"])

    def test_models_lists_cache_or_builtin(self):
        b = self.make()
        b.bindings["c1"] = {"cwd": "/tmp"}
        text = asyncio.run(b._cmd_models("c1"))
        self.assertIn("grok-4.7", text)
        self.assertIn("built-in list", text)
        (self.work / "models_cache.json").write_text(json.dumps({"models": {
            "grok-4.7": {"info": {"supports_reasoning_effort": True,
                                   "reasoning_efforts": [{"id": "low"}, {"id": "high"}]}}}}))
        text = asyncio.run(b._cmd_models("c1"))
        self.assertIn("grok-4.7 — effort: low, high", text)
        self.assertNotIn("built-in", text)

    def test_stop_terminates_then_kills_after_grace(self):
        b = self.make()
        proc = Mock(returncode=None)
        b.procs["c1"] = proc
        b.busy.add("c1")
        loop = Mock()
        with patch.object(bridge.asyncio, "get_running_loop", return_value=loop):
            self.assertIn("Stopping", b._cmd_stop("c1"))
        proc.terminate.assert_called_once()
        self.assertEqual(loop.call_later.call_args.args[0], 12)
        self.assertEqual(loop.call_later.call_args.args[1], bridge._kill_if_running)

    def test_use_binds_a_session_from_the_chat_account(self):
        b = self.make()
        folder = self.personal / "sessions" / "x" / SID
        folder.mkdir(parents=True)
        (folder / "summary.json").write_text(json.dumps({
            "info": {"id": SID, "cwd": str(self.tmp)}, "generated_title": "hello"}))
        b.bindings["c1"] = {"cwd": str(self.tmp), "account": "personal"}
        self.assertIn("Bound to session", b._cmd_use("c1", SID))
        self.assertEqual(b.bindings["c1"]["session_account"], "personal")
        self.assertEqual(b.bindings["c1"]["account"], "personal")
        b.bindings["c2"] = {"cwd": str(self.tmp)}
        self.assertIn("not found for account work", b._cmd_use("c2", SID))

    def test_numeric_use_rejects_an_unexpected_session_id(self):
        """PR #285 review: ids from summary.json are validated on the /use <n> path too."""
        b = self.make()
        b.bindings["c1"] = {"cwd": str(self.tmp)}
        b.listings["c1"] = [{"session_id": "../../etc --flag", "cwd": str(self.tmp), "account": "work"}]
        self.assertIn("unexpected id", b._cmd_use("c1", "1"))
        self.assertNotIn("session_id", {k for k, v in b.bindings["c1"].items() if v})

    def test_status_in_a_new_thread_shows_inherited_settings(self):
        """PR #285 review: /status uses the inherited binding like the account commands."""
        b = self.make()
        b.bindings["c1"] = {"cwd": str(self.tmp), "session_id": SID, "session_account": "work",
                            "model": "grok-4.6"}
        text = b._cmd_status("c1:7")
        self.assertNotIn("No session bound", text)
        self.assertIn("grok-4.6", text)

    def test_effort_usage_for_a_model_without_levels(self):
        """PR #285 review: no 'Usage: /effort <default>' for a model with no effort setting."""
        b = self.make()
        b.bindings["c1"] = {"cwd": "/tmp", "model": "grok-nolevels"}
        with patch.object(bridge, "model_efforts", return_value=()):
            text = b._cmd_effort("c1", "")
        self.assertIn("has no reasoning effort setting", text)
        self.assertNotIn("Usage: /effort <default>", text)

    def test_bare_binding_map_keeps_sessions_on_the_default_account(self):
        """PR #285 review: an upgraded bare map belongs to the default account."""
        with patch.dict(os.environ, {"GROK_HOME": str(self.work)}):
            (self.tmp / "state.json").write_text(json.dumps(
                {"c1": {"cwd": str(self.tmp), "session_id": SID}}))
            b = self.make(accounts="")
        self.assertEqual(b.bindings["c1"]["session_id"], SID)

    def test_help_matches_dispatch(self):
        for command in ("/switch", "/fallback", "/models", "/effort", "/mode", "/stop"):
            self.assertIn(command, bridge.HELP)
        self.assertNotIn("/compact", bridge.HELP)

    def test_refresh_resends_routing_without_spawning(self):
        b = self.make()
        with patch.object(bridge.asyncio, "create_subprocess_exec") as spawn:
            asyncio.run(b.refresh_usage())
        spawn.assert_not_called()
        self.assertEqual(len(self.sent(b, "usage_routing")), 1)


class ReviewFixTests(BridgeCase):
    LIMIT = FallbackTests.LIMIT

    def test_failed_fork_attempt_keeps_fork_for_the_next_account(self):
        """Finding 1: init adopts a session, then the attempt hits a limit."""
        b = self.make(fallback=True)
        b.history_enabled = True
        b._recent_main_history = AsyncMock(return_value="tom: root")
        thread = {"cwd": str(self.tmp), "session_id": None, "_fork_context": "",
                  "_fork_from": SID, "_fork_account": "work", "_fork_seeded": True}
        b.bindings["c1:7"] = thread
        failing = event_lines(init("01a2c600-0000-7000-8000-00000000000f"), self.LIMIT)
        reply, calls = run_turns(b, [failing, event_lines(init(SID2), result("ok", sid=SID2))],
                                 thread, key="c1:7", frame={"channel_id": "c1", "thread_id": 7})
        self.assertEqual(reply, "ok")
        self.assertIn("--fork-session", calls[0]["argv"])
        # personal cannot open work's session, so it gets the history seed.
        self.assertNotIn("-r", calls[1]["argv"])
        self.assertIn("tom: root", calls[1]["stdin"])
        self.assertEqual(thread["session_id"], SID2)
        self.assertNotIn("_fork_context", thread)

    def test_failed_move_keeps_the_original_session(self):
        """Finding 2: a fresh session on the fallback account fails too."""
        b = self.make(fallback=True)
        b.bindings["c1"] = binding = {"cwd": str(self.tmp), "session_id": SID, "session_account": "work"}
        b.limits["work"] = (time.time() + 600, True)
        failing = event_lines(init("01a2c600-0000-7000-8000-00000000000e"), self.LIMIT)
        reply, calls = run_turns(b, [failing], binding)
        self.assertTrue(reply.startswith("(agent error)"))
        self.assertEqual(calls[0]["env"]["GROK_HOME"], str(self.personal))
        self.assertEqual(binding["session_id"], SID)
        self.assertEqual(binding["session_account"], "work")
        saved = json.loads((self.tmp / "state.json").read_text())
        self.assertEqual(saved["bindings"]["c1"]["session_id"], SID)

    def test_limit_after_edits_keeps_the_new_session(self):
        """Gate pass 7: a session that holds edits is not undone."""
        b = self.make()
        b.bindings["c1"] = binding = {"cwd": str(self.tmp)}
        failing = event_lines(init(SID2), tool_use("write", file_path="x", content="y"), self.LIMIT)
        reply, calls = run_turns(b, [failing], binding)
        self.assertTrue(reply.startswith("(agent error)"))
        self.assertEqual(binding["session_id"], SID2)

    def test_model_kept_when_its_account_is_only_limited(self):
        """Gate pass 7: limit on the account with the model, rejection on the other."""
        b = self.make(fallback=True)
        b.bindings["c1"] = binding = {"cwd": str(self.tmp), "model": "grok-4.7-build-fast"}
        reject = result("", subtype="error_during_execution", stop=None, sid="",
                        errors=["Couldn't set model: Invalid params: \"unknown model id\""])
        reply, calls = run_turns(b, [event_lines(self.LIMIT), event_lines(reject)], binding)
        self.assertTrue(reply.startswith("(agent error)"))
        self.assertEqual(binding["model"], "grok-4.7-build-fast")
        self.assertIn("usage limit", b.fallback_notes.get("c1", ""))

    def test_leaving_the_session_account_is_announced(self):
        """Round 2 gate: a fresh session on another account is never silent."""
        b = self.make(fallback=True)
        binding = {"cwd": str(self.tmp), "session_id": SID, "session_account": "personal"}
        b.limits["personal"] = (time.time() + 600, True)
        accounts, notices = b._run_candidates(binding)
        self.assertEqual(accounts, ["work"])
        self.assertTrue(any("fresh session on work" in n for n in notices))
        # Staying on the session's own account adds no such notice.
        b.limits.clear()
        self.assertFalse(any("fresh session" in n for n in b._run_candidates(binding)[1]))

    def test_use_refuses_when_the_chat_moved_during_lookup(self):
        """Round 2 gate: /use must not bind across a concurrent /switch."""
        b = self.make()
        b.bindings["c1"] = {"cwd": str(self.tmp), "session_id": None}
        real = bridge.find_session

        def moving_lookup(arg, home):
            b.bindings["c1"] = {"cwd": str(self.tmp), "session_id": None, "account": "personal"}
            return {"session_id": SID, "cwd": str(self.tmp)}
        with patch.object(bridge, "find_session", moving_lookup):
            reply = b._cmd_use("c1", SID)
        self.assertIn("changed while looking that up", reply)
        self.assertIsNone(b.bindings["c1"]["session_id"])
        self.assertIs(bridge.find_session, real)

    def test_nothing_usable_runs_on_the_session_owner(self):
        """Gate pass 7: keep the live conversation when no account is ready."""
        b = self.make(fallback=True)
        binding = {"cwd": str(self.tmp), "session_id": SID, "session_account": "personal"}
        b.limits["work"] = (time.time() + 600, False)
        b.limits["personal"] = (time.time() + 600, False)
        self.assertEqual(b._run_candidates(binding)[0], ["personal"])

    def test_send_from_a_worker_thread_goes_through_the_loop(self):
        """Finding 3: _save_state from asyncio.to_thread must not touch the queue directly."""
        b = self.make()

        async def main():
            import threading
            b.loop = asyncio.get_running_loop()
            callers = []
            real_put = b.outbox.put_nowait
            with patch.object(b.outbox, "put_nowait",
                              side_effect=lambda f: (callers.append(threading.current_thread()), real_put(f))):
                await asyncio.to_thread(b.send, {"type": "x"})
                await asyncio.sleep(0)
            self.assertEqual(callers, [threading.main_thread()])
            self.assertEqual(b.outbox.get_nowait(), {"type": "x"})
        asyncio.run(main())

    def test_stderr_chatter_does_not_classify_or_lose_the_session(self):
        """Finding 4: only structured errors are classified."""
        b = self.make(fallback=True)
        b.bindings["c1"] = binding = {"cwd": str(self.tmp), "session_id": SID, "session_account": "work"}
        noisy = (f'Session "{SID}" not found locally, restoring conversation from remote...\n'
                 "tool output: 401 unauthorized from example.com; server overloaded\n").encode()
        err = result("", subtype="error_during_execution", stop=None, errors=["boom"])
        reply, calls = run_turns(b, [(event_lines(init(), err), noisy)], binding)
        self.assertEqual(reply, "(agent error) boom")
        self.assertEqual(len(calls), 1)
        self.assertEqual(binding["session_id"], SID)
        self.assertEqual(b.limits, {})
        self.assertFalse(bridge.is_session_unavailable(f'Session "{SID}" not found locally'))
        self.assertIsNone(bridge.classify_failure("401 unauthorized; server overloaded"))

    def test_fork_that_emits_init_then_misses_takes_the_seed_branch(self):
        """Finding 5."""
        b = self.make()
        b.history_enabled = True
        b._recent_main_history = AsyncMock(return_value="tom: root")
        thread = {"cwd": str(self.tmp), "session_id": None, "_fork_context": "",
                  "_fork_from": SID, "_fork_account": "work", "_fork_seeded": True}
        b.bindings["c1:7"] = thread
        missing = (event_lines(init("01a2c600-0000-7000-8000-00000000000d"),
                               result("", subtype="error_during_execution", stop=None, sid="",
                                      errors=[f"No saved copy of session {SID} was found remotely."])), b"", 1)
        reply, calls = run_turns(b, [missing, event_lines(init(SID2), result("ok", sid=SID2))],
                                 thread, key="c1:7", frame={"channel_id": "c1", "thread_id": 7})
        self.assertEqual(reply, "ok")
        self.assertIn("tom: root", calls[1]["stdin"])
        b.post.assert_not_called()  # no "session not found" notice for a fork
        self.assertEqual(thread["session_id"], SID2)

    def test_follow_up_hops_stay_on_the_asking_account(self):
        """Finding 6."""
        b = self.make(fallback=True)
        binding = {"cwd": str(self.tmp), "session_id": SID, "session_account": "work"}
        frame = {"channel_id": "c1", "_follow_up": True}
        self.assertEqual(b._run_candidates(binding, frame), (["work"], []))
        b.limits["work"] = (time.time() + 600, True)
        reply, calls = run_turns(b, [], binding, frame=frame)
        self.assertEqual(calls, [])
        self.assertIn("Account work hit its Grok usage limit", reply)
        self.assertEqual(binding["session_id"], SID)

    def test_new_thread_forks_on_the_main_sessions_account(self):
        """Gate pass 2: the fork source's account goes first, not the preferred one."""
        b = self.make(fallback=True)
        binding = {"cwd": str(self.tmp), "_fork_from": SID, "_fork_account": "personal"}
        self.assertEqual(b._run_candidates(binding), (["personal", "work"], []))
        # An unusable fork account falls back to the usual order.
        b.limits["personal"] = (time.time() + 600, True)
        self.assertEqual(b._run_candidates(binding)[0], ["work"])

    def test_stop_during_a_failed_attempt_prevents_the_fallback_run(self):
        """Round 2 gate: a /stop after a limit result must not move to another account."""
        b = self.make(fallback=True)
        b.busy.add("c1")
        binding = {"cwd": str(self.tmp)}
        limit = result("", subtype="error_during_execution", stop=None, sid="",
                       errors=["usage_limit_reached: You hit your weekly limit."])
        spawned = []

        async def main():
            proc = fake_proc(event_lines(limit))
            proc.returncode = None

            async def wait_with_late_stop():
                b._cmd_stop("c1")
                proc.returncode = 0
                return 0
            proc.wait = AsyncMock(side_effect=wait_with_late_stop)

            async def fake_exec(*argv, **kwargs):
                spawned.append(argv)
                return proc
            with patch.object(bridge.asyncio, "create_subprocess_exec", fake_exec), \
                    patch.object(bridge.asyncio, "sleep", AsyncMock()):
                with self.assertRaises(bridge.RunStopped):
                    await b.run_agent("c1", {"channel_id": "c1"}, binding, "hi")

        asyncio.run(main())
        self.assertEqual(len(spawned), 1)
        self.assertNotIn("c1", b.stop_requested)

    def test_stop_after_result_keeps_the_finished_reply(self):
        """Gate pass 3: /stop in the post-result grace window."""
        b = self.make()
        b.busy.add("c1")
        binding = {"cwd": str(self.tmp)}
        script = event_lines(init(), assistant_text("all done"), result("all done"))

        async def main():
            proc = fake_proc(script)
            proc.returncode = None  # grok is still open after its result

            async def wait_with_late_stop():
                b._cmd_stop("c1")
                proc.returncode = 0
                return 0
            proc.wait = AsyncMock(side_effect=wait_with_late_stop)

            async def fake_exec(*argv, **kwargs):
                return proc
            with patch.object(bridge.asyncio, "create_subprocess_exec", fake_exec), \
                    patch.object(bridge.asyncio, "sleep", AsyncMock()):
                reply = await b.run_agent("c1", {"channel_id": "c1"}, binding, "hi")
            proc.terminate.assert_not_called()
            return reply

        self.assertIn("all done", asyncio.run(main()))

    def test_symlinked_default_home_survives_restart(self):
        """Finding 7."""
        link = self.tmp / "link-home"
        link.symlink_to(self.work)
        with patch.dict(os.environ, {"GROK_HOME": str(link)}):
            self.assertEqual(bridge.default_grok_home(), self.work)
            b = self.make(accounts="")
            b.bindings["c1"] = {"cwd": "/tmp", "session_id": SID, "session_account": "default"}
            b._save_state()
            again = self.make(accounts="")
            self.assertEqual(again.bindings["c1"]["session_id"], SID)

    def test_child_env_hides_bridge_settings(self):
        """Finding 8."""
        b = self.make()
        with patch.dict(os.environ, {"AGORA_PAIRING_TOKEN": "pt", "AGORA_PAIRING_TOKEN_FILE": "/x",
                                     "AGORA_URL": "wss://x", "PATH": os.environ.get("PATH", "")}):
            env = b.child_env()
        self.assertFalse([k for k in env if k.startswith("AGORA_")])
        with patch.dict(os.environ, {"GROK_EFFORT": "xhigh", "GROK_MODEL": "m", "GROK_SANDBOX": "x"}):
            env = b.child_env()
        self.assertNotIn("GROK_EFFORT", env)
        self.assertNotIn("GROK_MODEL", env)
        self.assertIn("GROK_SANDBOX", env)  # grok's own settings still pass
        self.assertIn("PATH", env)

    def test_api_key_status_matches_what_child_env_forwards(self):
        """PR #285 CI review: one named account with XAI_API_KEY is usable."""
        bare = self.tmp / "grok-bare"
        bare.mkdir()
        with patch.dict(os.environ, {"XAI_API_KEY": "x"}):
            single = self.make(accounts=f"work:{bare}")
            self.assertIn("XAI_API_KEY", single.child_env())
            self.assertTrue(single._api_key_ok())
            self.assertNotEqual(single._account_status("work"), "unavailable")
            several = self.make()
            self.assertNotIn("XAI_API_KEY", several.child_env())
            self.assertFalse(several._api_key_ok())

    def test_here_pins_a_chat_already_on_the_bridge_wide_account(self):
        """Local gate: /switch work --here must pin, or /switch personal moves it."""
        b = self.make()
        b.bindings["c1"] = {"cwd": "/tmp", "session_id": SID, "session_account": "work"}
        self.assertIn("now pinned to work", b._cmd_switch("work --here", "c1"))
        self.assertEqual(b.bindings["c1"]["account"], "work")
        self.assertEqual(b.bindings["c1"]["session_id"], SID)
        self.assertIn("Already on work", b._cmd_switch("work --here", "c1"))
        b._cmd_switch("personal")
        self.assertEqual(b.bindings["c1"]["session_id"], SID)
        self.assertEqual(b.binding_account(b.bindings["c1"]), "work")

    def test_pinning_the_current_account_drops_a_session_held_elsewhere(self):
        """Local gate: a fallback-made session on personal cannot resume on work."""
        b = self.make()
        b.bindings["c1"] = {"cwd": "/tmp", "session_id": SID, "session_account": "personal"}
        reply = b._cmd_switch("work --here", "c1")
        self.assertIn("now pinned to work", reply)
        self.assertIn("starts a new Grok session", reply)
        self.assertIsNone(b.bindings["c1"]["session_id"])

    def test_save_state_keeps_bindings_and_drops_unsettled_forks(self):
        b = self.make()
        b.bindings["c1"] = {"cwd": "/tmp", "session_id": SID, "session_account": "work"}
        b.bindings["c1:t"] = {"cwd": "/tmp", "_fork_context": ""}
        b._save_state()
        saved = json.loads(b.state_file.read_text())["bindings"]
        self.assertEqual(saved["c1"]["session_id"], SID)
        self.assertNotIn("c1:t", saved)

    def test_fallback_here_refuses_while_a_run_is_in_flight(self):
        """PR #285 CI review: same guard as /switch --here."""
        b = self.make()
        b.bindings["c1"] = {"cwd": "/tmp"}
        b.busy.add("c1")
        self.assertIn("in flight", b._cmd_fallback("c1", "off --here"))
        self.assertNotIn("fallback", b.bindings["c1"])


if __name__ == "__main__":
    unittest.main()
