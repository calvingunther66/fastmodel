import React, { useEffect, useRef, useState } from "react";
import { api } from "../api.js";

export default function Admin({ schedule, onChange }) {
  const fileRef = useRef();
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [auto, setAuto] = useState(null);
  const [issues, setIssues] = useState(null);
  const [diff, setDiff] = useState(null);
  const sheets = schedule?.available_sheets || [];

  useEffect(() => {
    api.automationStatus().then(setAuto).catch(() => setAuto(null));
    api.issues().then(setIssues).catch(() => setIssues(null));
    api.lastDiff().then(setDiff).catch(() => setDiff(null));
  }, [schedule]);

  async function ingestLatest() {
    setBusy(true); setStatus("");
    try {
      const r = await api.automationIngestLatest();
      setStatus(`Automation: ${r.status}${r.file ? ` — ${r.file}` : ""}${r.period ? ` (${r.period})` : ""}.`);
      api.automationStatus().then(setAuto).catch(() => {});
      onChange();
    } catch (e) { setStatus("Error: " + e.message); }
    finally { setBusy(false); }
  }

  async function upload() {
    const file = fileRef.current.files[0];
    if (!file) return;
    setBusy(true);
    setStatus("");
    try {
      const r = await api.upload(file);
      setStatus(`Loaded “${r.parsed_sheet}” — ${r.people} people.`);
      onChange();
    } catch (err) {
      setStatus("Error: " + err.message);
    } finally {
      setBusy(false);
    }
  }

  async function switchSheet(sheet) {
    if (!sheet) return;
    setBusy(true);
    try {
      await api.reparse(sheet);
      setStatus(`Now showing “${sheet}”.`);
      onChange();
    } catch (err) {
      setStatus("Error: " + err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card">
      <h2>Upload a new schedule</h2>
      <p className="muted">
        Upload the latest <code>.xlsx</code>. Existing calendar links keep working —
        they’ll just show the new schedule.
      </p>
      <div className="row">
        <input ref={fileRef} type="file" accept=".xlsx,.xlsm" />
        <button onClick={upload} disabled={busy}>
          {busy ? "Working…" : "Upload"}
        </button>
      </div>

      {sheets.length > 1 && (
        <label className="picker">
          Active sheet:
          <select
            value={schedule?.parsed_sheet || ""}
            onChange={(e) => switchSheet(e.target.value)}
          >
            {sheets.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
      )}

      {status && <div className="status">{status}</div>}

      {issues && issues.summary?.total > 0 && (
        <div className="issues-panel">
          <h3>Schedule checks
            <span className="trial">{issues.summary.error}⛔ {issues.summary.warning}⚠ {issues.summary.info}ℹ</span>
          </h3>
          <p className="muted">Advisory — the schedule still loads; review anything important.</p>
          <ul className="issue-list">
            {issues.issues.slice(0, 40).map((it, i) => (
              <li key={i} className={`issue ${it.severity}`}>
                <span className="issue-kind">{it.kind}</span>
                <span>{it.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {issues && issues.summary?.total === 0 && !schedule?.empty && (
        <p className="ok" style={{ marginTop: 8 }}>✓ No schedule issues detected.</p>
      )}

      {diff && diff.summary && diff.summary.people_affected > 0 && (
        <div className="issues-panel diff-panel">
          <h3>Changes from last re-upload
            <span className="trial">+{diff.summary.added} −{diff.summary.removed} ~{diff.summary.changed}</span>
          </h3>
          <p className="muted">
            {diff.period?.replaceAll("..", " → ")} · {diff.summary.people_affected} people affected.
          </p>
          <ul className="issue-list">
            {Object.entries(diff.people).slice(0, 30).map(([name, ch]) => (
              <li key={name} className="issue info">
                <span className="issue-kind">{name}</span>
                <span>
                  {ch.added.map((s, i) => <span key={`a${i}`} className="diff-add">+{s.code} {s.date}({s.shift_type}) </span>)}
                  {ch.removed.map((s, i) => <span key={`r${i}`} className="diff-rem">−{s.code} {s.date}({s.shift_type}) </span>)}
                  {ch.changed.map((s, i) => <span key={`c${i}`} className="diff-chg">{s.from}→{s.to} {s.date}({s.shift_type}) </span>)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {auto && (
        <div className="auto-panel">
          <h3>Autonomous ingestion</h3>
          <p className="muted">
            The latest workbook is ingested idempotently (added / updated / unchanged).
            On the Pi, drop or sync files into the inbox; on the Cloudflare Worker, push them
            with an API token (<code>POST /api/automation/upload</code> or the MCP
            <code>ingest_workbook</code> tool).
          </p>
          <ul className="auto-stats">
            <li><span>Source</span><code>{auto.inbox}</code></li>
            <li><span>Spreadsheets on file</span><strong>{auto.spreadsheets}</strong></li>
            <li><span>Periods ingested</span><strong>{(auto.periods_ingested || []).length}</strong></li>
            {auto.last && <li><span>Last run</span>
              <span>{auto.last.status} · {auto.last.file} · {new Date(auto.last.at).toLocaleString()}</span></li>}
          </ul>
          <button className="ghost" disabled={busy} onClick={ingestLatest}>
            Ingest latest now
          </button>
        </div>
      )}
    </div>
  );
}
