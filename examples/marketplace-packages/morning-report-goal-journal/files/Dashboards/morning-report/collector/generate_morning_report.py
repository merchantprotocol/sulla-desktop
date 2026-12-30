#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Deterministic Morning Report real-data collector for Sulla Desktop.

Collects live data from Sulla Postgres (`calendar_events`, `human_decisions`,
`decision_chat_cards`, `workflows`, `workflow_executions`) and Sulla Files
(`<files root>/Memory/MEMORY.md`, `<files root>/Projects/`), redacts secrets,
validates the frozen `schemaVersion: 1` contract, and writes
`<files root>/Dashboards/morning-report/data.json`.

Configuration (no personal values are hardcoded):
- `SULLA_FILES_ROOT`  Sulla Files root (default `/mnt/sulla-files`); every input and
                      output path is derived from it.
- Timezone            first valid of: journal.json `settings.timezone`, legacy
                      journal.json `timezone`, env `SULLA_TZ`, env `TZ`, the system's
                      local timezone, then `UTC`.
- Display name        journal.json `settings.displayName` (optional); used only to
                      recognise "needs <name>" in project status lines.
- `SULLA_CLI`         path to the `sulla` CLI used for read-only Postgres queries
                      (default `sulla`).

Degrades gracefully: when Postgres, `Memory/MEMORY.md` or `Projects/` are absent the
collector still writes a valid schemaVersion 1 data.json with empty sections plus
warnings, and exits 0.

Strictly stdlib-only, OOP, zero pip installs, executable under `python3 -I -B`.
Never accesses sealed crypto-wallet tables, paths, or data.
"""

from __future__ import annotations

import datetime as dt
import json
import math
import os
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path
from typing import Any, Mapping


class TimezoneNameValidator:
    """Checks IANA timezone names with stdlib zoneinfo when tzdata is available."""

    def __init__(self) -> None:
        self._name_re = re.compile(r"^[A-Za-z0-9_+\-]+(?:/[A-Za-z0-9_+\-]+)*$")
        self._tzdata_present: bool | None = None

    def is_valid(self, candidate: Any) -> bool:
        if not isinstance(candidate, str):
            return False
        name = candidate.strip()
        if not name or len(name) > 64 or not self._name_re.match(name):
            return False
        try:
            import zoneinfo
        except ImportError:
            return True
        try:
            zoneinfo.ZoneInfo(name)
            return True
        except zoneinfo.ZoneInfoNotFoundError:
            # Without any tzdata on this host Python can't check names at all; like a
            # missing zoneinfo module, keep the well-shaped name (Postgres has its own
            # tz database) instead of silently dropping the user's zone to UTC. With
            # tzdata present, an unknown name really is invalid.
            return not self._has_tzdata(zoneinfo)
        except Exception:
            return False

    def _has_tzdata(self, zoneinfo_module: Any) -> bool:
        if self._tzdata_present is None:
            try:
                self._tzdata_present = bool(zoneinfo_module.available_timezones())
            except Exception:
                self._tzdata_present = False
        return self._tzdata_present


class SystemTimezoneDetector:
    """Reads the host's local IANA timezone name from standard Linux/macOS locations."""

    def __init__(
        self,
        validator: TimezoneNameValidator,
        timezone_file: Path = Path("/etc/timezone"),
        localtime_link: Path = Path("/etc/localtime"),
    ) -> None:
        self._validator = validator
        self._timezone_file = timezone_file
        self._localtime_link = localtime_link

    def detect(self) -> str | None:
        try:
            if self._timezone_file.is_file():
                name = self._timezone_file.read_text(encoding="utf-8").strip()
                if self._validator.is_valid(name):
                    return name
        except OSError:
            pass
        try:
            if self._localtime_link.is_symlink():
                target = str(self._localtime_link.resolve())
                marker = "zoneinfo/"
                idx = target.find(marker)
                if idx != -1:
                    name = target[idx + len(marker):]
                    if self._validator.is_valid(name):
                        return name
        except OSError:
            pass
        return None


class MorningReportSettings:
    """Immutable resolved configuration for one collector run."""

    def __init__(
        self,
        files_root: Path,
        timezone_name: str,
        timezone_source: str,
        display_name: str,
        cli_path: str,
    ) -> None:
        self.files_root = files_root
        self.timezone_name = timezone_name
        self.timezone_source = timezone_source
        self.display_name = display_name
        self.cli_path = cli_path
        self.dashboard_dir = files_root / "Dashboards" / "morning-report"
        self.output_path = self.dashboard_dir / "data.json"
        self.journal_path = self.dashboard_dir / "journal.json"
        self.projects_root = files_root / "Projects"
        self.memory_index = files_root / "Memory" / "MEMORY.md"


class MorningReportConfigResolver:
    """Resolves settings from env vars and the Goal Journal's `settings` block."""

    DEFAULT_FILES_ROOT = "/mnt/sulla-files"

    def __init__(
        self,
        environ: Mapping[str, str],
        validator: TimezoneNameValidator,
        system_detector: SystemTimezoneDetector,
    ) -> None:
        self._env = environ
        self._validator = validator
        self._system = system_detector

    def resolve(self) -> MorningReportSettings:
        files_root = Path((self._env.get("SULLA_FILES_ROOT") or "").strip() or self.DEFAULT_FILES_ROOT)
        journal = self._read_journal(files_root / "Dashboards" / "morning-report" / "journal.json")
        settings = journal.get("settings") if isinstance(journal.get("settings"), dict) else {}
        tz_name, tz_source = self._resolve_timezone(settings, journal)
        display_name = settings.get("displayName") if isinstance(settings.get("displayName"), str) else ""
        cli_path = (self._env.get("SULLA_CLI") or "").strip() or "sulla"
        return MorningReportSettings(
            files_root=files_root,
            timezone_name=tz_name,
            timezone_source=tz_source,
            display_name=display_name.strip()[:60],
            cli_path=cli_path,
        )

    def _read_journal(self, path: Path) -> dict[str, Any]:
        try:
            parsed = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return parsed if isinstance(parsed, dict) else {}

    def _resolve_timezone(self, settings: dict[str, Any], journal: dict[str, Any]) -> tuple[str, str]:
        candidates = [
            (settings.get("timezone"), "journal.settings.timezone"),
            (journal.get("timezone"), "journal.timezone"),
            (self._env.get("SULLA_TZ"), "env.SULLA_TZ"),
            (self._env.get("TZ"), "env.TZ"),
        ]
        for value, source in candidates:
            if self._validator.is_valid(value):
                return str(value).strip(), source
        detected = self._system.detect()
        if detected:
            return detected, "system"
        return "UTC", "default"


class TimestampFormatter:
    """Parses heterogeneous Postgres/epoch timestamps into canonical ISO-8601 UTC."""

    def now_utc_iso(self) -> str:
        return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def parse_datetime(self, value: Any) -> dt.datetime | None:
        if value is None:
            return None
        if isinstance(value, dt.datetime):
            return value if value.tzinfo is not None else value.replace(tzinfo=dt.timezone.utc)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return self._from_epoch(float(value))
        if isinstance(value, str):
            raw = value.strip()
            if not raw:
                return None
            if re.fullmatch(r"\d+(?:\.\d+)?", raw):
                return self._from_epoch(float(raw))
            normalized = raw
            if normalized.endswith("Z"):
                normalized = normalized[:-1] + "+00:00"
            elif re.search(r"[+-]\d{2}$", normalized):
                normalized = normalized + ":00"
            try:
                parsed = dt.datetime.fromisoformat(normalized)
            except ValueError:
                return None
            return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=dt.timezone.utc)
        return None

    def to_utc_iso(self, value: Any) -> str | None:
        parsed = self.parse_datetime(value)
        if parsed is None:
            return None
        return parsed.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def duration_ms(self, started: Any, completed: Any) -> int | None:
        start_dt = self.parse_datetime(started)
        end_dt = self.parse_datetime(completed)
        if start_dt is None or end_dt is None:
            return None
        delta_ms = int(round((end_dt - start_dt).total_seconds() * 1000.0))
        return max(0, delta_ms)

    def _from_epoch(self, numeric: float) -> dt.datetime | None:
        if not math.isfinite(numeric):
            return None
        seconds = numeric / 1000.0 if numeric > 1e11 else numeric
        try:
            return dt.datetime.fromtimestamp(seconds, tz=dt.timezone.utc)
        except (OSError, OverflowError, ValueError):
            return None


