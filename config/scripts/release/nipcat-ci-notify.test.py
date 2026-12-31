import http.client
import io
import json
from pathlib import Path
import runpy
import unittest
from unittest import mock

m = runpy.run_path(str(Path(__file__).with_name("nipcat-ci-notify.py")))
P = m["preview"]
C = m["classify"]


class NotifierTests(unittest.TestCase):
    def test_quota(self):
        p = P(
            "Orca",
            "verify",
            "failed",
            repo="NipcatStudio/orca",
            run_id="123456789",
            failed=[("verify", ["upload-artifact"])],
            log="2026-12-30T02:42:00Z ##[error]Artifact storage quota has been hit.",
        )
        self.assertTrue(p.candidate)
        self.assertIn("存储额度已满", p.body)
        self.assertIn("123456789", p.body)

    def test_upload_log_404_unknown(self):
        p = P(
            "T3 Code",
            "release",
            "failed",
            tag="v0.1.18-nipcat.10",
            repo="NipcatStudio/t3code",
            run_id="987654321",
            failed=[("build", ["Upload macOS assets"])],
            logs_unavailable=True,
        )
        self.assertIn("具体根因未核实", p.body)
        self.assertNotIn("存储额度已满", p.body)

    def test_retry_pending(self):
        self.assertFalse(P("T3 Code", "release", "pending").candidate)

    def test_verify_success_suppressed(self):
        self.assertFalse(P("Orca", "verify", "complete").candidate)

    def test_no_asset_verification(self):
        self.assertFalse(P("T3 Code", "release", "complete", tag="v1").candidate)

    def test_complete(self):
        p = P(
            "Orca",
            "release",
            "complete",
            tag="v1",
            repo="NipcatStudio/orca",
            release=(["修复错误"], [("a.exe", "https://github.com/a"), ("b.dmg", "https://github.com/b")]),
        )
        self.assertTrue(p.candidate)
        self.assertIn("Windows", p.body)
        self.assertEqual(p.fingerprint, P("Orca", "release", "complete", tag="v1", repo="NipcatStudio/orca", release=([], [])).fingerprint)

    def test_same_failure_retry(self):
        args = dict(product="Orca", kind="verify", state="failed", repo="NipcatStudio/orca", failed=[("verify", ["test"])], log="AssertionError")
        self.assertEqual(P(run_id="1", **args).fingerprint, P(run_id="2", **args).fingerprint)

    def test_skip_command_evidence(self):
        self.assertEqual(C("2026-12-30T02:42:00Z \x1b[36;1mecho artifact storage quota\x1b[0m")["category"], "未知")

    def test_heading_sanitized(self):
        address = "foo" + "@" + "example.org"
        text = m["md"](address + " bearer abcdef [x]<x>")
        self.assertNotIn(address, text)
        self.assertNotIn("abcdef", text)
        self.assertIn("\\[x\\]", text)

    def test_clean_redacts_windows_paths_private_ips_and_credentialed_urls(self):
        win_path = "C:" + "\\Users\\demo-user\\project"
        priv_a = ".".join(["10", "0", "1", "2"])
        priv_b = ".".join(["192", "168", "1", "2"])
        priv_c = ".".join(["172", "16", "0", "5"])
        cgnat = ".".join(["100", "64", "12", "34"])
        cred_url = "https://" + "alice:s3cret" + "@" + "example.invalid/repo.git"
        cleaned = m["clean"](f"{win_path} {priv_a} {priv_b} {priv_c} {cgnat} {cred_url}")
        for secret in ("demo-user", priv_a, priv_b, priv_c, cgnat, "alice", "s3cret"):
            self.assertNotIn(secret, cleaned)
        self.assertIn("[内网IP]", cleaned)
        self.assertIn("[已脱敏]", cleaned)

    def test_tail_log_buffer_preserves_late_failure(self):
        head = b"##[error]Artifact storage quota has been hit.\n"
        filler = b"INFO progress line padding for rolling tail buffer check\n" * (85 * 1024)
        tail = b"##[error]No space left on device\n"
        payload = head + filler + tail
        self.assertGreater(len(payload), 4 * 1024 * 1024)
        with mock.patch("urllib.request.build_opener") as opener:
            opener.return_value.open.return_value.__enter__.return_value = io.BytesIO(payload)
            log = m["api"]("/repos/NipcatStudio/orca/actions/jobs/1/logs", "dummy", raw=True)
        self.assertNotIn("Artifact storage quota", log)
        self.assertIn("No space left on device", log)
        self.assertEqual(C(log)["category"], "基础设施/磁盘")

    def test_warning_does_not_override_later_failure(self):
        log = "\n".join([
            "2026-12-30T02:40:00Z ::warning::Anonymous GitHub API check returned HTTP 429 (possible rate limit).",
            "2026-12-30T02:40:10Z ##[warning]ECONNRESET while fetching optional metadata",
            "2026-12-30T02:41:00Z ECONNRESET retried successfully",
            "2026-12-30T02:42:00Z ##[error]No space left on device",
        ])
        diagnosis = C(log)
        self.assertEqual(diagnosis["category"], "基础设施/磁盘")
        self.assertNotIn("429", diagnosis.get("evidence", ""))
        self.assertNotIn("ECONNRESET", diagnosis.get("evidence", ""))

    def test_llm_base_url_normalization(self):
        normalize = m["normalize_llm_endpoint"]
        self.assertEqual(normalize("https://llm.invalid/v1"), "https://llm.invalid/v1/chat/completions")
        self.assertEqual(normalize("https://llm.invalid/custom/v1/"), "https://llm.invalid/custom/v1/chat/completions")
        self.assertEqual(normalize("https://llm.invalid"), "https://llm.invalid/v1/chat/completions")
        self.assertEqual(normalize("https://llm.invalid/v1/chat/completions"), "https://llm.invalid/v1/chat/completions")
        for url in (
            "http://llm.invalid",
            "https://llm.invalid/v1/responses",
            "https://llm.invalid/v1?key=x",
            "https://user:pass@example.invalid/v1",
            "https://@example.invalid/v1",
            "https://:@example.invalid/v1",
            "https://example.invalid:/v1",
            "https://localhost/v1",
            "https://api.localhost/v1",
            "https://gateway.local/v1",
            "https://metadata.google.internal/v1",
            "https://router.home.arpa/v1",
            "https://intranet/v1",
            "https://127.0.0.1/v1",
            "https://127.0.0.1./v1",
            "https://127.1/v1",
            "https://2130706433/v1",
            "https://0x7f000001/v1",
            "https://0177.0.0.1/v1",
            "https://0177.0x0.0.0x1/v1",
            "https://[64:ff9b::127.0.0.1]/v1",
        ):
            self.assertEqual(normalize(url), "", url)
        self.assertEqual(normalize("https://[2001:4860:4860::8888]/v1"), "https://[2001:4860:4860::8888]/v1/chat/completions")

    def test_responses_api_contract(self):
        normalize = m["normalize_llm_endpoint"]
        self.assertEqual(normalize("https://llm.invalid/v1", "responses"), "https://llm.invalid/v1/responses")
        self.assertEqual(normalize("https://llm.invalid/v1/responses", "responses"), "https://llm.invalid/v1/responses")
        self.assertEqual(normalize("https://llm.invalid/v1/chat/completions", "responses"), "https://llm.invalid/v1/responses")
        payload = {"status": "completed", "output": [{"type": "reasoning"}, {"type": "message", "content": [{"type": "output_text", "text": '{"summary":"原因","next_check":"检查","uncertainty":"待确认"}'}]}]}
        env = {"CI_NOTIFY_LLM_ENABLED": "true", "CI_NOTIFY_LLM_API_STYLE": "  responses\n", "CI_NOTIFY_LLM_ENDPOINT": "https://llm.invalid/v1", "CI_NOTIFY_LLM_MODEL": "  test-model \r\n", "CI_NOTIFY_LLM_API_KEY": " dummy-key\n"}
        with mock.patch.dict("os.environ", env), mock.patch("urllib.request.build_opener") as opener:
            opener.return_value.open.return_value.__enter__.return_value.read.return_value = json.dumps(payload).encode()
            result, _ = m["llm_triage"]({"cause": "synthetic"}, [], "")
            request = opener.return_value.open.call_args.args[0]
        body = json.loads(request.data)
        headers = {k.lower(): v for k, v in request.header_items()}
        self.assertEqual(request.full_url, "https://llm.invalid/v1/responses")
        self.assertEqual(headers["user-agent"], "nipcat-ci-notify-preview")
        self.assertEqual(headers["accept"], "application/json")
        self.assertEqual(headers["authorization"], "Bearer dummy-key")
        self.assertEqual(body["model"], "test-model")
        self.assertEqual(body["max_output_tokens"], 1200)
        self.assertFalse(body["store"])
        self.assertIn("input", body)
        self.assertNotIn("messages", body)
        self.assertNotIn("temperature", body)
        self.assertEqual(result["summary"], "原因")
        text_part = {"status": "completed", "output": [{"type": "message", "content": [{"type": "text", "text": "ok"}]}]}
        self.assertEqual(m["response_text"](text_part, "responses"), "ok")

    def test_llm_blank_style_defaults_to_chat_completions(self):
        payload = {"choices": [{"message": {"content": '{"summary":"s","next_check":"n","uncertainty":"u"}'}}]}
        env = {"CI_NOTIFY_LLM_ENABLED": "true", "CI_NOTIFY_LLM_API_STYLE": "  \n", "CI_NOTIFY_LLM_ENDPOINT": "https://llm.invalid/v1", "CI_NOTIFY_LLM_MODEL": "test", "CI_NOTIFY_LLM_API_KEY": "dummy"}
        with mock.patch.dict("os.environ", env), mock.patch("urllib.request.build_opener") as opener:
            opener.return_value.open.return_value.__enter__.return_value.read.return_value = json.dumps(payload).encode()
            result, _ = m["llm_triage"]({"cause": "synthetic"}, [], "")
            request = opener.return_value.open.call_args.args[0]
        self.assertEqual(request.full_url, "https://llm.invalid/v1/chat/completions")
        self.assertEqual(result["summary"], "s")

    def test_llm_malformed_json_and_http_exceptions_fall_back(self):
        env = {"CI_NOTIFY_LLM_ENABLED": "true", "CI_NOTIFY_LLM_ENDPOINT": "https://llm.invalid/v1", "CI_NOTIFY_LLM_MODEL": "test", "CI_NOTIFY_LLM_API_KEY": "dummy"}
        for bad_content in ([], None, "text", 123):
            payload = {"choices": [{"message": {"content": json.dumps(bad_content)}}]}
            with mock.patch.dict("os.environ", env), mock.patch("urllib.request.build_opener") as opener:
                opener.return_value.open.return_value.__enter__.return_value.read.return_value = json.dumps(payload).encode()
                answer, status = m["llm_triage"]({}, [], "")
            self.assertIsNone(answer, repr(bad_content))
            self.assertIn("调用失败", status)
        for exc in (http.client.BadStatusLine("bad"), http.client.IncompleteRead(b"")):
            with mock.patch.dict("os.environ", env), mock.patch("urllib.request.build_opener") as opener:
                opener.return_value.open.side_effect = exc
                answer, status = m["llm_triage"]({}, [], "")
            self.assertIsNone(answer, type(exc).__name__)
            self.assertIn("调用失败", status)

    def test_llm_http_forbidden_falls_back(self):
        import urllib.error
        env = {"CI_NOTIFY_LLM_ENABLED": "true", "CI_NOTIFY_LLM_ENDPOINT": "https://llm.invalid/v1", "CI_NOTIFY_LLM_MODEL": "test", "CI_NOTIFY_LLM_API_KEY": "dummy"}
        with mock.patch.dict("os.environ", env), mock.patch("urllib.request.build_opener") as opener:
            opener.return_value.open.side_effect = urllib.error.HTTPError("https://llm.invalid", 403, "Forbidden", None, None)
            answer, status = m["llm_triage"]({}, [], "")
        self.assertIsNone(answer)
        self.assertIn("HTTP 403", status)

    def test_llm_disabled(self):
        with mock.patch.dict("os.environ", {"CI_NOTIFY_LLM_ENABLED": "false"}):
            self.assertIsNone(m["llm_triage"]({}, [], "")[0])

    def test_llm_mock_and_code_fence(self):
        payload = {"choices": [{"message": {"content": '```json\n{"summary":"配置缺失","next_check":"检查配置","uncertainty":"仅推断"}\n```'}}]}
        env = {"CI_NOTIFY_LLM_ENABLED": "true", "CI_NOTIFY_LLM_ENDPOINT": "https://llm.invalid/v1/chat/completions", "CI_NOTIFY_LLM_MODEL": "test", "CI_NOTIFY_LLM_API_KEY": "dummy"}
        with mock.patch.dict("os.environ", env), mock.patch("urllib.request.build_opener") as opener:
            opener.return_value.open.return_value.__enter__.return_value.read.return_value = json.dumps(payload).encode()
            result, status = m["llm_triage"]({"cause": "未知"}, [("verify", ["test"])], "")
        self.assertEqual(result["summary"], "配置缺失")
        self.assertIn("已生成", status)

    def test_llm_invalid_config_and_non_global_ips(self):
        loopback = ".".join(["127", "0", "0", "1"])
        cgnat = ".".join(["100", "64", "0", "1"])
        priv = ".".join(["10", "0", "0", "1"])
        for endpoint in ("http://invalid", f"https://{loopback}/v1", f"https://{cgnat}/v1", f"https://{priv}/v1", "https://[::1]/v1"):
            with mock.patch.dict("os.environ", {"CI_NOTIFY_LLM_ENABLED": "true", "CI_NOTIFY_LLM_ENDPOINT": endpoint, "CI_NOTIFY_LLM_MODEL": "test", "CI_NOTIFY_LLM_API_KEY": "dummy"}):
                self.assertIsNone(m["llm_triage"]({}, [], "")[0], endpoint)

    def test_distinct_same_step_failures(self):
        args = dict(product="Orca", kind="verify", state="failed", repo="NipcatStudio/orca", failed=[("verify", ["Run unit tests"])])
        a = P(**args, log="FAIL: test_manifest_expected_sha\nAssertionError: revision mismatch")
        b = P(**args, log="FAIL: test_internal_index\nAssertionError: missing item")
        self.assertNotEqual(a.fingerprint, b.fingerprint)
        self.assertEqual(a.dedupe_scope, "incident")

    def test_distinct_job_identity(self):
        args = dict(product="Orca", kind="verify", state="failed", repo="NipcatStudio/orca", log="AssertionError: revision mismatch")
        a = P(**args, failed=[("verify-one", ["test"])])
        b = P(**args, failed=[("verify-two", ["test"])])
        self.assertNotEqual(a.fingerprint, b.fingerprint)

    def test_normalized_retry(self):
        args = dict(product="Orca", kind="verify", state="failed", repo="NipcatStudio/orca", failed=[("verify", ["test"])])
        a = P(**args, run_id="1", log="2026-12-30T02:42:00Z AssertionError: revision mismatch run_id=123 50ms")
        b = P(**args, run_id="2", log="2026-12-30T02:43:00Z AssertionError: revision mismatch run_id=456 20ms")
        self.assertEqual(a.fingerprint, b.fingerprint)

    def test_incident_policy_recurs_after_recovery(self):
        cand = P("Orca", "verify", "failed", repo="NipcatStudio/orca", failed=[("verify", ["test"])], log="AssertionError: revision mismatch")
        f = m["notification_eligible"]
        history = [{"episode_key": cand.episode_key, "status": "sent", "fingerprint": cand.fingerprint, "at": 10}]
        self.assertFalse(f(cand, history, 20))
        other = P("Orca", "verify", "failed", repo="NipcatStudio/orca", failed=[("verify", ["test"])], log="AssertionError: invalid records")
        self.assertTrue(f(other, history, 20))
        green = P("Orca", "verify", "complete", repo="NipcatStudio/orca")
        self.assertFalse(f(green, history, 25))
        history.append({"episode_key": green.episode_key, "status": "recovered", "at": 30})
        self.assertTrue(f(cand, history, 40))

    def test_unknown_temporary_suppression(self):
        cand = P("Orca", "verify", "failed", repo="NipcatStudio/orca", failed=[("verify", ["test"])], logs_unavailable=True)
        h = [{"episode_key": cand.episode_key, "status": "sent", "fingerprint": cand.fingerprint, "at": 10}]
        self.assertEqual(cand.dedupe_scope, "unknown-cooldown")
        self.assertFalse(m["notification_eligible"](cand, h, 30))
        self.assertTrue(m["notification_eligible"](cand, h, 1811))

    def test_release_retry_policy(self):
        orig = P("Orca", "release", "complete", tag="v1", repo="NipcatStudio/orca", release=([], []))
        backfill = P("Orca", "release", "complete", tag="v1", repo="NipcatStudio/orca", run_id="99", release=([], []))
        h = [{"episode_key": orig.episode_key, "status": "sent", "fingerprint": orig.fingerprint, "at": 10}]
        self.assertFalse(m["notification_eligible"](backfill, h, 1000000))

    def test_public_repo_allowlist(self):
        self.assertEqual(m["REPOS"], {"nipcatstudio/orca", "nipcatstudio/t3code"})
        with mock.patch.dict("os.environ", {"CI_NOTIFY_EXPECTED_REPOSITORY": "NipcatStudio/private-example", "GITHUB_REPOSITORY": "NipcatStudio/private-example"}):
            with self.assertRaises(ValueError):
                m["main"]()

    def test_main_uses_product_env_and_classifies_once(self):
        env = {
            "CI_NOTIFY_EXPECTED_REPOSITORY": "NipcatStudio/orca",
            "GITHUB_REPOSITORY": "NipcatStudio/orca",
            "CI_NOTIFY_PRODUCT": "Orca Nightly",
            "CI_NOTIFY_KIND": "release",
            "CI_NOTIFY_STATE": "failed",
            "CI_NOTIFY_TAG": "v1.0.0-nipcat.1",
            "CI_NOTIFY_SOURCE_RUN_ID": "123",
            "CI_NOTIFY_LLM_ENABLED": "false",
        }
        orig_classify = m["classify"]
        calls = []

        def spy_classify(*args, **kwargs):
            calls.append(1)
            return orig_classify(*args, **kwargs)

        out = io.StringIO()
        with (
            mock.patch.dict("os.environ", env, clear=True),
            mock.patch.dict(m["main"].__globals__, {
                "facts": lambda *_a: ([("build", ["compile"])], "##[error]No space left on device", False),
                "classify": spy_classify,
            }),
            mock.patch("sys.stdout", out),
        ):
            m["main"]()
        self.assertEqual(len(calls), 1)
        self.assertIn("Orca Nightly", out.getvalue())


if __name__ == "__main__":
    unittest.main()