class PostgresCliClient:
    """Executes read-only SQL queries via `sulla pg/queryall` with strict argv execution."""

    def __init__(self, cli_path: str = "sulla", timeout_seconds: int = 30) -> None:
        self._cli_path = cli_path
        self._timeout_seconds = timeout_seconds

    def query_all(self, sql: str) -> list[dict[str, Any]]:
        payload = json.dumps({"sql": sql})
        try:
            proc = subprocess.run(
                [self._cli_path, "pg/queryall", "-"],
                input=payload,
                capture_output=True,
                text=True,
                timeout=self._timeout_seconds,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError(f"pg/queryall timed out after {self._timeout_seconds}s") from exc
        except OSError as exc:
            raise RuntimeError(f"Failed to invoke {self._cli_path}: {exc}") from exc

        if proc.returncode != 0:
            err_detail = (proc.stderr or proc.stdout or "").strip()[:300]
            raise RuntimeError(f"pg/queryall exited {proc.returncode}: {err_detail}")

        raw_stdout = (proc.stdout or "").strip()
        if not raw_stdout:
            raise RuntimeError("pg/queryall returned empty stdout")

        try:
            envelope = json.loads(raw_stdout)
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"pg/queryall returned non-JSON envelope: {raw_stdout[:200]}") from exc

        if not isinstance(envelope, dict) or envelope.get("success") is not True:
            err_msg = self._extract_error_message(envelope)
            raise RuntimeError(f"pg/queryall envelope failed: {err_msg}")

        inner = envelope.get("result")
        if isinstance(inner, str):
            stripped = inner.strip()
            if stripped.startswith("{") and stripped.endswith("}"):
                try:
                    parsed_inner = json.loads(stripped)
                    if isinstance(parsed_inner, dict):
                        inner = parsed_inner
                except json.JSONDecodeError:
                    pass

        if isinstance(inner, dict):
            if "success" in inner and inner.get("success") is not True:
                err_msg = self._extract_error_message(inner)
                raise RuntimeError(f"pg/queryall inner result failed: {err_msg}")
            if isinstance(inner.get("rows"), list):
                return [row for row in inner["rows"] if isinstance(row, dict)]
            result_text = inner.get("result")
        else:
            result_text = inner

        if isinstance(result_text, list):
            return [row for row in result_text if isinstance(row, dict)]
        if not isinstance(result_text, str):
            raise RuntimeError(f"Unexpected pg/queryall result payload type: {type(result_text).__name__}")

        return self._parse_queryall_text(result_text)

    def _parse_queryall_text(self, text: str) -> list[dict[str, Any]]:
        rows_marker = "Rows:"
        start_idx = text.find(rows_marker)
        header = text[:start_idx] if start_idx != -1 else text
        if re.search(r"(?m)^Rows Returned:\s*0\b", header):
            return []

        if start_idx == -1:
            raise RuntimeError(f"Missing 'Rows:' marker in pg/queryall output: {text[:200]}")

        after_rows = text[start_idx + len(rows_marker) :]
        end_marker = "Query Executed Successfully"
        end_idx = after_rows.rfind(end_marker)
        json_segment = after_rows[:end_idx].strip() if end_idx != -1 else after_rows.strip()

        if not json_segment:
            return []

        try:
            parsed = json.loads(json_segment)
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"Failed to parse Rows JSON from pg/queryall: {json_segment[:200]}") from exc

        if not isinstance(parsed, list):
            raise RuntimeError(f"Expected Rows list from pg/queryall, got {type(parsed).__name__}")

        return [row for row in parsed if isinstance(row, dict)]

    def _extract_error_message(self, payload: Any) -> str:
        if not isinstance(payload, dict):
            return str(payload)[:240]
        err = payload.get("error")
        if isinstance(err, dict):
            return str(err.get("message") or err.get("code") or err)[:240]
        if err is not None:
            return str(err)[:240]
        return str(payload.get("message") or payload.get("result") or "unknown error")[:240]


class SecretRedactor:
    """Scrubs tokens, API keys, private keys, and credentialed URLs from strings."""

    def __init__(self) -> None:
        self._pem_block_re = re.compile(
            r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)"
        )
        self._jwt_re = re.compile(r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b")
        self._bearer_re = re.compile(
            r"\b(Bearer)\s+(?:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?|"
            r"[A-Za-z0-9._~+/=-]{20,}|"
            r"(?=[A-Za-z0-9._~+/=-]*[0-9_-])[A-Za-z0-9._~+/=-]{12,})"
        )
        self._api_key_re = re.compile(
            r"\b(?:"
            r"sk-(?:ant|proj|live|test)-[A-Za-z0-9_-]{10,}|"
            r"sk-[A-Za-z0-9_-]{16,}|"
            r"gh[pous]_[A-Za-z0-9_]{16,}|"
            r"github_pat_[A-Za-z0-9_]{16,}|"
            r"xox[bpars]-[A-Za-z0-9-]{10,}|"
            r"xapp-[A-Za-z0-9-]{10,}|"
            r"whsec_[A-Za-z0-9_-]{12,}|"
            r"AKIA[0-9A-Z]{16}|"
            r"AIza[0-9A-Za-z_-]{20,}"
            r")\b"
        )
        self._cred_url_re = re.compile(r"((?:https?|postgres(?:ql)?|rediss?)://)([^\s:@/]+):([^\s@/]+)@")
        self._kv_secret_re = re.compile(
            r"(?i)\b(password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token)"
            r"\s*([:=])\s*(['\"]?)([^\s'\",;}{]{6,})\3"
        )

    def redact_text(self, text: str) -> str:
        if not text:
            return text
        cleaned = self._pem_block_re.sub("[REDACTED]", text)
        cleaned = self._jwt_re.sub("[REDACTED]", cleaned)
        cleaned = self._bearer_re.sub(r"\1 [REDACTED]", cleaned)
        cleaned = self._api_key_re.sub("[REDACTED]", cleaned)
        cleaned = self._cred_url_re.sub(r"\1[REDACTED]:[REDACTED]@", cleaned)
        cleaned = self._kv_secret_re.sub(r"\1\2\3[REDACTED]\3", cleaned)
        return cleaned

    def redact_value(self, value: Any) -> Any:
        if isinstance(value, str):
            return self.redact_text(value)
        if isinstance(value, list):
            return [self.redact_value(item) for item in value]
        if isinstance(value, dict):
            return {key: self.redact_value(val) for key, val in value.items()}
        return value


class MarkdownStripper:
    """Deterministically strips common inline Markdown formatting while preserving identifiers and math."""

    def __init__(self, max_passes: int = 3) -> None:
        self._max_passes = max_passes
        self._link_re = re.compile(r"\[([^\[\]]+)\]\(([^()\s]+)\)")
        self._code_re = re.compile(r"`([^`]+)`")
        self._bold_star_re = re.compile(r"\*\*([^*\n]+?)\*\*")
        self._bold_under_re = re.compile(r"(?<!\w)__([^_\n]+?)__(?!\w)")
        self._italic_star_re = re.compile(r"(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)")

    def strip_inline(self, text: str) -> str:
        if not text:
            return text
        current = text
        for _ in range(self._max_passes):
            updated = self._link_re.sub(r"\1", current)
            updated = self._code_re.sub(r"\1", updated)
            updated = self._bold_star_re.sub(r"\1", updated)
            updated = self._bold_under_re.sub(r"\1", updated)
            updated = self._italic_star_re.sub(r"\1", updated)
            if updated == current:
                break
            current = updated
        return current


class CalendarCollector:
    """Collects non-cancelled calendar events around today in the configured timezone.

    The fetched window is widened by WINDOW_PAD_HOURS on both sides of the
    configured zone's day (14h covers every UTC offset), so a run that resolved a different zone than the
    viewer (e.g. UTC in the VM) still includes the viewer's whole local day.
    The dashboard filters the events down to its own local day.
    """

    WINDOW_PAD_HOURS = 14

    def __init__(
        self,
        pg_client: PostgresCliClient,
        tz_name: str = "UTC",
        timestamp_formatter: TimestampFormatter | None = None,
        markdown_stripper: MarkdownStripper | None = None,
    ) -> None:
        self._pg_client = pg_client
        self._tz_name = tz_name
        self._ts = timestamp_formatter or TimestampFormatter()
        self._md = markdown_stripper or MarkdownStripper()

    def collect(self) -> list[dict[str, Any]]:
        tz_sql = self._tz_name.replace("'", "''")
        pad = int(self.WINDOW_PAD_HOURS)
        day_start = f"(date_trunc('day', now() AT TIME ZONE '{tz_sql}') AT TIME ZONE '{tz_sql}')"
        window_start = f"({day_start} - interval '{pad} hours')"
        window_end = f"({day_start} + interval '1 day' + interval '{pad} hours')"
        sql = (
            "SELECT id, title, start_time, end_time, all_day, location, people, description "
            "FROM calendar_events "
            f"WHERE start_time < {window_end} "
            f"  AND (end_time > {window_start} "
            f"       OR start_time >= {window_start}) "
            "  AND COALESCE(status, 'confirmed') != 'cancelled' "
            "ORDER BY COALESCE(all_day, false) DESC, start_time ASC, id ASC"
        )
        rows = self._pg_client.query_all(sql)
        items: list[dict[str, Any]] = []
        seen_ids: set[str] = set()

        for row in rows:
            event_id = str(row.get("id") or "").strip()
            if not event_id or event_id in seen_ids:
                continue
            start_iso = self._ts.to_utc_iso(row.get("start_time"))
            end_iso = self._ts.to_utc_iso(row.get("end_time"))
            if not start_iso or not end_iso:
                continue
            seen_ids.add(event_id)
            title = self._clean_inline(str(row.get("title") or "Untitled event"), 180)
            items.append(
                {
                    "id": event_id,
                    "title": title,
                    "startAt": start_iso,
                    "endAt": end_iso,
                    "allDay": bool(row.get("all_day") or False),
                    "location": self._clean_inline(str(row.get("location") or ""), 160),
                    "attendees": self._format_people(row.get("people")),
                    "notes": self._clean_notes(row.get("description")),
                }
            )
        return items

    def _format_people(self, people: Any) -> str:
        if people is None:
            return ""
        if isinstance(people, str):
            stripped = people.strip()
            if stripped.startswith(("[", "{")):
                try:
                    people = json.loads(stripped)
                except json.JSONDecodeError:
                    return self._clean_inline(stripped, 200)
            else:
                return self._clean_inline(stripped, 200)

        names: list[str] = []
        if isinstance(people, list):
            for entry in people:
                label = self._extract_person_label(entry)
                if label and label not in names:
                    names.append(label)
        elif isinstance(people, dict):
            label = self._extract_person_label(people)
            if label:
                names.append(label)
        return self._clean_inline(", ".join(names), 200)

    def _extract_person_label(self, entry: Any) -> str:
        if isinstance(entry, str):
            return entry.strip()
        if isinstance(entry, dict):
            for key in ("displayName", "name", "email", "address"):
                val = entry.get(key)
                if isinstance(val, str) and val.strip():
                    return val.strip()
        return ""

    def _clean_notes(self, raw: Any) -> str:
        if not isinstance(raw, str) or not raw.strip():
            return ""
        stripped = re.sub(r"<[^>]+>", " ", raw)
        return self._clean_inline(stripped, 240)

    def _clean_inline(self, text: str, max_len: int) -> str:
        stripped = self._md.strip_inline(text)
        collapsed = re.sub(r"\s+", " ", stripped).strip()
        if len(collapsed) <= max_len:
            return collapsed
        return collapsed[: max_len - 1].rstrip() + "…"


class DecisionsCollector:
    """Collects active pending human decisions with kind-specific TTL & recency rules."""

    def __init__(
        self,
        pg_client: PostgresCliClient,
        max_items: int = 25,
        timestamp_formatter: TimestampFormatter | None = None,
        markdown_stripper: MarkdownStripper | None = None,
    ) -> None:
        self._pg_client = pg_client
        self._max_items = max_items
        self._ts = timestamp_formatter or TimestampFormatter()
        self._md = markdown_stripper or MarkdownStripper()

    def collect(self) -> list[dict[str, Any]]:
        return self.collect_with_summary()[0]

    def collect_with_summary(self) -> tuple[list[dict[str, Any]], dict[str, int]]:
        where_sql = self._pending_where_sql()
        sql = f"""
        SELECT
          hd.id,
          hd.updated_at,
          hd.record,
          dcc.thread_id AS card_thread_id,
          dcc.kind AS card_kind,
          COUNT(*) OVER ()::int AS _total_count,
          SUM(CASE WHEN COALESCE(hd.record->>'kind', '') = 'approval' THEN 1 ELSE 0 END) OVER ()::int AS _approvals_count,
          SUM(CASE WHEN COALESCE(hd.record->>'kind', '') != 'approval' THEN 1 ELSE 0 END) OVER ()::int AS _questions_count
        FROM human_decisions hd
        LEFT JOIN LATERAL (
          SELECT thread_id, kind
          FROM decision_chat_cards
          WHERE decision_id = hd.id
          ORDER BY created_at DESC
          LIMIT 1
        ) dcc ON true
        WHERE {where_sql}
        ORDER BY
          CASE WHEN COALESCE(hd.record->>'kind', '') = 'approval' THEN 0 ELSE 1 END ASC,
          hd.updated_at DESC,
          hd.id ASC
        LIMIT {int(self._max_items)}
        """
        rows = self._pg_client.query_all(sql)
        if not rows:
            return [], {
                "totalCount": 0,
                "approvalsCount": 0,
                "questionsCount": 0,
                "showingCount": 0,
            }

        items: list[dict[str, Any]] = []
        seen_ids: set[str] = set()

        for row in rows:
            decision_id = str(row.get("id") or "").strip()
            if not decision_id or decision_id in seen_ids:
                continue
            record = row.get("record")
            if isinstance(record, str):
                try:
                    record = json.loads(record)
                except json.JSONDecodeError:
                    record = {}
            if not isinstance(record, dict):
                record = {}

            raw_kind = str(record.get("kind") or "").strip().lower()
            kind = "approval" if raw_kind == "approval" else "question"

            updated_iso = self._ts.to_utc_iso(row.get("updated_at")) or self._ts.now_utc_iso()
            created_iso = self._ts.to_utc_iso(record.get("createdAt")) or updated_iso

            title = self._extract_title(record, kind)
            summary = self._extract_summary(record, kind, title)
            kind_label = self._resolve_kind_label(record, kind, title, summary)
            agent = self._resolve_agent(record)

            seen_ids.add(decision_id)
            items.append(
                {
                    "id": decision_id,
                    "kind": kind,
                    "kindLabel": kind_label,
                    "agent": agent,
                    "createdAt": created_iso,
                    "updatedAt": updated_iso,
                    "title": title,
                    "summary": summary,
                }
            )

        first_row = rows[0]
        approvals_fallback = sum(1 for item in items if item["kind"] == "approval")
        questions_fallback = sum(1 for item in items if item["kind"] != "approval")
        total_count = self._safe_non_negative_int(first_row.get("_total_count"), len(items))
        approvals_count = self._safe_non_negative_int(
            first_row.get("_approvals_count"), approvals_fallback
        )
        questions_count = self._safe_non_negative_int(
            first_row.get("_questions_count"), questions_fallback
        )
        summary_counts = {
            "totalCount": max(total_count, len(items)),
            "approvalsCount": approvals_count,
            "questionsCount": questions_count,
            "showingCount": len(items),
        }
        return items, summary_counts

    def _pending_where_sql(self) -> str:
        return """
        hd.status = 'pending'
          AND COALESCE(hd.record->>'attention', 'active') = 'active'
          AND (
            (
              COALESCE(hd.record->>'kind', '') = 'approval'
              AND (
                (hd.record->>'expiresAt') IS NULL
                OR (hd.record->>'expiresAt') !~ '^[0-9]+$'
                OR (hd.record->>'expiresAt')::bigint > (EXTRACT(EPOCH FROM now()) * 1000)::bigint
              )
            )
            OR (
              COALESCE(hd.record->>'kind', '') = 'question'
              AND hd.updated_at > now() - interval '72 hours'
              AND NOT (
                (
                  COALESCE(
                    hd.record->>'title',
                    hd.record->'questions'->0->>'header',
                    hd.record->>'question',
                    ''
                  ) ILIKE '%quota wait%'
                  OR COALESCE(hd.record->'questions'->0->>'header', '') ILIKE 'Quota wait'
                )
                AND hd.updated_at < now() - interval '2 hours'
              )
            )
          )
        """.strip()

    def _safe_non_negative_int(self, value: Any, fallback: int) -> int:
        if isinstance(value, bool):
            return fallback
        if isinstance(value, int):
            return max(0, value)
        if isinstance(value, float):
            if math.isfinite(value) and value.is_integer():
                return max(0, int(value))
            return fallback
        if isinstance(value, str):
            stripped = value.strip()
            if re.fullmatch(r"[0-9]+", stripped):
                return int(stripped)
            return fallback
        return fallback

    def _resolve_agent(self, record: dict[str, Any]) -> str:
        requested_by = record.get("requestedBy")
        if isinstance(requested_by, dict):
            agent_id = requested_by.get("agentId")
            if isinstance(agent_id, str) and agent_id.strip():
                return agent_id.strip()
        channel = record.get("channel")
        if isinstance(channel, str) and channel.strip():
            return channel.strip()
        return "sulla"

    def _first_question(self, record: dict[str, Any]) -> dict[str, Any]:
        questions = record.get("questions")
        if isinstance(questions, list) and questions and isinstance(questions[0], dict):
            return questions[0]
        return {}

    def _extract_title(self, record: dict[str, Any], kind: str) -> str:
        q0 = self._first_question(record)
        candidates = [
            record.get("title"),
            q0.get("question") if kind == "question" else None,
            q0.get("header") if kind == "question" else None,
            record.get("question"),
            record.get("toolName"),
        ]
        for candidate in candidates:
            if isinstance(candidate, str) and candidate.strip():
                return self._clean_inline(candidate, 180)
        return "Pending approval" if kind == "approval" else "Pending question"

    def _extract_summary(self, record: dict[str, Any], kind: str, title: str) -> str:
        payload = record.get("payload") if isinstance(record.get("payload"), dict) else {}
        presentation = (
            record.get("approvalPresentation")
            if isinstance(record.get("approvalPresentation"), dict)
            else {}
        )
        q0 = self._first_question(record)

        if kind == "approval":
            for candidate in (
                payload.get("reason"),
                presentation.get("reason"),
                record.get("summary"),
                payload.get("path"),
                record.get("description"),
            ):
                if isinstance(candidate, str) and candidate.strip():
                    cleaned = self._clean_inline(candidate, 240)
                    if cleaned.lower() != title.lower():
                        return cleaned
            return ""

        q_text = q0.get("question") if isinstance(q0.get("question"), str) else ""
        if q_text.strip():
            cleaned_q = self._clean_inline(q_text, 240)
            if cleaned_q.lower() != title.lower() and not title.lower().startswith(cleaned_q[:80].lower()):
                return cleaned_q

        header = self._clean_inline(str(q0.get("header") or ""), 60)
        command = self._clean_inline(str(q0.get("command") or ""), 160)
        if command:
            prefix = f"{header} · " if header and header.lower() not in title.lower() else ""
            return self._clean_inline(f"{prefix}Run: {command}", 240)

        options = q0.get("options")
        if isinstance(options, list) and len(options) > 1:
            labels = [
                self._clean_inline(str(opt.get("label") or ""), 50)
                for opt in options
                if isinstance(opt, dict) and str(opt.get("label") or "").strip()
            ]
            if labels:
                return self._clean_inline("Options: " + " · ".join(labels[:4]), 240)

        if header and header.lower() not in title.lower():
            return header
        return ""

    def _resolve_kind_label(
        self, record: dict[str, Any], kind: str, title: str, summary: str
    ) -> str:
        if kind == "approval":
            tool_name = str(record.get("toolName") or "")
            action = str(record.get("action") or "")
            presentation = (
                record.get("approvalPresentation")
                if isinstance(record.get("approvalPresentation"), dict)
                else {}
            )
            origin = (
                presentation.get("origin")
                if isinstance(presentation.get("origin"), dict)
                else {}
            )
            origin_kind = str(origin.get("kind") or "")
            haystack = " ".join((tool_name, action, origin_kind, title, summary)).lower()
            return "Publish" if "publish" in haystack else "Approval"

        q0 = self._first_question(record)
        task_flag = q0.get("task")
        is_task = task_flag is True or (isinstance(task_flag, str) and task_flag.strip().lower() == "true")
        return "Task" if is_task else "Question"

    def _clean_inline(self, text: str, max_len: int) -> str:
        stripped = self._md.strip_inline(text)
        collapsed = re.sub(r"\s+", " ", stripped).strip()
        if len(collapsed) <= max_len:
            return collapsed
        return collapsed[: max_len - 1].rstrip() + "…"


class ProjectsCollector:
    """Collects active projects for the report.

    Primary source: the project lines in `<files root>/Memory/MEMORY.md`
    (`- [Name](path) — status summary`), with each linked PROGRESS.md /
    PROJECT.md (and any sibling TASKS.md) read for status. Fallback: any
    `<files root>/Projects/*/TASKS.md` still around, deduped by slug.
    """

    def __init__(
        self,
        projects_root: Path = Path(MorningReportConfigResolver.DEFAULT_FILES_ROOT) / "Projects",
        memory_index: Path | None = Path(MorningReportConfigResolver.DEFAULT_FILES_ROOT) / "Memory" / "MEMORY.md",
        max_projects: int = 8,
        max_tasks_per_project: int = 5,
        markdown_stripper: MarkdownStripper | None = None,
        owner_name: str = "",
    ) -> None:
        self._projects_root = projects_root
        self._memory_index = memory_index
        owner_alternatives = ["me", "you", "the user", "(?:the )?owner", "(?:the )?human"]
        if owner_name.strip():
            owner_alternatives.append(re.escape(owner_name.strip()))
        self._index_line_re = re.compile(r"^\s*[-*]\s+\[([^\]]+)\]\(([^)\s]+)\)\s*[—–-]+\s*(.+?)\s*$")
        self._index_skip_names = {"goals.md", "memory.md"}
        self._index_closed_re = re.compile(
            r"(?i)^[\s*_`~]*(done|completed?|delivered and closed|retired|archived|cancell?ed|shipped and closed)\b"
        )
        self._index_blocked_re = re.compile(
            r"(?i)\b(blocked|awaiting|waiting (?:on|for)|needs (?:" + "|".join(owner_alternatives) + r")|held)\b"
        )
        self._index_review_re = re.compile(r"(?i)\b(in review|awaiting review|under review|review pending)\b")
        self._index_doing_re = re.compile(
            r"(?i)\b(building|launched|running|active|in progress|escalating|resumed|queued)\b|agent-job-\d"
        )
        self._max_projects = max_projects
        self._max_tasks_per_project = max_tasks_per_project
        self._md = markdown_stripper or MarkdownStripper()
        self._checklist_re = re.compile(r"^- \[([ xX])\]\s+(.+)$")
        self._comment_re = re.compile(r"<!--.*?-->")
        self._status_line_re = re.compile(
            r"(?i)(?:^|[\s·*•-])\**\bstatus\b(?:\s*\([^)]*\))?\**\s*[:—-]\s*\**\s*([A-Za-z_ -]{2,32})"
        )
        self._owner_re = re.compile(r"(@[A-Za-z0-9_.-]+)")
        self._closed_project_statuses = {
            "archived",
            "completed",
            "complete",
            "done",
            "cancelled",
            "canceled",
            "retired",
        }
        self._status_aliases = {
            "doing": "doing",
            "in_progress": "doing",
            "in progress": "doing",
            "building": "doing",
            "working": "doing",
            "active": "doing",
            "review": "review",
            "in_review": "review",
            "in review": "review",
            "blocked": "blocked",
            "todo": "todo",
            "to do": "todo",
            "open": "todo",
            "ready": "todo",
            "backlog": "backlog",
            "done": "done",
            "completed": "done",
            "cancelled": "cancelled",
            "canceled": "cancelled",
            "descoped": "cancelled",
        }
        self._priority_aliases = {
            "critical": "critical",
            "p0": "critical",
            "high": "high",
            "p1": "high",
            "medium": "medium",
            "med": "medium",
            "p2": "medium",
            "low": "low",
            "p3": "low",
        }
        self._status_rank = {
            "blocked": 0,
            "doing": 1,
            "review": 2,
            "todo": 3,
            "backlog": 4,
        }
        self._priority_rank = {
            "critical": 0,
            "high": 1,
            "medium": 2,
            "low": 3,
            "": 4,
        }

    def collect(self) -> list[dict[str, Any]]:
        return self.collect_with_summary()[0]

    def collect_with_summary(self) -> tuple[list[dict[str, Any]], dict[str, int]]:
        candidates: list[tuple[tuple[int, int, int, float, str], dict[str, Any]]] = []
        seen_slugs: set[str] = set()

        for sort_key, project_obj, alias_slugs in self._collect_memory_index():
            candidates.append((sort_key, project_obj))
            seen_slugs.add(project_obj["slug"])
            seen_slugs.update(alias_slugs)

        project_dirs = (
            sorted(self._projects_root.iterdir(), key=lambda p: p.name)
            if self._projects_root.is_dir()
            else []
        )
        for entry in project_dirs:
            if not entry.is_dir():
                continue
            slug = entry.name
            if slug.startswith((".", "_")) or slug == "files-system-test":
                continue
            if slug in seen_slugs:
                continue

            project_md = entry / "PROJECT.md"
            tasks_md = entry / "TASKS.md"

            display_name, is_closed = self._read_project_meta(project_md, slug)
            if is_closed or not tasks_md.is_file():
                continue

            parsed = self._parse_tasks_file(tasks_md)
            if parsed is None:
                continue

            done_count, total_count, open_tasks = parsed
            open_count = len(open_tasks)
            if open_count == 0:
                continue

            try:
                tasks_mtime = tasks_md.stat().st_mtime
            except OSError:
                tasks_mtime = 0.0

            sort_key, project_obj = self._build_project(
                slug, display_name, done_count, total_count, open_tasks, tasks_mtime
            )
            candidates.append((sort_key, project_obj))

        candidates.sort(key=lambda pair: (-pair[0][0], -pair[0][1], -pair[0][2], -pair[0][3], pair[0][4]))
        displayed = [obj for _, obj in candidates[: self._max_projects]]
        projects_summary = {
            "totalActiveCount": len(candidates),
            "showingCount": len(displayed),
            "totalOpenTasks": sum(obj["openCount"] for _, obj in candidates),
            "totalBlockedTasks": sum(obj["blockedCount"] for _, obj in candidates),
            "totalReviewTasks": sum(obj["reviewCount"] for _, obj in candidates),
            "displayedOpenTasks": sum(obj["openCount"] for obj in displayed),
            "displayedBlockedTasks": sum(obj["blockedCount"] for obj in displayed),
            "displayedReviewTasks": sum(obj["reviewCount"] for obj in displayed),
        }
        return displayed, projects_summary


    def _build_project(
        self,
        slug: str,
        display_name: str,
        done_count: int,
        total_count: int,
        open_tasks: list[dict[str, Any]],
        mtime: float,
    ) -> tuple[tuple[int, int, int, float, str], dict[str, Any]]:
        blocked_count = sum(1 for task in open_tasks if task["status"] == "blocked")
        review_count = sum(1 for task in open_tasks if task["status"] == "review")

        has_warning = any(
            task["status"] == "blocked" or task["priority"] == "critical"
            for task in open_tasks
        )
        has_doing_or_review = 1 if any(
            task["status"] in ("doing", "review") for task in open_tasks
        ) else 0

        sorted_open = sorted(
            open_tasks,
            key=lambda item: (
                self._status_rank.get(item["status"], 9),
                self._priority_rank.get(item["priority"], 9),
                item["_order"],
            ),
        )
        trimmed_open = [
            {
                "title": item["title"],
                "status": item["status"],
                "priority": item["priority"],
                "owner": item["owner"],
            }
            for item in sorted_open[: self._max_tasks_per_project]
        ]
        open_count = len(open_tasks)

        project_obj = {
            "slug": slug,
            "name": display_name,
            "done": done_count,
            "total": total_count,
            "openCount": open_count,
            "blockedCount": blocked_count,
            "reviewCount": review_count,
            "status": "warning" if has_warning else "healthy",
            "openTasks": trimmed_open,
        }
        sort_key = (1 if has_warning else 0, has_doing_or_review, open_count, mtime, slug)
        return sort_key, project_obj

    def _collect_memory_index(
        self,
    ) -> list[tuple[tuple[int, int, int, float, str], dict[str, Any], set[str]]]:
        index = self._memory_index
        if index is None or not index.is_file():
            return []
        try:
            text = index.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return []

        results: list[tuple[tuple[int, int, int, float, str], dict[str, Any], set[str]]] = []
        used_slugs: set[str] = set()
        for line in text.splitlines():
            match = self._index_line_re.match(line)
            if not match:
                continue
            raw_name, raw_link, raw_summary = match.groups()
            link = urllib.parse.unquote(raw_link.split("#", 1)[0])
            if not link or "://" in link:
                continue
            base = link.rsplit("/", 1)[-1].lower()
            if base.startswith("rule-") or base in self._index_skip_names:
                continue

            target = (index.parent / link).resolve()
            name = self._clean_inline(raw_name, 120)
            summary = self._comment_re.sub("", raw_summary).strip()
            if not name or self._index_closed_re.match(summary):
                continue

            if target.is_file() and target.name == "PROJECT.md":
                _, is_closed = self._read_project_meta(target, name)
                if is_closed:
                    continue

            slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "project"
            base_slug, n = slug, 2
            while slug in used_slugs:
                slug = f"{base_slug}-{n}"
                n += 1
            used_slugs.add(slug)
            aliases = (
                {target.parent.name}
                if target.parent != index.parent and target.name in ("PROJECT.md", "PROGRESS.md", "TASKS.md")
                else set()
            )

            mtime = 0.0
            for candidate in (target, index):
                try:
                    mtime = candidate.stat().st_mtime
                    break
                except OSError:
                    continue

            done_count, total_count, open_tasks = 0, 0, []
            tasks_md = target.parent / "TASKS.md"
            if target.parent != index.parent and tasks_md.is_file():
                parsed = self._parse_tasks_file(tasks_md)
                if parsed is not None:
                    done_count, total_count, open_tasks = parsed
                    try:
                        mtime = max(mtime, tasks_md.stat().st_mtime)
                    except OSError:
                        pass

            if not open_tasks:
                open_tasks = [
                    {
                        "title": self._clean_inline(summary, 180) or "Status not recorded",
                        "status": self._index_status(summary),
                        "priority": "",
                        "owner": "",
                        "_order": 0,
                    }
                ]

            sort_key, project_obj = self._build_project(
                slug, name, done_count, total_count, open_tasks, mtime
            )
            results.append((sort_key, project_obj, aliases))
        return results

    def _index_status(self, summary: str) -> str:
        if self._index_blocked_re.search(summary):
            return "blocked"
        if self._index_review_re.search(summary):
            return "review"
        if self._index_doing_re.search(summary):
            return "doing"
        return "todo"

    def _empty_summary(self) -> dict[str, int]:
        return {
            "totalActiveCount": 0,
            "showingCount": 0,
            "totalOpenTasks": 0,
            "totalBlockedTasks": 0,
            "totalReviewTasks": 0,
            "displayedOpenTasks": 0,
            "displayedBlockedTasks": 0,
            "displayedReviewTasks": 0,
        }

    def _read_project_meta(self, project_md: Path, slug: str) -> tuple[str, bool]:
        fallback_name = " ".join(part.capitalize() for part in re.split(r"[-_]+", slug) if part)
        if not project_md.is_file():
            return fallback_name, False

        try:
            text = project_md.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return fallback_name, False

        heading = ""
        is_closed = False
        lines = text.splitlines()

        for line in lines[:35]:
            stripped = line.strip()
            if not heading and stripped.startswith("# "):
                heading = self._clean_inline(stripped[2:], 120)
                if heading.lower().startswith(("retired", "archived")):
                    is_closed = True
            match = self._status_line_re.search(stripped)
            if match:
                raw_status = match.group(1).strip().lower()
                first_token = re.split(r"[\s·,;.(/]+", raw_status)[0]
                if first_token in self._closed_project_statuses:
                    is_closed = True

        return (heading or fallback_name), is_closed

    def _parse_tasks_file(
        self, tasks_md: Path
    ) -> tuple[int, int, list[dict[str, Any]]] | None:
        try:
            text = tasks_md.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return None

        done_count = 0
        total_count = 0
        open_tasks: list[dict[str, Any]] = []

        for line_idx, line in enumerate(text.splitlines()):
            match = self._checklist_re.match(line)
            if not match:
                continue

            is_checked = match.group(1).lower() == "x"
            body = self._comment_re.sub("", match.group(2)).strip()
            if not body:
                continue

            title, status, priority, owner = self._parse_task_body(body, is_checked)
            if status == "cancelled":
                continue

            total_count += 1
            if is_checked or status == "done":
                done_count += 1
            else:
                open_tasks.append(
                    {
                        "title": title,
                        "status": status,
                        "priority": priority,
                        "owner": owner,
                        "_order": line_idx,
                    }
                )

        return done_count, total_count, open_tasks

    def _parse_task_body(
        self, body: str, is_checked: bool
    ) -> tuple[str, str, str, str]:
        title_part = body
        meta_part = ""

        if " — " in body:
            idx = body.rfind(" — ")
            candidate_title = body[:idx].strip()
            candidate_meta = body[idx + 3 :].strip()
            if self._looks_like_metadata(candidate_meta):
                title_part = candidate_title
                meta_part = candidate_meta
        elif " - " in body:
            idx = body.rfind(" - ")
            candidate_title = body[:idx].strip()
            candidate_meta = body[idx + 3 :].strip()
            if self._looks_like_metadata(candidate_meta):
                title_part = candidate_title
                meta_part = candidate_meta

        status = "done" if is_checked else "todo"
        priority = ""
        owner = ""

        if meta_part:
            segments = [seg.strip() for seg in meta_part.split("·") if seg.strip()]
            for seg_idx, seg in enumerate(segments):
                lowered = seg.lower()
                first_word = re.split(r"[\s(,:]+", lowered)[0]
                two_words = " ".join(re.split(r"[\s(,:]+", lowered)[:2]).strip()

                if seg_idx == 0:
                    mapped_status = self._status_aliases.get(two_words) or self._status_aliases.get(first_word)
                    if mapped_status:
                        status = mapped_status
                        continue

                if not priority:
                    mapped_priority = self._priority_aliases.get(first_word)
                    if mapped_priority:
                        priority = mapped_priority
                        continue

                if not owner and "@" in seg:
                    owner_match = self._owner_re.search(seg)
                    if owner_match:
                        owner = owner_match.group(1)
                        continue

                if seg_idx > 0 and status == "todo":
                    mapped_status = self._status_aliases.get(two_words) or self._status_aliases.get(first_word)
                    if mapped_status:
                        status = mapped_status

        if is_checked and status != "cancelled":
            status = "done"

        if status not in ("doing", "review", "blocked", "todo", "backlog", "done", "cancelled"):
            status = "todo"

        clean_title = self._clean_inline(title_part, 180)
        return clean_title, status, priority, owner

    def _looks_like_metadata(self, segment: str) -> bool:
        if not segment:
            return False
        first_chunk = segment.split("·")[0].strip().lower()
        first_word = re.split(r"[\s(,:]+", first_chunk)[0]
        two_words = " ".join(re.split(r"[\s(,:]+", first_chunk)[:2]).strip()
        if first_word in self._status_aliases or two_words in self._status_aliases:
            return True
        if first_word in self._priority_aliases or first_chunk.startswith("@"):
            return True
        return False

    def _clean_inline(self, text: str, max_len: int) -> str:
        stripped = self._md.strip_inline(text)
        collapsed = re.sub(r"\s+", " ", stripped).strip()
        if len(collapsed) <= max_len:
            return collapsed
        return collapsed[: max_len - 1].rstrip() + "…"


class RoutinesCollector:
    """Collects enabled production user workflows and their latest execution status."""

    def __init__(
        self,
        pg_client: PostgresCliClient,
        timestamp_formatter: TimestampFormatter | None = None,
        default_timezone: str = "UTC",
    ) -> None:
        self._pg_client = pg_client
        self._ts = timestamp_formatter or TimestampFormatter()
        self._default_timezone = default_timezone
        self._tz_abbreviations = {
            "America/Los_Angeles": "PT",
            "America/Denver": "MT",
            "America/Chicago": "CT",
            "America/New_York": "ET",
            "UTC": "UTC",
        }
        self._weekday_names = {
            0: "Sun",
            1: "Mon",
            2: "Tue",
            3: "Wed",
            4: "Thu",
            5: "Fri",
            6: "Sat",
            7: "Sun",
        }
        self._status_rank = {
            "failed": 0,
            "warning": 1,
            "healthy": 2,
            "idle": 3,
        }

    def collect(self) -> list[dict[str, Any]]:
        sql = """
        SELECT
          w.id,
          w.name,
          w.definition,
          we.status AS last_status,
          we.started_at,
          we.completed_at,
          we.error
        FROM workflows w
        LEFT JOIN (
          SELECT DISTINCT ON (workflow_id)
            workflow_id,
            status,
            started_at,
            completed_at,
            error
          FROM workflow_executions
          WHERE LOWER(COALESCE(status, '')) NOT IN ('running', 'pending', 'queued')
          ORDER BY workflow_id, started_at DESC NULLS LAST, execution_id DESC
        ) we ON we.workflow_id = w.id
        WHERE w.enabled = true
          AND w.status = 'production'
          AND COALESCE(w.system, false) = false
          AND w.id NOT LIKE 'workflow-blank-%'
          AND w.id NOT LIKE 'qa-%'
        ORDER BY w.id ASC
        """
        rows = self._pg_client.query_all(sql)
        items: list[dict[str, Any]] = []
        seen_slugs: set[str] = set()

        for row in rows:
            slug = str(row.get("id") or "").strip()
            if not slug or slug in seen_slugs:
                continue
            seen_slugs.add(slug)

            definition = row.get("definition")
            if isinstance(definition, str):
                try:
                    definition = json.loads(definition)
                except json.JSONDecodeError:
                    definition = {}
            if not isinstance(definition, dict):
                definition = {}

            name = self._clean_inline(str(row.get("name") or slug), 120)
            schedule = self._format_schedule(definition)
            status = self._normalize_status(row.get("last_status"))

            last_run_at = self._ts.to_utc_iso(row.get("completed_at") or row.get("started_at"))
            duration_ms = self._ts.duration_ms(row.get("started_at"), row.get("completed_at"))

            raw_error = str(row.get("error") or "").strip()
            error_msg = (
                self._clean_inline(raw_error, 240)
                if status in ("failed", "warning") and raw_error
                else ""
            )

            items.append(
                {
                    "slug": slug,
                    "name": name,
                    "schedule": schedule,
                    "lastRunAt": last_run_at,
                    "durationMs": duration_ms,
                    "status": status,
                    "error": error_msg,
                }
            )

        items.sort(
            key=lambda item: (
                self._status_rank.get(item["status"], 9),
                0 if item["lastRunAt"] else 1,
                -(self._ts.parse_datetime(item["lastRunAt"]).timestamp())
                if item["lastRunAt"] and self._ts.parse_datetime(item["lastRunAt"])
                else 0.0,
                item["slug"],
            )
        )
        return items

    def _normalize_status(self, raw_status: Any) -> str:
        if raw_status is None:
            return "idle"
        normalized = str(raw_status).strip().lower()
        if not normalized:
            return "idle"
        if normalized in ("completed", "succeeded", "success"):
            return "healthy"
        if normalized in ("failed", "error", "errored", "timed_out", "timeout"):
            return "failed"
        return "warning"

    def _format_schedule(self, definition: dict[str, Any]) -> str:
        nodes = definition.get("nodes")
        if not isinstance(nodes, list):
            return "Manual"

        trigger_datas: list[dict[str, Any]] = []
        for node in nodes:
            if not isinstance(node, dict):
                continue
            data = node.get("data")
            if not isinstance(data, dict):
                continue
            if data.get("category") == "trigger" or data.get("subtype") == "schedule":
                trigger_datas.append(data)

        if not trigger_datas:
            return "Manual"

        schedule_trigger = next(
            (
                data
                for data in trigger_datas
                if data.get("subtype") == "schedule"
                or (isinstance(data.get("config"), dict) and data["config"].get("triggerType") == "schedule")
            ),
            None,
        )
        if schedule_trigger is None:
            return "Manual"

        config = schedule_trigger.get("config") if isinstance(schedule_trigger.get("config"), dict) else {}
        freq = str(config.get("frequency") or "").strip().lower()
        desc = str(config.get("triggerDescription") or "").strip()
        label = str(schedule_trigger.get("label") or "").strip()
        # An empty schedule timezone fires in the host's local zone (the scheduler's
        # default), which is not necessarily the zone this collector resolved.
        tz_name = str(config.get("timezone") or "").strip()
        tz_abbr = self._tz_abbreviations.get(tz_name, tz_name.split("/")[-1]) if tz_name else "local time"

        if freq == "every-minutes":
            raw_interval = (
                config.get("intervalMinutes")
                if config.get("intervalMinutes") is not None
                else config.get("everyMinutes")
            )
            interval = max(1, self._as_int(raw_interval, 15))
            return f"Every {interval}m"

        if freq == "hourly":
            m = self._as_int(config.get("minute"), 0) % 60
            return f"Hourly :{m:02d} {tz_abbr}"

        if freq == "daily":
            h = self._as_int(config.get("hour"), 9)
            m = self._as_int(config.get("minute"), 0)
            return f"Daily {self._format_12h(h, m)} {tz_abbr}"

        if freq == "weekly":
            h = self._as_int(config.get("hour"), 9)
            m = self._as_int(config.get("minute"), 0)
            dow = self._as_int(config.get("dayOfWeek"), 1)
            day_str = self._weekday_names.get(dow, "Mon")
            return f"{day_str} {self._format_12h(h, m)} {tz_abbr}"

        if freq == "monthly":
            h = self._as_int(config.get("hour"), 9)
            m = self._as_int(config.get("minute"), 0)
            dom = max(1, min(31, self._as_int(config.get("dayOfMonth"), 1)))
            return f"Monthly day {dom} {self._format_12h(h, m)} {tz_abbr}"

        raw_interval = (
            config.get("intervalMinutes")
            if config.get("intervalMinutes") is not None
            else config.get("everyMinutes")
        )
        if (
            isinstance(raw_interval, (int, float))
            and not isinstance(raw_interval, bool)
            and math.isfinite(raw_interval)
            and raw_interval > 0
        ):
            return f"Every {int(raw_interval)}m"
        interval_fallback = self._as_int(raw_interval, 0)
        if interval_fallback > 0:
            return f"Every {interval_fallback}m"

        cron = config.get("cron")
        if isinstance(cron, str) and cron.strip():
            return f"Cron {cron.strip()}"

        if "every hour" in desc.lower():
            m = self._as_int(config.get("minute"), -1)
            if 0 <= m < 60:
                return f"Hourly :{m:02d} {tz_abbr}"
            return "Hourly"

        if label:
            return self._clean_inline(label, 60)
        return "Scheduled"

    def _as_int(self, value: Any, default: int) -> int:
        if isinstance(value, bool):
            return default
        if isinstance(value, int):
            return value
        if isinstance(value, float):
            if math.isfinite(value) and value.is_integer():
                return int(value)
            return default
        if isinstance(value, str):
            stripped = value.strip()
            if re.fullmatch(r"[0-9]+", stripped):
                return int(stripped)
            return default
        return default

    def _format_12h(self, hour: int, minute: int) -> str:
        clamped_hour = hour % 24
        clamped_min = minute % 60
        suffix = "AM" if clamped_hour < 12 else "PM"
        hour_12 = clamped_hour % 12
        if hour_12 == 0:
            hour_12 = 12
        return f"{hour_12}:{clamped_min:02d} {suffix}"

    def _clean_inline(self, text: str, max_len: int) -> str:
        collapsed = re.sub(r"\s+", " ", text).strip()
        if len(collapsed) <= max_len:
            return collapsed
        return collapsed[: max_len - 1].rstrip() + "…"


class MorningReportSchemaValidator:
    """Validates the generated payload against the frozen `schemaVersion: 1` contract."""

    def __init__(self, timestamp_formatter: TimestampFormatter | None = None) -> None:
        self._ts = timestamp_formatter or TimestampFormatter()

    def validate(self, payload: dict[str, Any]) -> None:
        if not isinstance(payload, dict):
            raise ValueError("Top-level payload must be an object")

        if payload.get("schemaVersion") != 1:
            raise ValueError("schemaVersion must equal 1")
        self._require_iso(payload.get("generatedAt"), "generatedAt")
        self._require_non_empty_str(payload.get("timezone"), "timezone")
        self._require_non_empty_str(payload.get("source"), "source")
        if "timezoneSource" in payload:
            self._require_non_empty_str(payload.get("timezoneSource"), "timezoneSource")

        self._validate_schedule(payload.get("schedule"))
        self._validate_decisions(payload.get("decisions"))
        if "decisionsSummary" in payload:
            self._validate_decisions_summary(payload.get("decisionsSummary"))
        self._validate_projects(payload.get("projects"))
        if "projectsSummary" in payload:
            self._validate_projects_summary(payload.get("projectsSummary"))
        self._validate_routines(payload.get("routines"))
        self._validate_warnings(payload.get("warnings"))

        # Ensure strict JSON serialization without NaN/Infinity.
        json.dumps(payload, allow_nan=False)

    def _validate_schedule(self, value: Any) -> None:
        if not isinstance(value, list):
            raise ValueError("schedule must be a list")
        for idx, item in enumerate(value):
            path = f"schedule[{idx}]"
            if not isinstance(item, dict):
                raise ValueError(f"{path} must be an object")
            self._require_non_empty_str(item.get("id"), f"{path}.id")
            self._require_non_empty_str(item.get("title"), f"{path}.title")
            self._require_iso(item.get("startAt"), f"{path}.startAt")
            self._require_iso(item.get("endAt"), f"{path}.endAt")
            if not isinstance(item.get("allDay"), bool):
                raise ValueError(f"{path}.allDay must be a boolean")
            self._require_str(item.get("location"), f"{path}.location")
            self._require_str(item.get("attendees"), f"{path}.attendees")
            self._require_str(item.get("notes"), f"{path}.notes")

    def _validate_decisions(self, value: Any) -> None:
        if not isinstance(value, list):
            raise ValueError("decisions must be a list")
        for idx, item in enumerate(value):
            path = f"decisions[{idx}]"
            if not isinstance(item, dict):
                raise ValueError(f"{path} must be an object")
            self._require_non_empty_str(item.get("id"), f"{path}.id")
            if item.get("kind") not in ("approval", "question"):
                raise ValueError(f"{path}.kind invalid: {item.get('kind')!r}")
            if item.get("kindLabel") not in ("Publish", "Approval", "Task", "Question"):
                raise ValueError(f"{path}.kindLabel invalid: {item.get('kindLabel')!r}")
            self._require_non_empty_str(item.get("agent"), f"{path}.agent")
            self._require_iso(item.get("createdAt"), f"{path}.createdAt")
            self._require_iso(item.get("updatedAt"), f"{path}.updatedAt")
            self._require_non_empty_str(item.get("title"), f"{path}.title")
            self._require_str(item.get("summary"), f"{path}.summary")

    def _validate_projects(self, value: Any) -> None:
        if not isinstance(value, list):
            raise ValueError("projects must be a list")
        for idx, item in enumerate(value):
            path = f"projects[{idx}]"
            if not isinstance(item, dict):
                raise ValueError(f"{path} must be an object")
            self._require_non_empty_str(item.get("slug"), f"{path}.slug")
            self._require_non_empty_str(item.get("name"), f"{path}.name")
            for int_field in ("done", "total", "openCount", "blockedCount", "reviewCount"):
                self._require_non_negative_int(item.get(int_field), f"{path}.{int_field}")
            if item.get("status") not in ("healthy", "warning"):
                raise ValueError(f"{path}.status invalid: {item.get('status')!r}")
            tasks = item.get("openTasks")
            if not isinstance(tasks, list):
                raise ValueError(f"{path}.openTasks must be a list")
            for tidx, task in enumerate(tasks):
                tpath = f"{path}.openTasks[{tidx}]"
                if not isinstance(task, dict):
                    raise ValueError(f"{tpath} must be an object")
                self._require_non_empty_str(task.get("title"), f"{tpath}.title")
                if task.get("status") not in ("doing", "review", "blocked", "todo", "backlog"):
                    raise ValueError(f"{tpath}.status invalid: {task.get('status')!r}")
                if task.get("priority") not in ("critical", "high", "medium", "low", ""):
                    raise ValueError(f"{tpath}.priority invalid: {task.get('priority')!r}")
                self._require_str(task.get("owner"), f"{tpath}.owner")

    def _validate_routines(self, value: Any) -> None:
        if not isinstance(value, list):
            raise ValueError("routines must be a list")
        for idx, item in enumerate(value):
            path = f"routines[{idx}]"
            if not isinstance(item, dict):
                raise ValueError(f"{path} must be an object")
            if "quietRoutinesCount" in item:
                raise ValueError(f"{path} must not contain quietRoutinesCount")
            self._require_non_empty_str(item.get("slug"), f"{path}.slug")
            self._require_non_empty_str(item.get("name"), f"{path}.name")
            self._require_non_empty_str(item.get("schedule"), f"{path}.schedule")
            if item.get("lastRunAt") is not None:
                self._require_iso(item.get("lastRunAt"), f"{path}.lastRunAt")
            dur = item.get("durationMs")
            if dur is not None and (not isinstance(dur, int) or isinstance(dur, bool) or dur < 0):
                raise ValueError(f"{path}.durationMs must be int >= 0 or null")
            if item.get("status") not in ("healthy", "warning", "failed", "idle"):
                raise ValueError(f"{path}.status invalid: {item.get('status')!r}")
            self._require_str(item.get("error"), f"{path}.error")

    def _validate_decisions_summary(self, value: Any) -> None:
        if not isinstance(value, dict):
            raise ValueError("decisionsSummary must be an object")
        for field in ("totalCount", "approvalsCount", "questionsCount", "showingCount"):
            self._require_non_negative_int(value.get(field), f"decisionsSummary.{field}")

    def _validate_projects_summary(self, value: Any) -> None:
        if not isinstance(value, dict):
            raise ValueError("projectsSummary must be an object")
        for field in (
            "totalActiveCount",
            "showingCount",
            "totalOpenTasks",
            "totalBlockedTasks",
            "totalReviewTasks",
            "displayedOpenTasks",
            "displayedBlockedTasks",
            "displayedReviewTasks",
        ):
            self._require_non_negative_int(value.get(field), f"projectsSummary.{field}")

    def _validate_warnings(self, value: Any) -> None:
        if not isinstance(value, list):
            raise ValueError("warnings must be a list")
        for idx, item in enumerate(value):
            if not isinstance(item, str):
                raise ValueError(f"warnings[{idx}] must be a string")

    def _require_non_negative_int(self, value: Any, path: str) -> None:
        if not isinstance(value, int) or isinstance(value, bool) or value < 0:
            raise ValueError(f"{path} must be a non-negative int")

    def _require_str(self, value: Any, path: str) -> None:
        if not isinstance(value, str):
            raise ValueError(f"{path} must be a string")

    def _require_non_empty_str(self, value: Any, path: str) -> None:
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"{path} must be a non-empty string")

    def _require_iso(self, value: Any, path: str) -> None:
        if not isinstance(value, str) or self._ts.parse_datetime(value) is None:
            raise ValueError(f"{path} must be a valid ISO-8601 timestamp")


class MorningReportGenerator:
    """Orchestrates all collectors, secret redaction, schema validation, and write-out."""

    def __init__(
        self,
        calendar_collector: CalendarCollector,
        decisions_collector: DecisionsCollector,
        projects_collector: ProjectsCollector,
        routines_collector: RoutinesCollector,
        redactor: SecretRedactor,
        validator: MorningReportSchemaValidator,
        timestamp_formatter: TimestampFormatter,
        output_path: Path = Path(MorningReportConfigResolver.DEFAULT_FILES_ROOT) / "Dashboards" / "morning-report" / "data.json",
        timezone_name: str = "UTC",
        source_name: str = "morning-report-workflow",
        timezone_source: str = "default",
    ) -> None:
        self._calendar = calendar_collector
        self._decisions = decisions_collector
        self._projects = projects_collector
        self._routines = routines_collector
        self._redactor = redactor
        self._validator = validator
        self._ts = timestamp_formatter
        self._output_path = output_path
        self._timezone_name = timezone_name
        self._source_name = source_name
        self._timezone_source = timezone_source

    def generate(self) -> dict[str, Any]:
        warnings: list[str] = []
        pg_failures = 0

        schedule, cal_err = self._safe_collect("calendar", self._calendar.collect)
        if cal_err:
            pg_failures += 1
            warnings.append(cal_err)

        decisions, decisions_summary, dec_err = self._safe_collect_decisions()
        if dec_err:
            pg_failures += 1
            warnings.append(dec_err)

        projects, projects_summary, proj_err = self._safe_collect_projects()
        if proj_err:
            warnings.append(proj_err)

        routines, rout_err = self._safe_collect("routines", self._routines.collect)
        if rout_err:
            pg_failures += 1
            warnings.append(rout_err)

        if pg_failures == 3:
            # Degrade gracefully: still write a valid, mostly-empty snapshot so the
            # dashboard renders, and say why in warnings instead of failing the run.
            warnings.insert(
                0,
                "Sulla database unreachable: schedule, Decide items and routines are empty in this snapshot.",
            )

        payload: dict[str, Any] = {
            "schemaVersion": 1,
            "generatedAt": self._ts.now_utc_iso(),
            "timezone": self._timezone_name,
            "timezoneSource": self._timezone_source,
            "source": self._source_name,
            "schedule": schedule,
            "decisions": decisions,
            "decisionsSummary": decisions_summary,
            "projects": projects,
            "projectsSummary": projects_summary,
            "routines": routines,
            "warnings": warnings,
        }

        redacted_payload = self._redactor.redact_value(payload)
        self._validator.validate(redacted_payload)

        serialized = json.dumps(redacted_payload, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
        self._output_path.parent.mkdir(parents=True, exist_ok=True)
        self._output_path.write_text(serialized, encoding="utf-8")
        return redacted_payload

    def _safe_collect(
        self, name: str, collector_fn: Any
    ) -> tuple[list[dict[str, Any]], str | None]:
        try:
            return collector_fn(), None
        except Exception as exc:
            return [], f"{name} collector failed: {exc}"

    def _empty_decisions_summary(self) -> dict[str, int]:
        return {
            "totalCount": 0,
            "approvalsCount": 0,
            "questionsCount": 0,
            "showingCount": 0,
        }

    def _empty_projects_summary(self) -> dict[str, int]:
        return {
            "totalActiveCount": 0,
            "showingCount": 0,
            "totalOpenTasks": 0,
            "totalBlockedTasks": 0,
            "totalReviewTasks": 0,
            "displayedOpenTasks": 0,
            "displayedBlockedTasks": 0,
            "displayedReviewTasks": 0,
        }

    def _safe_collect_decisions(
        self,
    ) -> tuple[list[dict[str, Any]], dict[str, int], str | None]:
        try:
            if hasattr(self._decisions, "collect_with_summary"):
                items, summary = self._decisions.collect_with_summary()
                return items, summary, None
            items = self._decisions.collect()
            approvals = sum(1 for item in items if item.get("kind") == "approval")
            questions = sum(1 for item in items if item.get("kind") != "approval")
            return (
                items,
                {
                    "totalCount": len(items),
                    "approvalsCount": approvals,
                    "questionsCount": questions,
                    "showingCount": len(items),
                },
                None,
            )
        except Exception as exc:
            return [], self._empty_decisions_summary(), f"decisions collector failed: {exc}"

    def _safe_collect_projects(
        self,
    ) -> tuple[list[dict[str, Any]], dict[str, int], str | None]:
        try:
            if hasattr(self._projects, "collect_with_summary"):
                items, summary = self._projects.collect_with_summary()
                return items, summary, None
            items = self._projects.collect()
            open_total = sum(int(item.get("openCount") or 0) for item in items)
            blocked_total = sum(int(item.get("blockedCount") or 0) for item in items)
            review_total = sum(int(item.get("reviewCount") or 0) for item in items)
            return (
                items,
                {
                    "totalActiveCount": len(items),
                    "showingCount": len(items),
                    "totalOpenTasks": open_total,
                    "totalBlockedTasks": blocked_total,
                    "totalReviewTasks": review_total,
                    "displayedOpenTasks": open_total,
                    "displayedBlockedTasks": blocked_total,
                    "displayedReviewTasks": review_total,
                },
                None,
            )
        except Exception as exc:
            return [], self._empty_projects_summary(), f"projects collector failed: {exc}"


class MorningReportApplication:
    """Composition root wiring dependencies and printing an operator-friendly summary."""

    def __init__(self, settings: MorningReportSettings) -> None:
        self._settings = settings
        self._output_path = settings.output_path
        self._projects_root = settings.projects_root
        self._memory_index = settings.memory_index
        self._timezone_name = settings.timezone_name

    def run(self) -> int:
        ts = TimestampFormatter()
        pg_client = PostgresCliClient(cli_path=self._settings.cli_path)
        redactor = SecretRedactor()
        md_stripper = MarkdownStripper()
        validator = MorningReportSchemaValidator(timestamp_formatter=ts)
        generator = MorningReportGenerator(
            calendar_collector=CalendarCollector(
                pg_client=pg_client,
                tz_name=self._timezone_name,
                timestamp_formatter=ts,
                markdown_stripper=md_stripper,
            ),
            decisions_collector=DecisionsCollector(
                pg_client=pg_client,
                max_items=25,
                timestamp_formatter=ts,
                markdown_stripper=md_stripper,
            ),
            projects_collector=ProjectsCollector(
                projects_root=self._projects_root,
                memory_index=self._memory_index,
                max_projects=8,
                max_tasks_per_project=5,
                markdown_stripper=md_stripper,
                owner_name=self._settings.display_name,
            ),
            routines_collector=RoutinesCollector(
                pg_client=pg_client,
                timestamp_formatter=ts,
                default_timezone=self._timezone_name,
            ),
            redactor=redactor,
            validator=validator,
            timestamp_formatter=ts,
            output_path=self._output_path,
            timezone_name=self._timezone_name,
            timezone_source=self._settings.timezone_source,
        )

        payload = generator.generate()
        summary = {
            "status": "ok",
            "outputPath": str(self._output_path),
            "generatedAt": payload["generatedAt"],
            "timezone": self._timezone_name,
            "timezoneSource": self._settings.timezone_source,
            "counts": {
                "schedule": len(payload["schedule"]),
                "decisions": len(payload["decisions"]),
                "projects": len(payload["projects"]),
                "routines": len(payload["routines"]),
                "warnings": len(payload["warnings"]),
            },
        }
        print(json.dumps(summary))
        return 0


class MorningReportBootstrap:
    """Builds the resolver from the process environment and runs the application."""

    def __init__(self, environ: Mapping[str, str]) -> None:
        validator = TimezoneNameValidator()
        self._resolver = MorningReportConfigResolver(
            environ=environ,
            validator=validator,
            system_detector=SystemTimezoneDetector(validator=validator),
        )

    def run(self) -> int:
        return MorningReportApplication(settings=self._resolver.resolve()).run()


if __name__ == "__main__":
    sys.exit(MorningReportBootstrap(os.environ).run())
